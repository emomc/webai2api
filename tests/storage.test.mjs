import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { StateDatabase } from '../src/storage/state.js';

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webai-database-test-'));
    const handles = [];
    t.after(() => {
        for (const handle of handles) handle.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    return {
        directory,
        open() {
            const db = new StateDatabase(path.join(directory, 'state.sqlite3'));
            handles.push(db);
            return db;
        },
    };
}

test('config migrates once, persists updates, and leaves YAML untouched', (t) => {
    const setup = fixture(t);
    const configPath = path.join(setup.directory, 'config.yaml');
    const original = 'server:\n  port: 3000\n  auth: test-only-private-token\nbrowser:\n  geoip: false\n';
    fs.writeFileSync(configPath, original);
    const db = setup.open();
    const config = db.readConfig(configPath);
    assert.equal(config.browser.geoip, false);
    config.server.port = 3100;
    db.writeConfig(config);
    assert.equal(setup.open().readConfig(configPath).server.port, 3100);
    assert.equal(fs.readFileSync(configPath, 'utf8'), original);
    assert.equal(db.summary().config_revision, 2);
    assert.ok(!JSON.stringify(db.summary()).includes('private-token'));
    fs.unlinkSync(configPath);
    assert.equal(db.readConfig(configPath).server.port, 3100);
});

test('statistics import is transactional and deletion does not reimport old JSON', (t) => {
    const setup = fixture(t);
    const logs = path.join(setup.directory, 'logs');
    fs.mkdirSync(logs);
    fs.writeFileSync(path.join(logs, 'stats_2026-10-16.json'), '{"success":7,"failed":2}');
    fs.writeFileSync(path.join(logs, 'stats_2026-10-17.json'), '{"success":3,"failed":1}');
    const db = setup.open();
    db.importStatistics(logs);
    assert.deepEqual(db.range('2026-10-16', '2026-10-17'), { success: 10, failed: 3, days: 2 });
    assert.deepEqual(db.clearRange('2026-10-16', '2026-10-16'), { deleted: 1 });
    setup.open().importStatistics(logs);
    assert.deepEqual(db.range('2026-10-16', '2026-10-17'), { success: 3, failed: 1, days: 1 });
    assert.equal(fs.readFileSync(path.join(logs, 'stats_2026-10-16.json'), 'utf8'), '{"success":7,"failed":2}');
});

test('two connections increment without overwriting each other', (t) => {
    const setup = fixture(t);
    const first = setup.open();
    const second = setup.open();
    for (let i = 0; i < 100; i += 1) {
        first.increment('2026-10-17', 'success');
        second.increment('2026-10-17', 'success');
        second.increment('2026-10-17', 'failed');
    }
    assert.deepEqual(setup.open().today('2026-10-17'), { success: 200, failed: 100 });
    assert.equal(first.db.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(first.db.pragma('synchronous', { simple: true }), 2);
});

test('bad legacy counters leave no partial rows or migration marker', (t) => {
    const setup = fixture(t);
    const logs = path.join(setup.directory, 'logs');
    fs.mkdirSync(logs);
    fs.writeFileSync(path.join(logs, 'stats_2026-10-16.json'), '{"success":7}');
    fs.writeFileSync(path.join(logs, 'stats_2026-10-17.json'), '{"success":-1}');
    const db = setup.open();
    assert.throws(() => db.importStatistics(logs), /Invalid legacy/);
    assert.deepEqual(db.range('2026-10-16', '2026-10-17'), { success: 0, failed: 0, days: 0 });
    fs.writeFileSync(path.join(logs, 'stats_2026-10-17.json'), '{"failed":2}');
    db.importStatistics(logs);
    assert.deepEqual(db.range('2026-10-16', '2026-10-17'), { success: 7, failed: 2, days: 2 });
});

test('invalid config does not commit a migration', (t) => {
    const setup = fixture(t);
    const source = path.join(setup.directory, 'config.yaml');
    fs.writeFileSync(source, '- invalid-array');
    const db = setup.open();
    assert.throws(() => db.readConfig(source), /must be an object/);
    assert.equal(db.summary().config_revision, 0);
    fs.writeFileSync(source, 'server:\n  port: 3000');
    assert.equal(db.readConfig(source).server.port, 3000);
});

test('dates and counter names are validated', (t) => {
    const db = fixture(t).open();
    for (const date of ['2026-02-30', '2026-13-01', '../bad', '2026-1-1']) {
        assert.throws(() => db.today(date));
    }
    assert.throws(() => db.increment('2026-10-17', 'other'), /Invalid statistics counter/);
    assert.throws(() => db.range('2026-10-17', '2026-10-16'), /reversed/);
    assert.deepEqual(db.today('2026-10-17'), { success: 0, failed: 0 });
});

test('future schemas are rejected without resetting them', (t) => {
    const setup = fixture(t);
    const db = setup.open();
    db.db.pragma('user_version=99');
    assert.throws(() => new StateDatabase(db.filename), /newer application/);
    assert.equal(db.db.pragma('user_version', { simple: true }), 99);
});

test('database summary contains no stored config fields', (t) => {
    const setup = fixture(t);
    const db = setup.open();
    db.writeConfig({ server: { auth: 'unit-test-secret', port: 3000 } });
    assert.equal(db.summary().engine, 'sqlite');
    assert.ok(db.summary().database_bytes > 0);
    assert.ok(!JSON.stringify(db.summary()).includes('unit-test-secret'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(db.filename).mode & 0o077, 0);
});

test('config loading and management survive restart without the legacy YAML', (t) => {
    const setup = fixture(t);
    const data = path.join(setup.directory, 'data');
    fs.mkdirSync(data);
    const db = new StateDatabase(path.join(data, 'state.sqlite3'));
    db.writeConfig({
        server: { port: 3000, auth: 'offline-only-token' },
        backend: { pool: { instances: [{ name: 'test', workers: [{ name: 'test', type: 'test' }] }] } },
    });
    db.close();
    fs.writeFileSync(path.join(setup.directory, 'config.example.yaml'), 'server:\n  port: 3999');
    const configModule = pathToFileURL(path.resolve('src/config/index.js')).href;
    const managerModule = pathToFileURL(path.resolve('src/config/manager.js')).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { loadConfig } from ${JSON.stringify(configModule)};
        import { getServerConfig, saveServerConfig } from ${JSON.stringify(managerModule)};
        if (loadConfig().server.port !== 3000) process.exit(1);
        if (getServerConfig().port !== 3000) process.exit(2);
        saveServerConfig({ port: 3100 });
        if (getServerConfig().port !== 3100) process.exit(3);
    `], { cwd: setup.directory, env: { ...process.env, WEBAI_STORAGE: 'sqlite' }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(data, 'config.yaml')), false);
});
