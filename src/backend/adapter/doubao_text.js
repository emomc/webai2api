/**
 * @fileoverview 豆包 (Doubao) 文本生成适配器
 */

import {
    humanType,
    safeClick,
    uploadFilesViaChooser
} from '../engine/utils.js';
import { createUploadConfirmation } from '../engine/upload-confirmation.js';
import {
    normalizePageError,
    waitForInput,
    gotoWithCheck
} from '../utils/index.js';
import { logger } from '../../utils/logger.js';
import { ADAPTER_ERRORS } from '../../server/errors.js';

// --- 配置常量 ---
const TARGET_URL = 'https://www.doubao.com/chat/';
const RATE_LIMIT_COOLDOWN_MS = 60000;
const rateLimitCooldowns = new WeakMap();
export const DOUBAO_SELECTORS = Object.freeze({
    input: [
        'textarea[data-testid="chat_input_input"]:visible',
        '[data-testid="chat_input_input"][contenteditable="true"]:visible',
        '[data-testid="chat_input_input"] [contenteditable="true"]:visible',
        'textarea.semi-input-textarea:visible'
    ].join(', '),
    login: '[data-testid="to_login_button"]:visible, button[class*="login-btn-header"]:visible',
    upload: '[data-testid="upload_file_button"]:visible',
    fileInput: 'input[type="file"][data-testid="upload-file-input"]',
    send: '[data-testid="chat_input_send_button"]:visible, button#flow-end-msg-send:visible'
});
export const DOUBAO_MODEL_NAMES = Object.freeze({
    seed: /(?:^|\s)(?:Fast|快速)(?:\s|$)/,
    'seed-thinking': /(?:^|\s)(?:Think|思考)(?:\s|$)/,
    'seed-pro': /(?:^|\s)(?:Pro|专家|專家)(?:\s|$)/
});

export async function waitForDoubaoInput(page) {
    const ready = page.locator(`${DOUBAO_SELECTORS.input}, ${DOUBAO_SELECTORS.login}`).first();
    await waitForInput(page, ready, { click: false });
    const login = page.locator(DOUBAO_SELECTORS.login).first();
    if (await login.isVisible()) {
        // Allow client-side session restoration before treating the page as logged out.
        await login.waitFor({ state: 'hidden', timeout: 1500 }).catch(() => {
            throw new Error('AUTH_REQUIRED: 豆包尚未登录，请在服务器 AI 管理的浏览器显示中登录豆包后重试');
        });
    }
    const input = page.locator(DOUBAO_SELECTORS.input).first();
    await waitForInput(page, input, { click: false });
    return input;
}

export async function uploadDoubaoImages(page, imgPaths, meta = {}) {
    const expectedUploadPaths = new Set();
    const uploadValidator = async response => {
        if (response.status() !== 200) return false;
        const url = response.url();
        if (url.includes('Action=ApplyImageUpload')) {
            const json = await response.json();
            for (const info of json.Result?.UploadAddress?.StoreInfos || []) {
                if (info.StoreUri) expectedUploadPaths.add(info.StoreUri);
            }
            return false;
        }
        if (response.request().method() !== 'POST') return false;
        for (const path of expectedUploadPaths) {
            if (url.includes(path)) return path;
        }
        return false;
    };
    const fileInput = page.locator(DOUBAO_SELECTORS.fileInput).first();
    let uploadTarget = page.locator(DOUBAO_SELECTORS.upload).first();
    if (!await fileInput.count() && await uploadTarget.isVisible()
        && await uploadTarget.getAttribute('aria-haspopup') === 'menu') {
        await safeClick(page, uploadTarget, { bias: 'button', waitStable: false });
        await fileInput.waitFor({ state: 'attached', timeout: 5000 });
    }
    if (await fileInput.count()) {
        const confirmation = createUploadConfirmation(page, imgPaths.length, uploadValidator);
        try {
            // The logged-in "+" opens a menu, not a file chooser. Its hidden input is usable directly.
            await fileInput.setInputFiles(imgPaths, { timeout: 10000 });
            await confirmation.promise;
        } finally {
            confirmation.cancel();
        }
        return;
    }
    if (!await uploadTarget.isVisible()) {
        const uploadMenuBtn = page.locator('#input-engine-container button[aria-haspopup="menu"]')
            .filter({ hasNot: page.locator('text=/Fast|Think|Pro|快速|思考|专家|專家|更多/') })
            .first();
        await safeClick(page, uploadMenuBtn, { bias: 'button', waitStable: false });
        uploadTarget = page.getByRole('menuitem')
            .filter({ hasText: /上传文件或图片|上傳檔案或圖片|Upload File or Image/ }).first();
    }
    await uploadFilesViaChooser(page, uploadTarget, imgPaths, { uploadValidator }, meta);
}

