import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire('/opt/webai/package.json');
const { firefox } = require('playwright-core');
const Database = require('better-sqlite3');
const sharp = require('sharp');
const db = new Database('/var/lib/webai-bridge/state.sqlite3', { readonly: true });
let config;
try {
    config = JSON.parse(db.prepare('SELECT document FROM runtime_config WHERE id=1').get().document);
} finally {
    db.close();
}

const instance = config.backend.pool.instances.find(item => item.name === 'server_study');
const proxy = instance?.proxy ?? config.browser?.proxy;
const options = { executablePath: config.browser.path, headless: true };
if (proxy?.enable) {
    options.proxy = {
        server: `${proxy.type === 'socks5' ? 'socks5' : 'http'}://${proxy.host}:${proxy.port}`,
        ...(proxy.user ? { username: proxy.user, password: proxy.passwd || '' } : {})
    };
}
config.backend.pool.waitTimeout = 90000;

let browser;
let directory;
try {
    const token = (await readFile('/var/lib/webai-bridge/operator-token', 'utf8')).trim();
    const session = await fetch(
        'http://127.0.0.1:3000/v1/cookies?name=server_study&domain=www.doubao.com',
        { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) }
    );
    if (!session.ok) throw new Error('SessionUnavailable');
    const { cookies } = await session.json();
    browser = await firefox.launch(options);
    const context = await browser.newContext();
    await context.addCookies(cookies);
    const page = await context.newPage();
    const adapter = await import(process.env.DOUBAO_DIAGNOSTIC_ADAPTER
        || '/opt/webai/src/backend/adapter/doubao_text.js');
    const stream = page.waitForResponse(response =>
        response.url().includes('chat/completion') && response.status() === 200 &&
        (response.headers()['content-type'] || '').includes('text/event-stream'),
    { timeout: 90000 }).then(response => response.text());
    stream.catch(() => {});
    directory = await mkdtemp(join(tmpdir(), 'doubao-stream-check-'));
    const image = join(directory, 'synthetic.png');
    await sharp(Buffer.from('<svg width="480" height="140" xmlns="http://www.w3.org/2000/svg">'
        + '<rect width="480" height="140" fill="white"/>'
        + '<text x="30" y="85" font-family="sans-serif" font-size="44">x &gt; 1</text></svg>'))
        .png().toFile(image);
    const reply = await adapter.manifest.generate(
        { page, config },
        'STAGE: IMAGE_READING. Synthetic protocol diagnostic only. '
            + 'Transcribe this one attached image; do not solve anything. '
            + 'Return only JSON {"images":[{"id":"image_1","readable":true,"text":"exact image text"}]}.',
        [image], 'seed', { id: 'synthetic-stream-inspection' }
    );
    const body = await stream;
    const events = [];
    let type = '';
    for (const line of body.split(/\r\n|\r|\n/)) {
        if (line.startsWith('event:')) type = line.slice(6).trim();
        if (!line.startsWith('data:')) continue;
        try {
            const data = JSON.parse(line.slice(5).trim());
            events.push({
                event: type, keys: Object.keys(data),
                endType: data.end_type,
                messageFinishKeys: Object.keys(data.msg_finish_attr || {}),
                answerFinishKeys: Object.keys(data.answer_finish_attr || {}),
                errorCode: data.error_code,
                blocks: (data.content?.content_block || []).map(block => ({
                    type: block.block_type, finished: block.is_finish,
                    contentKeys: Object.keys(block.content || {})
                })),
                patchObjects: (data.patch_op || []).map(op => op.patch_object),
                textChars: typeof data.text === 'string' ? data.text.length : undefined
            });
        } catch {}
    }
    console.log(JSON.stringify({
        syntheticOnly: true, productionJobsChanged: false, existingWorkerUsed: false,
        reply, parsed: adapter.parseSSEResponse(body, false),
        streamChars: body.length, events
    }, null, 2));
    if (reply.error) process.exitCode = 1;
} catch (error) {
    console.log(JSON.stringify({ diagnosticError: error.name }));
    process.exitCode = 1;
} finally {
    if (browser) await browser.close();
    if (directory) await rm(directory, { recursive: true, force: true });
}
