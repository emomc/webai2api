import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';

export function databaseStorageEnabled() {
    return process.env.WEBAI_STORAGE === 'sqlite';
}

function validateConfig(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('Configuration must be an object');
    }
    return config;
}

function validateDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
        || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
        throw new Error('Invalid statistics date');
    }
}

function validateRange(start, end) {
    validateDate(start);
    validateDate(end);
    if (start > end) throw new Error('Statistics date range is reversed');
}

export class StateDatabase {
    constructor(filename) {
        this.filename = filename;
        fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
        if (fs.existsSync(filename) && fs.lstatSync(filename).isSymbolicLink()) {
            throw new Error('The state database must not be a symbolic link');
        }
        this.db = new Database(filename, { timeout: 10000 });
        try {
            fs.chmodSync(filename, 0o600);
            const version = this.db.pragma('user_version', { simple: true });
            if (version > 1) throw new Error('The state database requires a newer application');
            this.db.pragma('journal_mode = WAL');
            this.db.pragma('synchronous = FULL');
            this.db.pragma('busy_timeout = 10000');
            this.db.transaction(() => {
                this.db.exec(`
                    CREATE TABLE IF NOT EXISTS runtime_config (
                        id INTEGER PRIMARY KEY CHECK(id = 1),
                        document TEXT NOT NULL CHECK(json_valid(document)),
                        revision INTEGER NOT NULL DEFAULT 1,
                        updated_at INTEGER NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS daily_stats (
                        date TEXT PRIMARY KEY,
                        success INTEGER NOT NULL DEFAULT 0 CHECK(success >= 0),
                        failed INTEGER NOT NULL DEFAULT 0 CHECK(failed >= 0)
                    );
                    CREATE TABLE IF NOT EXISTS legacy_imports (
                        name TEXT PRIMARY KEY,
                        imported_at INTEGER NOT NULL,
                        records INTEGER NOT NULL
                    );
                    PRAGMA user_version = 1;
                `);
            })();
        } catch (error) {
            this.db.close();
            throw error;
        }
    }

    readConfig(configPath) {
        return this.db.transaction(() => {
            const row = this.db.prepare('SELECT document FROM runtime_config WHERE id = 1').get();
            if (row) return validateConfig(JSON.parse(row.document));
            const config = validateConfig(yaml.parse(fs.readFileSync(configPath, 'utf8')));
            this.db.prepare('INSERT INTO runtime_config(id,document,updated_at) VALUES (1,?,?)')
                .run(JSON.stringify(config), Date.now());
            this.db.prepare('INSERT OR IGNORE INTO legacy_imports VALUES (?,?,?)')
                .run('config', Date.now(), 1);
            return config;
        }).immediate();
    }

    hasConfig() {
        return Boolean(this.db.prepare('SELECT 1 FROM runtime_config WHERE id = 1').get());
    }

    writeConfig(config) {
        validateConfig(config);
        this.db.prepare(`
            INSERT INTO runtime_config(id,document,updated_at) VALUES (1,?,?)
            ON CONFLICT(id) DO UPDATE SET document=excluded.document,
                revision=runtime_config.revision+1,updated_at=excluded.updated_at
        `).run(JSON.stringify(config), Date.now());
    }

    importStatistics(directory) {
        this.db.transaction(() => {
            if (this.db.prepare('SELECT 1 FROM legacy_imports WHERE name = ?').get('daily-stats')) return;
            const files = fs.existsSync(directory) ? fs.readdirSync(directory) : [];
            const insert = this.db.prepare('INSERT OR IGNORE INTO daily_stats VALUES (?,?,?)');
            let records = 0;
            for (const filename of files) {
                const match = /^stats_(\d{4}-\d{2}-\d{2})\.json$/.exec(filename);
                if (!match) continue;
                validateDate(match[1]);
                const source = path.join(directory, filename);
                const info = fs.lstatSync(source);
                if (!info.isFile() || info.size > 1024 * 1024) {
                    throw new Error('Invalid legacy statistics file');
                }
                const stats = JSON.parse(fs.readFileSync(source, 'utf8'));
                if (!stats || typeof stats !== 'object' || Array.isArray(stats)
                    || !['success', 'failed'].every((key) =>
                        stats[key] === undefined || (Number.isSafeInteger(stats[key]) && stats[key] >= 0))) {
                    throw new Error('Invalid legacy statistics counters');
                }
                insert.run(match[1], stats.success ?? 0, stats.failed ?? 0);
                records += 1;
            }
            this.db.prepare('INSERT INTO legacy_imports VALUES (?,?,?)')
                .run('daily-stats', Date.now(), records);
        }).immediate();
    }

    increment(date, kind) {
        validateDate(date);
        if (!['success', 'failed'].includes(kind)) throw new Error('Invalid statistics counter');
        this.db.prepare(`
            INSERT INTO daily_stats(date,success,failed) VALUES (?,?,?)
            ON CONFLICT(date) DO UPDATE SET success=daily_stats.success+excluded.success,
                failed=daily_stats.failed+excluded.failed
        `).run(date, kind === 'success' ? 1 : 0, kind === 'failed' ? 1 : 0);
    }

    today(date) {
        validateDate(date);
        return this.db.prepare('SELECT success,failed FROM daily_stats WHERE date=?').get(date)
            ?? { success: 0, failed: 0 };
    }

    range(start, end) {
        validateRange(start, end);
        return this.db.prepare(`
            SELECT COALESCE(sum(success),0) AS success,COALESCE(sum(failed),0) AS failed,
                count(*) AS days FROM daily_stats WHERE date BETWEEN ? AND ?
        `).get(start, end);
    }

    clearRange(start, end) {
        validateRange(start, end);
        return { deleted: this.db.prepare('DELETE FROM daily_stats WHERE date BETWEEN ? AND ?').run(start, end).changes };
    }

    summary() {
        const stats = this.db.prepare('SELECT count(*) AS days FROM daily_stats').get();
        const config = this.db.prepare('SELECT revision FROM runtime_config WHERE id=1').get();
        let bytes = 0;
        for (const suffix of ['', '-wal']) {
            try {
                bytes += fs.statSync(this.filename + suffix).size;
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
        }
        return {
            engine: 'sqlite', status: 'ok', schema_version: 1, journal_mode: 'wal',
            database_bytes: bytes, stats_days: stats.days, config_revision: config?.revision ?? 0,
            history_engine: 'sqlite',
        };
    }

    close() {
        this.db.close();
    }
}

let stateDatabase;

export function getStateDatabase() {
    stateDatabase ??= new StateDatabase(path.join(process.cwd(), 'data', 'state.sqlite3'));
    return stateDatabase;
}

export function readStoredConfig(configPath) {
    if (databaseStorageEnabled()) return getStateDatabase().readConfig(configPath);
    return validateConfig(yaml.parse(fs.readFileSync(configPath, 'utf8')));
}

export function writeStoredConfig(configPath, config) {
    if (databaseStorageEnabled()) {
        getStateDatabase().writeConfig(config);
        return;
    }
    fs.writeFileSync(configPath, yaml.stringify(config, { indent: 2, lineWidth: 0 }), 'utf8');
}

export function getStorageSummary() {
    return databaseStorageEnabled() ? getStateDatabase().summary()
        : { engine: 'files', status: 'ok', history_engine: 'sqlite' };
}