export async function selectDoubaoModel(page, modelId, meta = {}) {
    const selectedId = modelId || 'seed';
    const modelMenuName = DOUBAO_MODEL_NAMES[selectedId];
    if (!modelMenuName) throw new Error('MODEL_UNAVAILABLE: unsupported Doubao mode');
    const modelSelectorBtn = page.locator(
        '[data-testid="chat_input_action_model"]:visible, #input-engine-container button[aria-haspopup="menu"]:visible'
    ).filter({ hasText: /Fast|Think|Pro|快速|思考|专家|專家/ }).first();
    try {
        // The restored composer can become editable before its model control mounts.
        await modelSelectorBtn.waitFor({ state: 'visible', timeout: 15000 });
    } catch {
        throw new Error('MODEL_UNAVAILABLE: cannot confirm the selected Doubao mode');
    }
    if (modelMenuName.test(await modelSelectorBtn.innerText())) {
        logger.info('适配器', `豆包模式已确认: ${selectedId}`, meta);
        return;
    }
    const menuItem = page.getByRole('menuitem', { name: modelMenuName }).first();
    for (let attempt = 1; attempt <= 3; attempt++) {
        await safeClick(page, modelSelectorBtn, { bias: 'button', waitStable: false });
        try {
            await menuItem.waitFor({ state: 'visible', timeout: 3000 });
            break;
        } catch {
            logger.warn('适配器', `模型菜单未弹出，重试 ${attempt}/3`, meta);
            if (attempt === 3) throw new Error('模型选择菜单未弹出');
        }
    }
    await safeClick(page, menuItem, { bias: 'button', waitStable: false });
    await menuItem.waitFor({ state: 'hidden', timeout: 5000 });
    try {
        await modelSelectorBtn.filter({ hasText: modelMenuName })
            .waitFor({ state: 'visible', timeout: 5000 });
    } catch {
        throw new Error('MODEL_UNAVAILABLE: Doubao mode did not change to the requested mode');
    }
    logger.info('适配器', `豆包模式已确认: ${selectedId}`, meta);
}

export async function sendDoubaoPrompt(page) {
    const send = page.locator(DOUBAO_SELECTORS.send).first();
    await send.waitFor({ state: 'visible', timeout: 10000 });
    // Avoid safeClick's unbounded scroll/stability wait on the animated composer.
    await send.click({ force: true, timeout: 10000 });
}

function streamFailure(data = {}) {
    const upstreamCode = String(data.error_code ?? '');
    const safeCode = /^[A-Za-z0-9_-]{1,32}$/.test(upstreamCode) ? upstreamCode : 'unknown';
    const message = typeof data.error_msg === 'string' ? data.error_msg : '';
    let code = ADAPTER_ERRORS.HTTP_ERROR;
    if (safeCode === '710022004' || /rate.?limit|too many requests|\u9650\u6d41|\u9891\u7e41/i.test(message)) {
        code = ADAPTER_ERRORS.RATE_LIMITED;
    } else if (/captcha|verification|\u9a8c\u8bc1\u7801/i.test(message)) {
        code = ADAPTER_ERRORS.CAPTCHA_REQUIRED;
    } else if (/login|log in|session expired|unauthorized|\u767b\u5f55/i.test(message)) {
        code = ADAPTER_ERRORS.AUTH_REQUIRED;
    } else if (/content.{0,12}(blocked|unsafe|rejected)|moderation/i.test(message)) {
        code = ADAPTER_ERRORS.CONTENT_BLOCKED;
    }
    return {
        error: `${code}: Doubao rejected generation (upstream_code=${safeCode})`,
        code, upstreamCode: safeCode, retryable: false
    };
}

