import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import sharp from 'sharp';
import { parseRequest, cleanupImagePaths, MAX_REQUEST_BYTES } from '../src/server/api/openai/parse.js';
import { createOpenAIRouter } from '../src/server/api/openai/routes.js';
import { createUploadConfirmation } from '../src/backend/engine/upload-confirmation.js';
import { PoolManager } from '../src/backend/pool/PoolManager.js';
import { pasteImages, uploadFilesViaChooser } from '../src/backend/engine/utils.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const models = { data: [
    { id: 'vision', type: 'text', image_policy: 'optional' },
    { id: 'text', type: 'text', image_policy: 'forbidden' },
    { id: 'draw', type: 'image', image_policy: 'required' },
] };

async function fixture(t, overrides = {}) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webai-vision-test-'));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const png = await sharp({
        create: { width: 12, height: 8, channels: 4, background: '#00000000' },
    }).png().toBuffer();
    const image = { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } };
    const options = {
        tempDir, imageLimit: 10, backendName: 'offline-test', logger,
        getSupportedModels: () => models,
        getImagePolicy: id => models.data.find(model => model.id === id)?.image_policy,
        getModelType: id => models.data.find(model => model.id === id)?.type,
        ...overrides,
    };
    return {
        tempDir, png, image, options,
        request(content, model = 'vision') {
            return parseRequest({ model, messages: [{ role: 'user', content }] }, options);
        },
    };
}

test('multiple images retain attachment order and transparent formulas get a white background', async t => {
    const f = await fixture(t);
    const result = await f.request([
        { type: 'text', text: 'Stem [image_1]' }, f.image,
        { type: 'text', text: ' A. [image_2]' }, f.image,
    ]);
    assert.equal(result.success, true);
    assert.equal(result.data.imagePaths.length, 2);
    assert.equal(result.data.strictImages, true);
    assert.match(result.data.prompt, /Stem \[image_1\]\[图片1\] A\. \[image_2\]\[图片2\]/);
    const { data, info } = await sharp(result.data.imagePaths[0]).raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.channels, 3);
    assert.deepEqual([...data.subarray(0, 3)], [255, 255, 255]);
    cleanupImagePaths(result.data.imagePaths);
    assert.deepEqual(fs.readdirSync(f.tempDir), []);
});

test('text mode keeps system instructions and multi-turn text without accepting lost image parts', async t => {
    const f = await fixture(t);
    const result = await parseRequest({
        model: 'vision', messages: [
            { role: 'system', content: 'JSON only' },
            { role: 'user', content: [{ type: 'text', text: 'Earlier' }, f.image] },
            { role: 'assistant', content: 'Earlier answer' },
            { role: 'user', content: [{ type: 'text', text: 'Now' }, f.image] },
        ],
    }, f.options);
    assert.equal(result.success, true);
    assert.match(result.data.prompt, /JSON only/);
    assert.match(result.data.prompt, /User: Earlier\[图片1\]/);
    assert.match(result.data.prompt, /User: Now\[图片2\]/);
    assert.equal(result.data.imagePaths.length, 2);
});

test('image count and text-only model restrictions apply before any image is written', async t => {
    const f = await fixture(t, { imageLimit: 1 });
    assert.equal((await f.request([f.image, f.image])).error.code, 'TOO_MANY_IMAGES');
    assert.equal((await f.request([f.image], 'text')).error.code, 'IMAGE_FORBIDDEN');
    assert.equal((await f.request('No image', 'draw')).error.code, 'IMAGE_REQUIRED');
    assert.deepEqual(fs.readdirSync(f.tempDir), []);
});

test('one corrupt or remote image fails the entire request and cleans earlier temporary images', async t => {
    const f = await fixture(t);
    for (const url of [
        'https://remote.invalid/picture.png', 'file:///private.png', 'data:image/png;base64,eA==',
        'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,not-base64',
        'data:image/png;base64,' + Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64'),
    ]) {
        const result = await f.request([f.image, { type: 'image_url', image_url: { url } }]);
        assert.equal(result.success, false);
        assert.equal(result.error.code, 'INVALID_IMAGE');
        assert.deepEqual(fs.readdirSync(f.tempDir), []);
    }
});

