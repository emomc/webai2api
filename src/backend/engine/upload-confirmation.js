/**
 * Listen before attaching files. A timeout, page close, or partial upload is a failure.
 */
export function createUploadConfirmation(page, expected, validator, timeout = 60000) {
    let resolvePromise;
    let rejectPromise;
    let settled = false;
    let count = 0;
    let pending = Promise.resolve();
    const seen = new WeakSet();
    const identifiers = new Set();
    const promise = new Promise((resolve, reject) => {
        resolvePromise = resolve;
        rejectPromise = reject;
    });
    promise.catch(() => {});
    function cleanup() {
        clearTimeout(timer);
        page.off('response', onResponse);
        page.off('close', onClose);
        page.off('crash', onClose);
    }
    function finish(error) {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) rejectPromise(error);
        else resolvePromise(count);
    }
    const onClose = () => finish(new Error('IMAGE_UPLOAD_FAILED: page closed before all uploads completed'));
    const onResponse = response => {
        if (seen.has(response)) return;
        seen.add(response);
        pending = pending.then(async () => {
            if (settled) return;
            const result = await validator(response);
            if (result && typeof response.finished === 'function') {
                const failure = await response.finished();
                if (failure) throw failure;
            }
            if (settled) return;
            if (typeof result === 'string') {
                if (identifiers.has(result)) return;
                identifiers.add(result);
            }
            if (result) count++;
            if (count >= expected) finish();
        }).catch(() => finish(new Error('IMAGE_UPLOAD_FAILED: upload confirmation failed')));
    };
    const timer = setTimeout(() => finish(new Error(
        `IMAGE_UPLOAD_TIMEOUT: confirmed ${count}/${expected}; incomplete images were not sent`
    )), timeout);
    page.on('response', onResponse);
    page.on('close', onClose);
    page.on('crash', onClose);
    return { promise, cancel: () => finish() };
}
