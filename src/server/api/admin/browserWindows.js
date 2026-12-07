import { sendJson } from '../../respond.js';

const providers = [
    { id: 'deepseek', label: 'DeepSeek', type: 'deepseek_text', domain: 'deepseek.com' },
    { id: 'doubao', label: '\u8c46\u5305', type: 'doubao_text', domain: 'doubao.com' }
];

function isProviderPage(page, provider) {
    if (!page || page.isClosed()) return false;
    try {
        const url = new URL(page.url());
        return url.protocol === 'https:' &&
            (url.hostname === provider.domain || url.hostname.endsWith(`.${provider.domain}`));
    } catch {
        return false;
    }
}

function viewportPoint(page, input) {
    const viewport = typeof page.viewportSize === 'function' ? page.viewportSize() : null;
    if (!viewport || !Number.isInteger(viewport.width) || !Number.isInteger(viewport.height) ||
        viewport.width < 1 || viewport.height < 1) return null;
    const x = Number(input.x);
    const y = Number(input.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return null;
    return {
        x: Math.min(viewport.width - 1, Math.round(x * (viewport.width - 1))),
        y: Math.min(viewport.height - 1, Math.round(y * (viewport.height - 1))),
    };
}

async function readJson(req, limit = 4096) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new Error('Request too large');
        chunks.push(chunk);
    }
    if (!size) throw new Error('Empty request');
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid request');
    return value;
}

function inputBoolean(value) {
    return value === true;
}

async function applyInput(page, input) {
    const type = input.type;
    const button = ['left', 'middle', 'right'].includes(input.button) ? input.button : 'left';
    const point = () => viewportPoint(page, input);

    if (type === 'text') {
        if (typeof input.text !== 'string' || !input.text || input.text.length > 512 ||
            /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.text)) return false;
        await page.keyboard.insertText(input.text);
        return true;
    }
    if (type === 'key') {
        if (typeof input.key !== 'string' || !input.key || input.key.length > 16 ||
            /\s/.test(input.key)) return false;
        const modifiers = [];
        if (inputBoolean(input.alt)) modifiers.push('Alt');
        if (inputBoolean(input.control)) modifiers.push('Control');
        if (inputBoolean(input.meta)) modifiers.push('Meta');
        if (inputBoolean(input.shift)) modifiers.push('Shift');
        for (const modifier of modifiers) await page.keyboard.down(modifier);
        try {
            await page.keyboard.press(input.key);
        } finally {
            for (const modifier of modifiers.reverse()) await page.keyboard.up(modifier);
        }
        return true;
    }
    if (type === 'wheel') {
        const dx = Number(input.deltaX) || 0;
        const dy = Number(input.deltaY) || 0;
        if (!Number.isFinite(dx) || !Number.isFinite(dy) ||
            Math.abs(dx) > 10000 || Math.abs(dy) > 10000) return false;
        const target = point();
        if (!target) return false;
        await page.mouse.move(target.x, target.y);
        await page.mouse.wheel(Math.round(dx), Math.round(dy));
        return true;
    }
    const target = point();
    if (!target) return false;
    if (type === 'mouseMove') {
        await page.mouse.move(target.x, target.y);
        return true;
    }
    if (type === 'mouseDown') {
        await page.mouse.move(target.x, target.y);
        await page.mouse.down({ button });
        return true;
    }
    if (type === 'mouseUp') {
        await page.mouse.move(target.x, target.y);
        await page.mouse.up({ button });
        return true;
    }
    if (type === 'click') {
        await page.mouse.click(target.x, target.y, { button });
        return true;
    }
    return false;
}