export function createDoubaoReplyWaiter(page, { useThinking = false, waitTimeout = 120000, meta = {} } = {}) {
    let settled = false;
    let timer;
    let finish;
    const cleanup = () => {
        clearTimeout(timer);
        page.off('response', responseHandler);
        page.off('close', closeHandler);
    };
    const closeHandler = () => finish({
        error: 'PAGE_CLOSED: Doubao generation interrupted',
        code: ADAPTER_ERRORS.PAGE_CLOSED, retryable: true
    });
    const responseHandler = async response => {
        if (settled || !response.url().includes('chat/completion')) return;
        const status = response.status();
        if (status !== 200) {
            const code = status === 429 ? ADAPTER_ERRORS.RATE_LIMITED
                : [401, 403].includes(status) ? ADAPTER_ERRORS.AUTH_REQUIRED : ADAPTER_ERRORS.HTTP_ERROR;
            finish({
                error: `${code}: Doubao completion returned HTTP ${status}`,
                code, retryable: status >= 500
            });
            return;
        }
        try {
            const body = await response.text();
            if (settled) return;
            const contentType = response.headers()['content-type'] || '';
            if (contentType.includes('text/event-stream')) {
                finish(parseSSEResponse(body, useThinking, {
                    requireComplete: true,
                    onDiagnostic: summary => logger.info('适配器', 'Doubao stream received', {
                        id: meta.id, adapter: 'doubao_text', ...summary
                    })
                }));
            } else {
                let data;
                try { data = JSON.parse(body); } catch {}
                finish(data?.error_code ? streamFailure(data) : {
                    error: 'UPSTREAM_INVALID_RESPONSE: Doubao did not return an event stream',
                    code: ADAPTER_ERRORS.HTTP_ERROR, retryable: false
                });
            }
        } catch {
            finish({
                error: 'NETWORK_ERROR: Doubao response could not be read',
                code: ADAPTER_ERRORS.NETWORK_ERROR, retryable: true
            });
        }
    };
    const promise = new Promise(resolve => {
        finish = result => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
        };
        page.on('response', responseHandler);
        page.once('close', closeHandler);
        timer = setTimeout(() => finish({
            error: 'TIMEOUT_ERROR: Doubao response deadline exceeded',
            code: ADAPTER_ERRORS.TIMEOUT_ERROR, retryable: true
        }), waitTimeout);
    });
    return {
        promise,
        cancel: () => finish({
            error: 'PAGE_CLOSED: Doubao generation cancelled',
            code: ADAPTER_ERRORS.PAGE_CLOSED, retryable: false
        })
    };
}

/**
 * 执行文本生成任务
 * @param {object} context - 浏览器上下文 { page, config }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 图片路径数组
 * @param {string} [modelId] - 模型 ID
 * @param {object} [meta={}] - 日志元数据
 * @returns {Promise<{text?: string, reasoning?: string, error?: string}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const { page, config } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;
    let replyWaiter = null;
    const cooldownKey = page.context?.() || page;
    const cooldownUntil = rateLimitCooldowns.get(cooldownKey) || 0;
    if (Date.now() < cooldownUntil) {
        return {
            error: 'RATE_LIMITED: Doubao is in a local cooldown after upstream rate limiting',
            code: ADAPTER_ERRORS.RATE_LIMITED, retryable: false
        };
    }
    let stage = 'navigation';
    const setStage = value => {
        stage = value;
        context.reportStage?.(value);
    };

    // 是否使用深度思考模式
    const useThinking = modelId === 'seed-thinking' || modelId === 'seed-pro';

    try {
        setStage('navigation');
        logger.info('适配器', '开启新会话...', meta);
        await page.bringToFront();
        await gotoWithCheck(page, TARGET_URL);

        // 1. 等待输入框加载
        setStage('composer');
        const inputLocator = await waitForDoubaoInput(page);

        // 2. 选择模型
        setStage('model');
        await selectDoubaoModel(page, modelId, meta);

        // 3. 上传图片 (如果有)
        if (imgPaths && imgPaths.length > 0) {
            setStage('upload');
            logger.info('适配器', `开始上传 ${imgPaths.length} 张图片...`, meta);
            try {
                await uploadDoubaoImages(page, imgPaths, meta);
            } catch (uploadErr) {
                logger.error('适配器', `图片上传失败: ${uploadErr.message}`, meta);
                throw new Error('IMAGE_UPLOAD_FAILED: 图片未完整上传，已停止发送题目');
            }

            logger.info('适配器', '图片上传完成', meta);
        }

        // 4. 填写提示词
        setStage('typing');
        await inputLocator.focus({ timeout: 5000 });
        await humanType(page, inputLocator, prompt);

        // 5. 设置 SSE 监听
        logger.debug('适配器', '启动 SSE 监听...', meta);

        replyWaiter = createDoubaoReplyWaiter(page, { useThinking, waitTimeout, meta });

        // 6. 点击发送
        setStage('send');
        logger.info('适配器', '点击发送...', meta);
        await sendDoubaoPrompt(page);

        // 7. 等待响应
        logger.info('适配器', '等待生成结果...', meta);
        setStage('response');
        const result = await replyWaiter.promise;
        if (result.error) {
            if (result.code === ADAPTER_ERRORS.RATE_LIMITED) {
                rateLimitCooldowns.set(cooldownKey, Date.now() + RATE_LIMIT_COOLDOWN_MS);
            }
            logger.warn('适配器', 'Doubao completion rejected', {
                id: meta.id, adapter: 'doubao_text', model: modelId, stage,
                code: result.code, upstreamCode: result.upstreamCode
            });
            return result;
        }
        logger.info('适配器', `生成完成，文本长度: ${result.text.length}`, meta);
        return result.reasoning ? result : { text: result.text };

    } catch (err) {
        if (err.message?.startsWith('AUTH_REQUIRED:')) {
            logger.warn('适配器', '豆包需要人工登录，未发送题目或图片', meta);
            return { error: err.message, code: ADAPTER_ERRORS.AUTH_REQUIRED, retryable: false };
        }
        const pageError = normalizePageError(err, { ...meta, stage });
        if (pageError) return pageError;

        logger.error('适配器', '生成任务失败', { ...meta, stage, error: err.message });
        return { error: `生成任务失败: ${err.message}` };
    } finally {
        replyWaiter?.cancel();
    }
}

function* streamEvents(body) {
    let event = '';
    let data = [];
    for (const line of body.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
        if (!line) {
            if (data.length) yield { event, data: data.join('\n') };
            event = '';
            data = [];
            continue;
        }
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        if (field === 'data') data.push(value);
    }
    if (data.length) yield { event, data: data.join('\n') };
}

/**
 * 解析 SSE 响应体，提取最终文本
 * @param {string} body - SSE 响应体
 * @param {boolean} useThinking - 是否使用深度思考模式
 * @returns {{text: string, reasoning?: string}}
 */