test('JPEG and WebP are fully decoded without recompressing valid attachments', async t => {
    const f = await fixture(t);
    for (const format of ['jpeg', 'webp']) {
        const raw = await sharp({
            create: { width: 64, height: 64, channels: 3, background: '#cc3366' },
        }).toFormat(format).toBuffer();
        const image = {
            type: 'image_url', image_url: { url: `data:image/${format};base64,${raw.toString('base64')}` },
        };
        const valid = await f.request([image]);
        assert.equal(valid.success, true);
        assert.deepEqual(fs.readFileSync(valid.data.imagePaths[0]), raw);
        cleanupImagePaths(valid.data.imagePaths);
        image.image_url.url = `data:image/${format};base64,${raw.subarray(0, raw.length - 2).toString('base64')}`;
        const corrupt = await f.request([f.image, image]);
        assert.equal(corrupt.success, false);
        assert.equal(corrupt.error.code, 'INVALID_IMAGE');
        assert.deepEqual(fs.readdirSync(f.tempDir), []);
    }
});

test('malformed message shapes and unsupported multimodal parts are rejected', async t => {
    const f = await fixture(t);
    for (const messages of [undefined, [], [null], [{ role: 'assistant', content: 'No user' }]]) {
        const result = await parseRequest({ model: 'vision', messages }, f.options);
        assert.equal(result.success, false);
    }
    for (const content of [null, [f.image, { type: 'audio', data: 'ignored' }], [{ type: 'image_url' }]]) {
        assert.equal((await f.request(content)).success, false);
        assert.deepEqual(fs.readdirSync(f.tempDir), []);
    }
});

test('ten small images are accepted but an eleventh is never silently removed', async t => {
    const f = await fixture(t);
    const ten = await f.request(Array(10).fill(f.image));
    assert.equal(ten.data.imagePaths.length, 10);
    cleanupImagePaths(ten.data.imagePaths);
    const eleven = await f.request(Array(11).fill(f.image));
    assert.equal(eleven.error.code, 'TOO_MANY_IMAGES');
    assert.deepEqual(fs.readdirSync(f.tempDir), []);
});

async function tick() {
    await new Promise(setImmediate);
}

test('upload tracker listens early, deduplicates IDs, and waits for all image bodies', async () => {
    const page = new EventEmitter();
    let finishBody;
    const tracker = createUploadConfirmation(page, 2, async response => response.id, 500);
    page.emit('response', { id: 'first' });
    page.emit('response', { id: 'first' });
    page.emit('response', { id: 'second', finished: () => new Promise(resolve => { finishBody = resolve; }) });
    let settled = false;
    tracker.promise.then(() => { settled = true; });
    await tick();
    assert.equal(settled, false);
    finishBody(null);
    assert.equal(await tracker.promise, 2);
    assert.equal(page.listenerCount('response'), 0);
    assert.equal(page.listenerCount('close'), 0);
    assert.equal(page.listenerCount('crash'), 0);
});

test('the same response cannot confirm multiple image uploads', async () => {
    const page = new EventEmitter();
    const tracker = createUploadConfirmation(page, 2, () => true, 20);
    const response = {};
    page.emit('response', response);
    page.emit('response', response);
    await assert.rejects(tracker.promise, /confirmed 1\/2/);
    assert.equal(page.listenerCount('response'), 0);
});

test('page close, async validator errors and interrupted bodies reject upload confirmation', async () => {
    for (const reason of ['close', 'validator', 'body']) {
        const page = new EventEmitter();
        const tracker = createUploadConfirmation(page, 1, async () => {
            if (reason === 'validator') throw new Error('offline error');
            return true;
        }, 100);
        if (reason === 'close') page.emit('close');
        else page.emit('response', { finished: async () => reason === 'body' ? new Error('closed') : null });
        await assert.rejects(tracker.promise, /IMAGE_UPLOAD_FAILED/);
        assert.equal(page.listenerCount('response'), 0);
    }
});

test('cancelling upload tracking always removes timers and listeners', async () => {
    const page = new EventEmitter();
    const tracker = createUploadConfirmation(page, 3, () => false, 10000);
    tracker.cancel();
    await tracker.promise;
    assert.equal(page.listenerCount('response'), 0);
    assert.equal(page.listenerCount('close'), 0);
});

test('strict image mode refuses adapters with no upload confirmation capability', async () => {
    await assert.rejects(pasteImages({}, 'input', ['offline.png'], {}, { strictImages: true }),
        /IMAGE_UPLOAD_UNVERIFIED/);
    await assert.rejects(uploadFilesViaChooser({}, 'button', ['offline.png'], {}, { strictImages: true }),
        /IMAGE_UPLOAD_UNVERIFIED/);
});

