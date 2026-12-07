export async function waitForService(check, { attempts = 20, delay = 2000, sleep = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
            if (await check()) return;
        } catch (error) {
            if (error.status === 401 || error.status === 403) throw error;
        }
        if (attempt + 1 < attempts) await sleep(delay);
    }
    throw new Error('服务恢复超时，请检查服务日志后重试');
}
