import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createBrowserWindows } from '../src/server/api/admin/browserWindows.js';

function fakePage(url, content) {
    let closed = false;
    let captures = 0;
    const calls = [];
    return {
        url: () => url, isClosed: () => closed,
        close: () => { closed = true; },
        get captures() { return captures; },
        get calls() { return calls; },
        viewportSize: () => ({ width: 800, height: 600 }),
        mouse: {
            move: async (x, y) => calls.push(['move', x, y]),
            down: async options => calls.push(['down', options.button]),
            up: async options => calls.push(['up', options.button]),
            click: async (x, y, options) => calls.push(['click', x, y, options.button]),
            wheel: async (dx, dy) => calls.push(['wheel', dx, dy]),
        },
        keyboard: {
            insertText: async text => calls.push(['text', text]),
            down: async key => calls.push(['keydown', key]),
            up: async key => calls.push(['keyup', key]),
            press: async key => calls.push(['press', key]),
        },
        screenshot: async options => {
            assert.deepEqual(options, { type: 'jpeg', quality: 60, scale: 'css', timeout: 3500 });
            captures++;
            await new Promise(resolve => setTimeout(resolve, 15));
            return Buffer.from(content);
        }
    };
}

async function fixture(t, workers, options) {
    const pool = { workers };
    const handle = createBrowserWindows(() => pool, options);
    const server = http.createServer(async (req, res) => {
        if (!await handle(req, res, new URL(req.url, 'http://localhost').pathname)) {
            res.writeHead(404).end();
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        server.closeAllConnections();
        server.close(resolve);
    }));
    const root = `http://127.0.0.1:${server.address().port}`;
    return { pool, fetch: path => fetch(root + path), root };
}

test('independent provider windows capture the existing pages without browser mutation', async t => {
    const deepseek = fakePage('https://chat.deepseek.com/a/private-chat?token=hidden', 'ds-image');
    const doubao = fakePage('https://www.doubao.com/chat/private', 'doubao-image');
    const f = await fixture(t, [
        { type: 'deepseek_text', name: 'private-name', page: deepseek, busyCount: 1 },
        { type: 'doubao_text', page: doubao, busyCount: 0 }
    ]);
    const response = await f.fetch('/browser-windows');
    const result = await response.json();
    assert.deepEqual(result, { windows: [
        { id: 'deepseek', label: 'DeepSeek', available: true, busy: true, state: 'busy',
            interactive: false },
        { id: 'doubao', label: '\u8c46\u5305', available: true, busy: false, state: 'ready',
            interactive: true }
    ] });
    assert.doesNotMatch(JSON.stringify(result), /private|hidden|token/);
    assert.equal(deepseek.captures, 0);
    assert.equal(doubao.captures, 0);
    const frames = await Promise.all(['deepseek', 'doubao'].map(id => f.fetch(`/browser-windows/${id}/frame`)));
    assert.deepEqual(await Promise.all(frames.map(r => r.text())), ['ds-image', 'doubao-image']);
    for (const frame of frames) {
        assert.equal(frame.headers.get('content-type'), 'image/jpeg');
        assert.equal(frame.headers.get('cache-control'), 'no-store');
    }
});