test('even a single text-only worker cannot receive an image request', async () => {
    const pool = new PoolManager({ backend: { pool: { failover: { enabled: false } } } });
    let calls = 0;
    pool.workers = [{
        name: 'text', supports: () => true, getImagePolicy: () => 'forbidden',
        generate: async () => { calls++; return { text: 'must not send' }; },
    }];
    const result = await pool.generate({}, 'Practice', ['image.png'], 'text', { strictImages: true });
    assert.match(result.error, /IMAGE_FORBIDDEN/);
    assert.equal(calls, 0);
});

test('mixed pools route images only to image-capable workers and keep strict metadata', async () => {
    const pool = new PoolManager({ backend: { pool: { failover: { enabled: false } } } });
    const calls = [];
    pool.workers = ['forbidden', 'optional'].map((policy, index) => ({
        name: `worker${index}`, busyCount: index, supports: () => true, getImagePolicy: () => policy,
        generate: async (ctx, prompt, paths, model, meta) => {
            calls.push({ policy, paths, meta });
            return { text: '{"Answer":["B"]}' };
        },
    }));
    assert.ok((await pool.generate({}, 'Practice', ['image.png'], 'vision', { strictImages: true })).text);
    assert.deepEqual(calls, [{ policy: 'optional', paths: ['image.png'], meta: { strictImages: true } }]);
});

async function routerFixture(t, overrides = {}) {
    const f = await fixture(t);
    const tasks = [];
    const router = createOpenAIRouter({
        backendName: 'offline', getModels: () => models,
        getImagePolicy: f.options.getImagePolicy, getModelType: f.options.getModelType,
        tempDir: f.tempDir, imageLimit: 10,
        queueManager: {
            canAcceptNonStreaming: () => true,
            addTask(task) {
                tasks.push(task);
                cleanupImagePaths(task.imagePaths);
                task.res.writeHead(200, { 'Content-Type': 'application/json' });
                task.res.end('{"queued":true}');
            },
            ...overrides,
        },
    });
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        router(req, res, url.pathname.replace(/^\/v1/, ''), url).catch(error => {
            res.writeHead(500);
            res.end(error.name);
        });
    });
    server.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return { ...f, tasks, url: `http://127.0.0.1:${server.address().port}/v1/chat/completions` };
}

test('HTTP route propagates complete multimodal tasks and strict image mode', async t => {
    const f = await routerFixture(t);
    const result = await fetch(f.url, {
        method: 'POST', body: JSON.stringify({
            model: 'vision', messages: [{ role: 'user', content: [f.image, f.image] }],
        }),
    });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).queued, true);
    assert.equal(f.tasks.length, 1);
    assert.equal(f.tasks[0].strictImages, true);
    assert.equal(f.tasks[0].imagePaths.length, 2);
    assert.deepEqual(fs.readdirSync(f.tempDir), []);
});

test('oversized HTTP bodies return 413 rather than a reset or a queued partial request', async t => {
    const f = await routerFixture(t);
    const result = await fetch(f.url, { method: 'POST', body: ' '.repeat(MAX_REQUEST_BYTES + 1) });
    assert.equal(result.status, 413);
    assert.equal((await result.json()).error.code, 'REQUEST_TOO_LARGE');
    assert.equal(f.tasks.length, 0);
});

test('invalid JSON and streaming image errors never echo request contents', async t => {
    const f = await routerFixture(t);
    const invalid = await fetch(f.url, { method: 'POST', body: 'private-base64-password{' });
    assert.equal(invalid.status, 400);
    assert.doesNotMatch(await invalid.text(), /private-base64-password/);
    const stream = await fetch(f.url, {
        method: 'POST', body: JSON.stringify({
            model: 'text', stream: true, messages: [{ role: 'user', content: [f.image] }],
        }),
    });
    assert.equal(stream.headers.get('content-type'), 'text/event-stream');
    const content = await stream.text();
    assert.match(content, /IMAGE_FORBIDDEN/);
    assert.match(content, /\[DONE\]/);
    assert.doesNotMatch(content, /base64/);
    assert.equal(f.tasks.length, 0);
});

test('queue failure cleans decoded images and emits a valid streaming error', async t => {
    const f = await routerFixture(t, { addTask() { throw new Error('private-content'); } });
    const response = await fetch(f.url, {
        method: 'POST', body: JSON.stringify({
            model: 'vision', stream: true, messages: [{ role: 'user', content: [f.image] }],
        }),
    });
    const body = await response.text();
    assert.match(body, /INTERNAL_ERROR/);
    assert.doesNotMatch(body, /private-content/);
    assert.deepEqual(fs.readdirSync(f.tempDir), []);
});
