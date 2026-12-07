import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PoolManager } from '../src/backend/pool/PoolManager.js';
import { Worker } from '../src/backend/pool/Worker.js';
import { registry } from '../src/backend/registry.js';

const originalDirectory = process.cwd();
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webai-queue-test-'));
process.chdir(directory);
process.env.WEBAI_STORAGE = 'legacy';
const { createQueueManager } = await import('../src/server/queue.js');
after(() => {
    process.chdir(originalDirectory);
    assert.ok(path.resolve(directory).startsWith(path.join(os.tmpdir(), 'webai-queue-test-')));
    fs.rmSync(directory, { recursive: true, force: true });
});

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

async function until(condition) {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (condition()) return;
        await delay(5);
    }
    assert.fail('Queue did not reach the expected state');
}

class Response extends EventEmitter {
    writableEnded = false;
    destroyed = false;
    chunks = [];
    writeHead() {}
    write(chunk) { this.chunks.push(chunk); }
    end(chunk) {
        if (chunk) this.chunks.push(chunk);
        this.writableEnded = true;
        this.emit('close');
    }
    disconnect() {
        this.destroyed = true;
        this.emit('close');
    }
}

function task(id, images = []) {
    return {
        id, res: new Response(), prompt: 'Synthetic offline test', imagePaths: images,
        modelId: 'test', modelName: 'test', isStreaming: true, strictImages: !!images.length
    };
}

function queue(generate, initBrowser = async () => ({}), maxConcurrent = 1) {
    return createQueueManager({ maxConcurrent, queueBuffer: 10, keepaliveMode: 'comment' }, {
        generate, initBrowser, config: {}
    });
}

test('disconnecting a queued client removes its request and temporary images without generating', async () => {
    const gate = deferred();
    const calls = [];
    const manager = queue(async (_context, prompt) => {
        calls.push(prompt);
        await gate.promise;
        return { text: '{"Answer":["B"]}' };
    });
    const active = task('active');
    manager.addTask(active);
    await until(() => calls.length === 1);
    const filename = path.join(directory, 'cancelled.png');
    fs.writeFileSync(filename, 'offline-fixture');
    const pending = task('pending', [filename]);
    manager.addTask(pending);
    assert.equal(manager.getStatus().queueLength, 1);
    pending.res.disconnect();
    await until(() => !fs.existsSync(filename));
    assert.equal(manager.getStatus().queueLength, 0);
    assert.equal(pending.res.listenerCount('close'), 0);
    gate.resolve();
    await until(() => manager.getStatus().total === 0);
    assert.equal(calls.length, 1);
    assert.equal(active.res.listenerCount('close'), 0);
});

test('an active disconnect keeps its slot and images until the adapter has really settled', async () => {
    const gate = deferred();
    const started = deferred();
    const filename = path.join(directory, 'active.png');
    fs.writeFileSync(filename, 'offline-fixture');
    let signal;
    const manager = queue(async (_context, _prompt, _paths, _model, meta) => {
        signal = meta.signal;
        started.resolve();
        await gate.promise;
        return { text: 'must-not-be-sent' };
    });
    const active = task('active-disconnect', [filename]);
    manager.addTask(active);
    await started.promise;
    active.res.disconnect();
    assert.ok(signal.aborted);
    assert.equal(manager.getStatus().processing, 1);
    assert.ok(fs.existsSync(filename));
    gate.resolve();
    await until(() => manager.getStatus().total === 0);
    assert.ok(!fs.existsSync(filename));
    assert.deepEqual(active.res.chunks, []);
});

test('a client disconnected during browser initialization never reaches generation', async () => {
    const initializing = deferred();
    let generated = false;
    const manager = queue(async () => { generated = true; }, () => initializing.promise);
    const active = task('init-disconnect');
    manager.addTask(active);
    active.res.disconnect();
    initializing.resolve({});
    await until(() => manager.getStatus().total === 0);
    assert.equal(generated, false);
});

test('already disconnected clients never enter the queue', async () => {
    let generated = false;
    const manager = queue(async () => { generated = true; });
    const closed = task('already-closed');
    closed.res.disconnect();
    manager.addTask(closed);
    await delay(10);
    assert.equal(generated, false);
    assert.equal(manager.getStatus().total, 0);
});