export function parseSSEResponse(body, useThinking, { requireComplete = false, onDiagnostic } = {}) {
    let resultText = '';
    let reasoningText = '';
    let inThinkingBlock = false;
    let thinkingBlockId = null;
    let completed = false;
    const endTypes = [];
    const finish = result => {
        onDiagnostic?.({
            endTypes, messageComplete: completed,
            responseChars: resultText.length, reasoningChars: reasoningText.length,
            accepted: !result.error, code: result.code || null
        });
        return result;
    };
    const appendBlocks = blocks => {
        for (const block of blocks) {
            if (block.block_type === 10040) {
                if (block.content?.thinking_block) {
                    inThinkingBlock = true;
                    thinkingBlockId = block.block_id;
                }
                if (block.is_finish) inThinkingBlock = false;
            }
        }
        for (const block of blocks) {
            const text = block.content?.text_block?.text || '';
            if (!text) continue;
            if (thinkingBlockId != null && block.parent_id === thinkingBlockId) {
                if (useThinking) reasoningText += text;
            } else if (block.block_type === 10000) {
                resultText += text;
            }
        }
    };

    for (const { event: eventType, data: dataLine } of streamEvents(body)) {
        let data;
        try { data = JSON.parse(dataLine); } catch { continue; }
        if (!data || typeof data !== 'object') continue;
        if (eventType === 'STREAM_ERROR') return finish(streamFailure(data));
        if (eventType === 'SSE_REPLY_END') {
            const endType = data.end_type;
            endTypes.push(Number.isSafeInteger(endType) ? endType : 'unknown');
            // A normal stream closes the message (1), answer (2), then session (3).
            // Only a completed message permits the latter lifecycle events.
            if (endType !== 1 && (!completed || ![2, 3].includes(endType))) return finish({
                error: 'UPSTREAM_STREAM_ERROR: Doubao stream has no valid message completion',
                code: ADAPTER_ERRORS.HTTP_ERROR, retryable: false
            });
            if (endType === 1 && !completed) {
                const brief = data.msg_finish_attr?.brief;
                if (!resultText && typeof brief === 'string') resultText = brief;
                completed = true;
            }
            continue;
        }

        // Suggestions and other post-answer updates are not part of the message.
        if (completed) continue;
        if (eventType === 'STREAM_MSG_NOTIFY') {
            appendBlocks(data.content?.content_block || []);
        }
        if (eventType === 'STREAM_CHUNK' && data.patch_op) {
            for (const op of data.patch_op) {
                if (op.patch_object === 1 && op.patch_value?.content_block) {
                    appendBlocks(op.patch_value.content_block);
                }
            }
        }
        if (eventType === 'CHUNK_DELTA') {
            const text = data.text || '';
            if (inThinkingBlock) {
                if (useThinking) reasoningText += text;
            } else {
                resultText += text;
            }
        }
    }
    if (requireComplete && (!completed || !resultText.trim())) return finish({
        error: 'UPSTREAM_INVALID_RESPONSE: Doubao stream ended without a complete answer',
        code: ADAPTER_ERRORS.HTTP_ERROR, retryable: false
    });
    return finish({ text: resultText, reasoning: reasoningText });
}

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'doubao_text',
    displayName: '豆包 (文本生成)',
    description: '使用字节跳动豆包生成文本，支持深度思考模式和图片上传。需要已登录的豆包账户。',

    getTargetUrl(config, workerConfig) {
        return TARGET_URL;
    },

    models: [
        { id: 'seed', imagePolicy: 'optional', type: 'text' },
        { id: 'seed-thinking', imagePolicy: 'optional', type: 'text' },
        { id: 'seed-pro', imagePolicy: 'optional', type: 'text' }
    ],

    navigationHandlers: [],

    generate
};