test('fullscreen browser input is bounded to idle provider pages and normalized coordinates', async t => {
    const page = fakePage('https://chat.deepseek.com/', 'frame');
    const worker = { type: 'deepseek_text', page, busyCount: 0 };
    const f = await fixture(t, [worker]);
    const post = body => fetch(f.root + '/browser-windows/deepseek/input', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    assert.equal((await post({ type: 'click', x: 0.5, y: 0.25, button: 'left' })).status, 200);
    assert.equal((await post({ type: 'text', text: 'offline-login' })).status, 200);
    assert.equal((await post({ type: 'key', key: 'Enter' })).status, 200);
    assert.equal((await post({ type: 'wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: 120 })).status, 200);
    assert.deepEqual(page.calls, [
        ['click', 400, 150, 'left'],
        ['text', 'offline-login'],
        ['press', 'Enter'],
        ['move', 400, 300],
        ['wheel', 0, 120],
    ]);

    assert.equal((await post({ type: 'click', x: 2, y: 0.5 })).status, 400);
    assert.equal((await post({ type: 'unknown' })).status, 400);
    assert.equal((await fetch(f.root + '/browser-windows/deepseek/input')).status, 405);
    worker.busyCount = 1;
    assert.equal((await post({ type: 'click', x: 0.5, y: 0.5 })).status, 409);
    assert.equal(page.calls.length, 5);
});

test('concurrent viewers share one capture, cache expires and replaced pages are never reused', async t => {
    let time = 1000;
    const page = fakePage('https://chat.deepseek.com/', 'one');
    const worker = { type: 'deepseek_text', page };
    const f = await fixture(t, [worker], { now: () => time });
    const results = await Promise.all(Array.from({ length: 8 },
        () => f.fetch('/browser-windows/deepseek/frame')));
    assert.ok(results.every(result => result.status === 200));
    assert.equal(page.captures, 1);
    assert.equal((await f.fetch('/browser-windows/deepseek/frame')).status, 200);
    assert.equal(page.captures, 1);
    time += 901;
    await f.fetch('/browser-windows/deepseek/frame');
    assert.equal(page.captures, 2);
    worker.page = fakePage('https://chat.deepseek.com/', 'new-page');
    assert.equal(await (await f.fetch('/browser-windows/deepseek/frame')).text(), 'new-page');
    assert.equal(worker.page.captures, 1);
    page.close();
    assert.equal((await f.fetch('/browser-windows/deepseek/frame')).status, 200);
});

test('a shared merge tab is not presented as both independent providers', async t => {
    const f = await fixture(t, [
        { type: 'merge', mergeTypes: ['deepseek_text', 'doubao_text'],
            page: fakePage('https://www.doubao.com/chat/', 'doubao') },
        { type: 'deepseek_text', page: fakePage('https://evil-deepseek.com/', 'wrong-domain') }
    ]);
    const result = await (await f.fetch('/browser-windows')).json();
    assert.equal(result.windows[0].available, false);
    assert.equal(result.windows[1].available, true);
    assert.equal((await f.fetch('/browser-windows/deepseek/frame')).status, 503);
    assert.equal((await f.fetch('/browser-windows/doubao/frame')).status, 200);
    for (const path of ['/browser-windows/other/frame', '/browser-windows/doubao/cookies']) {
        assert.equal((await f.fetch(path)).status, 404);
    }
    assert.equal((await fetch(f.root + '/browser-windows/doubao/frame', { method: 'POST' })).status, 405);
});

test('capture failures and page replacement during capture fail closed without leaking errors', async t => {
    const worker = { type: 'doubao_text', page: fakePage('https://doubao.com/', 'first') };
    const f = await fixture(t, [worker]);
    worker.page.screenshot = async () => { throw new Error('secret-cookie-private-path'); };
    const failure = await f.fetch('/browser-windows/doubao/frame');
    assert.equal(failure.status, 503);
    assert.doesNotMatch(await failure.text(), /secret|cookie|private/);
    worker.page.screenshot = async () => {
        worker.page = fakePage('https://doubao.com/', 'second');
        return Buffer.from('retired-page');
    };
    assert.equal((await f.fetch('/browser-windows/doubao/frame')).status, 503);
    assert.equal(await (await f.fetch('/browser-windows/doubao/frame')).text(), 'second');
});

test('browser display routes require the existing admin authentication', async t => {
    const { createGlobalRouter } = await import('../src/server/api/index.js');
    const page = fakePage('https://www.doubao.com/chat/', 'authenticated-frame');
    const token = 'test-browser-display-token';
    const handle = createGlobalRouter({
        authToken: token, config: {}, loginMode: true,
        getPoolManager: () => ({ workers: [{ type: 'doubao_text', page }] })
    });
    const server = http.createServer(handle);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        server.closeAllConnections();
        server.close(resolve);
    }));
    const root = `http://127.0.0.1:${server.address().port}`;
    for (const endpoint of [
        '/admin/browser-windows', '/admin/browser-windows/doubao/frame',
        '/admin/browser-windows/doubao/input',
    ]) {
        for (const headers of [{}, { Authorization: 'Bearer wrong-token' }]) {
            const response = await fetch(root + endpoint, { headers });
            assert.equal(response.status, 401);
            assert.doesNotMatch(await response.text(), /authenticated-frame|test-browser-display-token/);
        }
    }
    assert.equal(page.captures, 0);
    const response = await fetch(root + '/admin/browser-windows/doubao/frame', {
        headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'authenticated-frame');
});