// Capture the worker's own tab without activating, navigating or resizing it.
export function createBrowserWindows(getPoolManager = () => null, { now = Date.now } = {}) {
    const frames = new WeakMap();

    function findWorker(provider) {
        const workers = getPoolManager()?.workers || [];
        return workers.find(worker => worker.type === provider.type && isProviderPage(worker.page, provider)) ||
            workers.find(worker => worker.type === 'merge' && worker.mergeTypes?.includes(provider.type) &&
                isProviderPage(worker.page, provider));
    }

    function status(provider) {
        const worker = findWorker(provider);
        return {
            id: provider.id, label: provider.label, available: Boolean(worker),
            busy: Boolean(worker?.busyCount > 0),
            state: worker ? (worker.busyCount > 0 ? 'busy' : 'ready') : 'unavailable',
            interactive: Boolean(worker && worker.busyCount === 0),
        };
    }

    async function capture(page) {
        let state = frames.get(page);
        if (!state) {
            state = { frame: null, capturedAt: 0, pending: null };
            frames.set(page, state);
        }
        if (state.frame && now() - state.capturedAt < 900) return state;
        if (!state.pending) {
            state.pending = (async () => {
                const frame = await page.screenshot({
                    type: 'jpeg', quality: 60, scale: 'css', timeout: 3500
                });
                if (!Buffer.isBuffer(frame) || frame.length > 4 * 1024 * 1024) {
                    throw new Error('Invalid browser frame');
                }
                state.frame = frame;
                state.capturedAt = now();
                return state;
            })().finally(() => { state.pending = null; });
        }
        return state.pending;
    }

    return async function handleBrowserWindows(req, res, pathname) {
        if (pathname !== '/browser-windows' && !pathname.startsWith('/browser-windows/')) return false;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const inputMatch = /^\/browser-windows\/(deepseek|doubao)\/input$/.exec(pathname);
        if (inputMatch) {
            if (req.method !== 'POST') {
                res.setHeader('Allow', 'POST');
                sendJson(res, 405, { error: 'Input requires POST' });
                return true;
            }
            const provider = providers.find(item => item.id === inputMatch[1]);
            const worker = findWorker(provider);
            if (!worker) {
                sendJson(res, 503, { error: 'Browser window is not ready' });
                return true;
            }
            if (worker.busyCount > 0) {
                sendJson(res, 409, { error: 'AI worker is busy' });
                return true;
            }
            const page = worker.page;
            try {
                const body = await readJson(req);
                if (!isProviderPage(page, provider) || !await applyInput(page, body) ||
                    worker.page !== page || !isProviderPage(page, provider)) {
                    sendJson(res, 400, { error: 'Invalid browser input' });
                    return true;
                }
                frames.delete(page);
                sendJson(res, 200, { ok: true });
            } catch {
                sendJson(res, 400, { error: 'Invalid browser input' });
            }
            return true;
        }
        if (req.method !== 'GET') {
            sendJson(res, 405, { error: 'Read-only browser display' });
            return true;
        }
        if (pathname === '/browser-windows') {
            sendJson(res, 200, { windows: providers.map(status) });
            return true;
        }
        const match = /^\/browser-windows\/(deepseek|doubao)\/frame$/.exec(pathname);
        if (!match) {
            sendJson(res, 404, { error: 'Unknown browser window' });
            return true;
        }
        const provider = providers.find(item => item.id === match[1]);
        const worker = findWorker(provider);
        if (!worker) {
            sendJson(res, 503, { error: 'Browser window is not ready' });
            return true;
        }
        const page = worker.page;
        try {
            const result = await capture(page);
            if (worker.page !== page || !isProviderPage(page, provider)) {
                sendJson(res, 503, { error: 'Browser window is reconnecting' });
                return true;
            }
            if (!res.destroyed && !res.writableEnded) {
                res.writeHead(200, {
                    'Content-Type': 'image/jpeg',
                    'Content-Length': result.frame.length,
                    'X-Frame-Captured-At': String(result.capturedAt)
                });
                res.end(result.frame);
            }
        } catch {
            if (!res.destroyed && !res.writableEnded) {
                sendJson(res, 503, { error: 'Browser frame temporarily unavailable' });
            }
        }
        return true;
    };
}
