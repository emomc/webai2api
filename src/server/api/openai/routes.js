/**
 * @fileoverview OpenAI 兼容 API 路由
 * @description 处理 /v1 路径下的所有 API 请求
 */

import crypto from 'crypto';
import { logger } from '../../../utils/logger.js';
import { ERROR_CODES } from '../../errors.js';
import { sendJson, sendApiError } from '../../respond.js';
import { parseRequest, cleanupImagePaths, MAX_REQUEST_BYTES } from './parse.js';

function readBody(req) {
    return new Promise((resolve, reject) => {
        let bytes = 0;
        const chunks = [];
        const cleanup = () => {
            req.off('data', data);
            req.off('end', end);
            req.off('error', error);
            req.off('aborted', aborted);
        };
        const error = () => {
            cleanup();
            reject(new Error('REQUEST_ABORTED'));
        };
        const aborted = error;
        const end = () => {
            cleanup();
            resolve(Buffer.concat(chunks));
        };
        const data = chunk => {
            bytes += chunk.length;
            if (bytes > MAX_REQUEST_BYTES) {
                cleanup();
                req.resume();
                reject(Object.assign(new Error('REQUEST_TOO_LARGE'), { code: ERROR_CODES.REQUEST_TOO_LARGE }));
                return;
            }
            chunks.push(chunk);
        };
        req.on('data', data);
        req.once('end', end);
        req.once('error', error);
        req.once('aborted', aborted);
    });
}

/**
 * 创建 OpenAI API 路由处理器
 * @param {object} context - 路由上下文
 * @returns {Function} 路由处理函数
 */
export function createOpenAIRouter(context) {
    const {
        backendName,
        getModels,
        getImagePolicy,
        getModelType,
        tempDir,
        imageLimit,
        queueManager
    } = context;

    /**
     * 处理 GET /v1/models
     */
    function handleModels(res) {
        const models = getModels();
        sendJson(res, 200, models);
    }

    /**
     * 处理 GET /v1/cookies
     */
    async function handleCookies(res, requestId, workerName, domain) {
        const poolContext = queueManager.getPoolContext();

        if (!poolContext?.poolManager) {
            sendApiError(res, { code: ERROR_CODES.BROWSER_NOT_INITIALIZED });
            return;
        }

        try {
            const result = await queueManager.getWorkerCookies(workerName, domain);
            sendJson(res, 200, {
                worker: result.worker,
                cookies: result.cookies
            });
        } catch (err) {
            logger.error('服务器', '获取 Cookies 失败', { id: requestId, error: err.message });

            if (err.message.includes('Worker 不存在') || err.message.includes('Worker not found')) {
                sendApiError(res, {
                    code: ERROR_CODES.INVALID_MODEL,
                    message: err.message
                });
            } else {
                sendApiError(res, {
                    code: ERROR_CODES.INTERNAL_ERROR,
                    message: err.message
                });
            }
        }
    }

    /**
     * 处理 POST /v1/chat/completions
     */
    async function handleChatCompletions(req, res, requestId) {
        let parsedImages = [];
        try {
            const body = await readBody(req);
            let data;
            try {
                data = JSON.parse(body.toString('utf8'));
            } catch {
                sendApiError(res, { code: ERROR_CODES.INVALID_JSON });
                return;
            }
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                sendApiError(res, { code: ERROR_CODES.INVALID_JSON });
                return;
            }
            const isStreaming = data.stream === true;

            // 限流检查
            if (!isStreaming && !queueManager.canAcceptNonStreaming()) {
                const status = queueManager.getStatus();
                logger.warn('服务器', '非流式请求被拒绝 (队列已满)', { id: requestId, queueSize: status.total });
                sendApiError(res, {
                    code: ERROR_CODES.SERVER_BUSY,
                    message: `服务器繁忙（队列: ${status.total}/${queueManager.maxQueueSize}）。请使用流式模式 (stream: true) 或稍后重试。`
                });
                return;
            }

            // 设置 SSE 响应头
            if (isStreaming) {
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive'
                });
            }

            // 解析请求
            const parseResult = await parseRequest(data, {
                tempDir,
                imageLimit,
                backendName,
                getSupportedModels: getModels,
                getImagePolicy,
                getModelType,
                requestId,
                logger
            });

            if (!parseResult.success) {
                sendApiError(res, {
                    code: parseResult.error.code,
                    message: parseResult.error.error,
                    isStreaming
                });
                return;
            }

            const { prompt, imagePaths, modelId, modelName, strictImages } = parseResult.data;
            parsedImages = imagePaths;
            const reasoning = data.reasoning === true;

            logger.info('服务器', '[队列] 请求入队', { id: requestId, images: imagePaths.length, model: modelId });

            // 加入队列
            queueManager.addTask({
                req,
                res,
                prompt,
                imagePaths,
                modelId,
                modelName,
                id: requestId,
                isStreaming,
                reasoning,
                strictImages
            });
            parsedImages = [];

        } catch (err) {
            cleanupImagePaths(parsedImages);
            logger.error('服务器', '请求处理失败', { id: requestId, code: err.code || 'INTERNAL_ERROR' });
            sendApiError(res, {
                code: err.code === ERROR_CODES.REQUEST_TOO_LARGE ? err.code : ERROR_CODES.INTERNAL_ERROR,
                isStreaming: res.headersSent
            });
        }
    }

    /**
     * OpenAI API 路由处理函数
     * @param {import('http').IncomingMessage} req
     * @param {import('http').ServerResponse} res
     * @param {string} pathname - 去除 /v1 前缀后的路径
     * @param {URL} parsedUrl - 解析后的 URL 对象
     */
    return async function handleOpenAIRequest(req, res, pathname, parsedUrl) {
        const requestId = crypto.randomUUID().slice(0, 8);

        if (req.method === 'GET' && pathname === '/models') {
            handleModels(res);
        } else if (req.method === 'GET' && pathname === '/cookies') {
            const workerName = parsedUrl.searchParams.get('name');
            const domain = parsedUrl.searchParams.get('domain');
            await handleCookies(res, requestId, workerName, domain);
        } else if (req.method === 'POST' && pathname.startsWith('/chat/completions')) {
            await handleChatCompletions(req, res, requestId);
        } else {
            res.writeHead(404);
            res.end();
        }
    };
}