test('rate limit codes survive adapter wrappers and the queue does not emit a fake success', async () => {
    for (const result of [
        { error: 'RATE_LIMITED: upstream rejected generation', code: 'RATE_LIMITED', retryable: false },
        { error: 'Wrapped adapter error: RATE_LIMITED: upstream rejected generation', retryable: false },
    ]) {
        const manager = queue(async () => result);
        const request = task('rate-limited-' + Number(!!result.code));
        manager.addTask(request);
        await until(() => manager.getStatus().total === 0);
        const body = request.res.chunks.join('');
        assert.match(body, /"code":"RATE_LIMITED"/);
        assert.doesNotMatch(body, /"choices"/);
        assert.equal(request.res.listenerCount('close'), 0);
    }
});

test('a real HTTP disconnect removes its waiting request', async () => {
    const gate = deferred();
    const arrived = deferred();
    const manager = queue(async () => { await gate.promise; return { text: 'done' }; });
    manager.addTask(task('blocking-http'));
    const server = http.createServer((_request, response) => {
        manager.addTask({ ...task('http-client'), res: response });
        arrived.resolve();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const client = http.get(`http://127.0.0.1:${server.address().port}`);
    client.on('error', () => {});
    try {
        await arrived.promise;
        assert.equal(manager.getStatus().queueLength, 1);
        client.destroy();
        await until(() => manager.getStatus().queueLength === 0);
    } finally {
        client.destroy();
        gate.resolve();
        await until(() => manager.getStatus().total === 0);
        await new Promise(resolve => server.close(resolve));
    }
});

test('requests for the same browser worker are serialized, even across model IDs', async () => {
    const pool = new PoolManager({ backend: { pool: {} } });
    const gate = deferred();
    const calls = [];
    const worker = {
        async generate(_context, prompt) {
            calls.push(prompt);
            if (prompt === 'first') await gate.promise;
            return { text: prompt };
        }
    };
    const first = pool._safeExecuteWorker(worker, {}, 'first', [], 'model-one', {});
    const second = pool._safeExecuteWorker(worker, {}, 'second', [], 'model-two', {});
    await until(() => calls.length === 1);
    assert.deepEqual(calls, ['first']);
    gate.resolve();
    assert.deepEqual(await Promise.all([first, second]), [{ text: 'first' }, { text: 'second' }]);
    assert.deepEqual(calls, ['first', 'second']);
    assert.equal(pool.workerTails.has(worker), false);
});

test('independent browser workers can run concurrently and a cancelled waiter never starts', async () => {
    const pool = new PoolManager({ backend: { pool: {} } });
    const gate = deferred();
    const calls = [];
    const firstWorker = { async generate() { calls.push('first'); await gate.promise; return { text: 'first' }; } };
    const secondWorker = { async generate() { calls.push('second'); return { text: 'second' }; } };
    const first = pool._safeExecuteWorker(firstWorker, {}, '', [], 'one', {});
    const controller = new AbortController();
    const cancelled = pool._safeExecuteWorker(firstWorker, {}, '', [], 'other-mode', { signal: controller.signal });
    controller.abort();
    assert.deepEqual(await pool._safeExecuteWorker(secondWorker, {}, '', [], 'two', {}), { text: 'second' });
    assert.deepEqual(calls, ['first', 'second']);
    gate.resolve();
    await first;
    assert.deepEqual(await cancelled, { error: 'CLIENT_DISCONNECTED', retryable: false });
    assert.equal(calls.filter(call => call === 'first').length, 1);
});

test('a failing browser worker releases its mutex for the next request', async () => {
    const pool = new PoolManager({ backend: { pool: {} } });
    let calls = 0;
    const worker = {
        async generate() {
            if (++calls === 1) throw new Error('synthetic failure');
            return { text: 'recovered' };
        }
    };
    const results = await Promise.all([
        pool._safeExecuteWorker(worker, {}, '', [], 'one', {}),
        pool._safeExecuteWorker(worker, {}, '', [], 'one', {})
    ]);
    assert.ok(results[0].error);
    assert.deepEqual(results[1], { text: 'recovered' });
    assert.equal(pool.workerTails.has(worker), false);
});

function browserWorker(timeout = 1000) {
    const worker = new Worker({ backend: { pool: { waitTimeout: timeout } } }, { name: 'offline-worker' });
    const page = new EventEmitter();
    let closed = false;
    page.isClosed = () => closed;
    page.close = async () => {
        closed = true;
        page.emit('close');
    };
    worker.browser = {};
    worker.page = page;
    worker.initialized = true;
    return { worker, page };
}

test('the generation deadline retires its page but keeps the worker locked until adapter cleanup', async () => {
    const { worker, page } = browserWorker(30);
    const adapterCleanup = deferred();
    let recreated = false;
    let finished = false;
    worker._recreatePage = async () => { recreated = true; };
    worker._registerPageCloseHandler();
    const adapter = {
        async generate(context) {
            context.reportStage('typing');
            await adapterCleanup.promise;
            return { text: 'late result must not be used' };
        }
    };
    const pending = worker._runAdapter(adapter, { page }, '', [], 'test');
    pending.then(() => { finished = true; });
    await until(() => page.isClosed());
    assert.equal(worker.page, null);
    assert.equal(worker.initialized, false);
    assert.equal(recreated, false);
    assert.equal(finished, false);
    adapterCleanup.resolve();
    assert.deepEqual(await pending, {
        error: 'GENERATION_TIMEOUT: stage=typing', retryable: true
    });
});

test('disconnecting an active client closes its page and releases its queue slot after cleanup', async () => {
    const { worker, page } = browserWorker();
    const started = deferred();
    const adapter = {
        async generate() {
            started.resolve();
            await new Promise(resolve => page.once('close', resolve));
            return { text: 'discard this cancelled answer' };
        }
    };
    const manager = queue((_ctx, prompt, images, model, meta) => worker._runAdapter(
        adapter, { page }, prompt, images, model, meta
    ));
    const active = task('cancel-real-worker');
    manager.addTask(active);
    await started.promise;
    active.res.disconnect();
    await until(() => manager.getStatus().total === 0);
    assert.equal(page.isClosed(), true);
    assert.deepEqual(active.res.chunks, []);
});

test('a page close failure does not release the worker while adapter work is still active', async () => {
    const { worker, page } = browserWorker(20);
    const cleanup = deferred();
    let closeAttempted = false;
    let finished = false;
    page.close = async () => {
        closeAttempted = true;
        throw new Error('synthetic transport failure');
    };
    const pending = worker._runAdapter({
        async generate() { await cleanup.promise; return { text: 'discard late result' }; }
    }, { page }, '', [], 'test');
    pending.then(() => { finished = true; });
    await until(() => closeAttempted);
    assert.equal(finished, false);
    assert.equal(worker.page, null);
    cleanup.resolve();
    assert.equal((await pending).error, 'GENERATION_TIMEOUT: stage=starting');
});

test('a completed request preserves its page and detaches cancellation and deadline handlers', async () => {
    const { worker, page } = browserWorker(30);
    const controller = new AbortController();
    const result = await worker._runAdapter(
        { async generate() { return { text: 'ready' }; } }, { page }, '', [], 'test',
        { signal: controller.signal }
    );
    assert.deepEqual(result, { text: 'ready' });
    controller.abort();
    await delay(50);
    assert.equal(page.isClosed(), false);
    assert.equal(worker.page, page);
});

test('an already cancelled request never enters the adapter or touches the page', async () => {
    const { worker, page } = browserWorker();
    const controller = new AbortController();
    controller.abort();
    const result = await worker._runAdapter(
        { async generate() { assert.fail('cancelled adapter was called'); } },
        { page }, '', [], 'test', { signal: controller.signal }
    );
    assert.equal(result.retryable, false);
    assert.equal(page.isClosed(), false);
});

test('a retired page is recreated in the existing browser without restarting other workers', async () => {
    const { worker, page } = browserWorker();
    worker.initialized = false;
    worker.page = null;
    worker._recreatePage = async () => {
        worker.page = page;
        worker.initialized = true;
    };
    worker._reinit = async () => { assert.fail('shared browser must not restart'); };
    const key = 'offline-deadline-test';
    registry.adapters.set(key, { async generate() { return { text: 'recovered' }; } });
    try {
        assert.deepEqual(await worker._executeAdapter({}, key, 'test', '', [], {}), { text: 'recovered' });
        assert.equal(worker.busyCount, 0);
    } finally {
        registry.adapters.delete(key);
    }
});

test('a late close event from a retired page cannot clear a replacement page', async () => {
    const { worker, page } = browserWorker();
    worker._registerPageCloseHandler();
    const replacement = {};
    worker.page = replacement;
    page.emit('close');
    assert.equal(worker.page, replacement);
    assert.equal(worker.initialized, true);
});
