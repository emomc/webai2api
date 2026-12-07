import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const directory = path.dirname(fileURLToPath(import.meta.url));
const dataDirectory = path.join(directory, 'data');
const configFile = path.join(dataDirectory, 'config.yaml');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class LocalError extends Error {}

function readConfig() {
    if (!fs.existsSync(configFile)) {
        fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
        const initial = {
            logLevel: 'info',
            server: {
                port: 3001,
                auth: 'sk-local-' + randomBytes(32).toString('hex'),
                keepalive: { mode: 'comment' },
                imageMarkdown: false
            },
            backend: {
                pool: {
                    strategy: 'least_busy',
                    failover: { enabled: false, maxRetries: 1 },
                    waitTimeout: 180000,
                    instances: [{
                        name: 'study_browser',
                        userDataMark: 'study',
                        workers: [{ name: 'deepseek', type: 'deepseek_text' }]
                    }]
                }
            },
            queue: { queueBuffer: 1, imageLimit: 1 },
            browser: {
                path: path.join(directory, 'camoufox', 'camoufox.exe'),
                headless: false,
                humanizeCursor: false,
                proxy: { enable: false }
            }
        };
        fs.writeFileSync(configFile, JSON.stringify(initial, null, 2) + '\n',
            { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    }
    const config = YAML.parse(fs.readFileSync(configFile, 'utf8'));
    if (!Number.isInteger(config?.server?.port) ||
        config.server.port < 1 || config.server.port > 65535 ||
        typeof config.server.auth !== 'string' || config.server.auth.length < 10) {
        throw new LocalError('Invalid local bridge port or token in data/config.yaml.');
    }
    return config;
}

async function request(config, route, method = 'GET') {
    return fetch(`http://127.0.0.1:${config.server.port}${route}`, {
        method,
        headers: { Authorization: `Bearer ${config.server.auth}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5000)
    });
}

async function status(config) {
    try {
        const response = await request(config, '/admin/status');
        if (!response.ok) return null;
        const result = await response.json();
        return result && typeof result.safeMode?.enabled === 'boolean' ? result : null;
    } catch {
        return null;
    }
}

async function portIsFree(port) {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once('error', () => resolve(false));
        server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
}

function report(config, state) {
    console.log(`WebUI: http://127.0.0.1:${config.server.port}`);
    console.log(`API: http://127.0.0.1:${config.server.port}/v1`);
    console.log(`Token: open ${configFile} and use server.auth (keep it private).`);
    if (state.safeMode.enabled) {
        throw new LocalError('Bridge is in safe mode. Check data/local-output.log before using the API.');
    }
    console.log('Bridge is running. AI login is NOT verified; sign in manually in its browser window.');
}

function acquireStartupLock() {
    const lockFile = path.join(dataDirectory, 'local-start.lock');
    if (fs.existsSync(lockFile)) {
        let owner;
        try {
            owner = JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid;
        } catch {
            throw new LocalError('Another startup may be in progress. Check data/local-start.lock.');
        }
        if (!Number.isInteger(owner) || owner < 1) {
            throw new LocalError('Invalid startup lock. Check data/local-start.lock.');
        }
        let alive = true;
        try {
            process.kill(owner, 0);
        } catch (error) {
            if (error.code === 'ESRCH') alive = false;
        }
        if (alive) throw new LocalError('Bridge startup is already in progress. Please wait.');
        fs.unlinkSync(lockFile);
    }
    let fd;
    try {
        fd = fs.openSync(lockFile, 'wx', 0o600);
    } catch (error) {
        if (error.code === 'EEXIST') {
            throw new LocalError('Bridge startup is already in progress. Please wait.');
        }
        throw error;
    }
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
    return () => {
        fs.closeSync(fd);
        fs.unlinkSync(lockFile);
    };
}

async function start(config) {
    const release = acquireStartupLock();
    try {
        await startLocked(config);
    } finally {
        release();
    }
}

async function startLocked(config) {
    const running = await status(config);
    if (running) {
        report(config, running);
        return;
    }
    if (!await portIsFree(config.server.port)) {
        throw new LocalError(`Port ${config.server.port} is occupied. No existing process was stopped.`);
    }
    const log = fs.openSync(path.join(dataDirectory, 'local-output.log'), 'a', 0o600);
    let child;
    try {
        child = spawn(process.execPath, ['supervisor.js'], {
            cwd: directory,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', log, log]
        });
        await new Promise((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });
        child.unref();
    } finally {
        fs.closeSync(log);
    }
    console.log('Starting the local bridge. Its AI browser window will open separately...');
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new LocalError('Bridge exited during startup. Check data/local-output.log.');
        }
        const state = await status(config);
        if (state) {
            report(config, state);
            return;
        }
        await sleep(1000);
    }
    throw new LocalError('Bridge startup timed out. Check data/local-output.log; it may still be starting.');
}

async function main() {
    const command = process.argv[2] || 'start';
    if (!['start', 'stop', 'status', 'key', 'check', 'course', 'backend'].includes(command)) {
        throw new LocalError('Usage: node local-control.mjs [start|stop|status|key|check|course|backend] [options]');
    }
    const config = readConfig();
    if (command === 'start') return start(config);
    if (command === 'key') {
        console.log(config.server.auth);
        return;
    }
    if (command === 'backend') {
        const project = path.resolve(directory, '..', 'chaoxing-3.1.4');
        const python = path.join(project, '.venv313', 'Scripts', 'python.exe');
        if (!fs.existsSync(python)) {
            throw new LocalError('The existing .venv313 Python environment was not found.');
        }
        const result = spawnSync(python, ['-m', 'backend', ...process.argv.slice(3)], {
            cwd: project,
            stdio: 'inherit',
            windowsHide: true,
            env: {
                ...process.env,
                WEBAI_API_KEY: config.server.auth,
                CHAOXING_AI_ENDPOINT: `http://127.0.0.1:${config.server.port}/v1`
            }
        });
        if (result.error) throw new LocalError('Cannot launch the headless backend.');
        process.exitCode = result.status ?? 1;
        return;
    }
    if (command === 'check' || command === 'course') {
        const project = path.resolve(directory, '..', 'chaoxing-3.1.4');
        const python = path.join(project, '.venv313', 'Scripts', 'python.exe');
        if (!fs.existsSync(python)) {
            throw new LocalError('The existing .venv313 Python environment was not found.');
        }
        let script = 'webai_check.py';
        let pythonConfig;
        let keyVariable;
        let options = process.argv.slice(3);
        if (command === 'course') {
            pythonConfig = path.join(project, 'config.ini');
            if (!fs.existsSync(pythonConfig)) {
                throw new LocalError('The course config.ini was not found.');
            }
            const state = await status(config);
            if (!state) {
                throw new LocalError('Local bridge is unavailable. Run start_webai.bat and sign into DeepSeek first.');
            }
            report(config, state);
            keyVariable = 'WEBAI_API_KEY';
            if (options.includes('--check')) {
                if (options.length !== 1) {
                    throw new LocalError('Use course --check alone to verify the course bridge configuration.');
                }
                options = ['--models'];
            } else {
                script = 'main.py';
            }
        } else {
            pythonConfig = path.join(dataDirectory, 'check.ini');
            keyVariable = 'WEBAI_LOCAL_CHECK_KEY';
            fs.writeFileSync(pythonConfig,
                '[tiku]\n' +
                `webai_endpoint = http://127.0.0.1:${config.server.port}/v1\n` +
                'webai_key_env = WEBAI_LOCAL_CHECK_KEY\n' +
                'webai_model = deepseek-search\n' +
                'webai_stream = true\n' +
                'webai_timeout = 240\n' +
                'min_interval_seconds = 3\n',
                { encoding: 'utf8', mode: 0o600 });
            if (!options.length) options = ['--models'];
        }
        const result = spawnSync(python,
            [path.join(project, script), '-c', pythonConfig, ...options],
            {
                cwd: project,
                stdio: 'inherit',
                windowsHide: true,
                env: { ...process.env, [keyVariable]: config.server.auth }
            });
        if (result.error) throw new LocalError('Cannot launch the local Python program.');
        process.exitCode = result.status ?? 1;
        return;
    }
    const state = await status(config);
    if (!state) {
        if (command === 'stop' && await portIsFree(config.server.port)) {
            console.log('Bridge is already stopped.');
            return;
        }
        throw new LocalError('No authenticated local bridge was found. No process was stopped.');
    }
    if (command === 'status') {
        report(config, state);
        return;
    }
    const response = await request(config, '/admin/stop', 'POST');
    if (!response.ok || !(await response.json()).success) {
        throw new LocalError('Bridge refused the stop request.');
    }
    for (let attempt = 0; attempt < 15; attempt++) {
        await sleep(1000);
        if (await portIsFree(config.server.port)) {
            console.log('Local bridge stopped.');
            return;
        }
    }
    throw new LocalError('Stop request sent, but the port is still occupied. Check the local log.');
}

main().catch((error) => {
    console.error(error instanceof LocalError ? error.message :
        'Local bridge command failed. Check WebAI2API/data/local-output.log and README_LOCAL_WEB_AI.md.');
    process.exitCode = 1;
});
