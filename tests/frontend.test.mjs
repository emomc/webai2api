import assert from 'node:assert/strict';
import test from 'node:test';
import { navigation, sectionForPath, titleForPath } from '../webui/src/lib/navigation.js';
import { AdminRequestError, readAdminJSON, adminErrorMessage } from '../webui/src/lib/admin.js';
import { waitForService } from '../webui/src/lib/service.js';

test('all pages have exactly one category and their own sidebar label', () => {
    const paths = new Set();
    for (const section of navigation) {
        assert.equal(sectionForPath(section.path).key, section.key);
        for (const item of section.items) {
            assert.ok(!paths.has(item.path));
            paths.add(item.path);
            assert.equal(sectionForPath(item.path).key, section.key);
            assert.equal(titleForPath(item.path), item.label);
        }
    }
    assert.equal(paths.size, 9);
    assert.equal(sectionForPath('/tools/request').key, 'workspace');
    assert.equal(sectionForPath('/tools/display').key, 'tools');
    assert.equal(sectionForPath('/unknown').key, 'workspace');
});

test('admin JSON rejects authentication errors instead of treating them as service state', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 401 }));
    await assert.rejects(readAdminJSON('/admin/vnc/status'), (error) => {
        assert.equal(error.status, 401);
        assert.match(adminErrorMessage(error), /重新登录/);
        return true;
    });
});

test('admin JSON distinguishes server failure and network failure', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503 }));
    await assert.rejects(readAdminJSON('/admin/status'), (error) => {
        assert.ok(error instanceof AdminRequestError);
        assert.match(adminErrorMessage(error), /503/);
        return true;
    });
    fetch.mock.mockImplementation(async () => { throw new TypeError('network unavailable'); });
    await assert.rejects(readAdminJSON('/admin/status'), (error) => {
        assert.match(adminErrorMessage(error), /保留上次数据/);
        return true;
    });
});

test('successful admin reads preserve headers, accept a signal, and return parsed data', async (t) => {
    const signal = new AbortController().signal;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, '/admin/status');
        assert.equal(options.headers.Authorization, 'Bearer offline-only');
        assert.equal(options.signal, signal);
        return { ok: true, status: 200, json: async () => ({ status: 'xvfb' }) };
    });
    assert.deepEqual(await readAdminJSON('/admin/status', {
        headers: { Authorization: 'Bearer offline-only' }, signal,
    }), { status: 'xvfb' });
});

test('service recovery requires a successful fresh read and rejects a timeout', async () => {
    let calls = 0;
    await waitForService(async () => {
        calls += 1;
        if (calls === 1) throw new TypeError('connection refused');
        return calls === 3;
    }, { sleep: async () => {} });
    assert.equal(calls, 3);
    await assert.rejects(waitForService(async () => false, {
        attempts: 2, sleep: async () => {},
    }), /超时/);
});

test('service recovery stops immediately when authentication fails', async () => {
    let calls = 0;
    await assert.rejects(waitForService(async () => {
        calls += 1;
        throw new AdminRequestError(401);
    }, { sleep: async () => {} }));
    assert.equal(calls, 1);
});
