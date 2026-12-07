/**
 * OpenAI-compatible text/image requests. Never send a partially decoded image set.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { IMAGE_POLICY } from '../../../backend/registry.js';
import { ERROR_CODES, getErrorMessage } from '../../errors.js';

export const MAX_REQUEST_BYTES = 9 * 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;

function parseError(code, message) {
    return { success: false, error: { code, error: message || getErrorMessage(code) } };
}

export function cleanupImagePaths(paths) {
    for (const filename of paths) {
        try { fs.unlinkSync(filename); } catch { /* Already removed by the queue. */ }
    }
}

function invalidImage() {
    const error = new Error('Invalid, missing, oversized, or unreadable image input');
    error.code = ERROR_CODES.INVALID_IMAGE;
    return error;
}

async function saveImage(url, tempDir) {
    if (typeof url !== 'string' || url.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 80) {
        throw invalidImage();
    }
    const match = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
    if (!match || match[1].length % 4 !== 0) throw invalidImage();
    const buffer = Buffer.from(match[1], 'base64');
    if (!buffer.length || buffer.length > MAX_IMAGE_BYTES || buffer.toString('base64') !== match[1]) {
        throw invalidImage();
    }
    let processed;
    let extension;
    try {
        const image = sharp(buffer, { limitInputPixels: 16000000 });
        const metadata = await image.metadata();
        if (!['png', 'jpeg', 'webp', 'gif'].includes(metadata.format)
            || (metadata.pages || 1) !== 1) throw invalidImage();
        if (metadata.format === 'jpeg' || (metadata.format === 'webp' && !metadata.hasAlpha)) {
            // Metadata alone can succeed for truncated files; decode without recompressing.
            await image.clone().stats();
            processed = buffer;
            extension = metadata.format === 'jpeg' ? 'jpg' : 'webp';
        } else {
            processed = await image.rotate().flatten({ background: '#ffffff' }).png().toBuffer();
            extension = 'png';
        }
        if (processed.length > MAX_IMAGE_BYTES) throw invalidImage();
    } catch {
        throw invalidImage();
    }
    const filename = path.join(tempDir, `img_${crypto.randomUUID()}.${extension}`);
    fs.writeFileSync(filename, processed, { flag: 'wx', mode: 0o600 });
    return { filename, bytes: Math.max(buffer.length, processed.length) };
}

export async function parseRequest(data, options) {
    const {
        tempDir, imageLimit, backendName, getSupportedModels, getImagePolicy,
        getModelType, requestId, logger
    } = options;
    const messages = data?.messages;
    if (!Array.isArray(messages) || !messages.length || messages.length > 100
        || messages.some(message => !message || typeof message !== 'object')) {
        return parseError(ERROR_CODES.NO_MESSAGES);
    }
    const lastUser = messages.findLastIndex(message => message.role === 'user');
    if (lastUser < 0) return parseError(ERROR_CODES.NO_USER_MESSAGES);
    const modelId = data.model || null;
    const supported = modelId ? getSupportedModels().data.find(model => model.id === modelId) : null;
    if (modelId && !supported) {
        return parseError(ERROR_CODES.INVALID_MODEL, `模型无效/后端 ${backendName} 不支持: ${modelId}`);
    }
    const textMode = modelId && getModelType?.(modelId) === 'text';
    const relevant = textMode ? messages.slice(0, lastUser + 1) : [messages[lastUser]];
    const imageCount = relevant.reduce((count, message) => count + (
        Array.isArray(message.content) ? message.content.filter(item => item?.type === 'image_url').length : 0
    ), 0);
    const limit = Number.isInteger(imageLimit) && imageLimit > 0 ? Math.min(imageLimit, 10) : 10;
    if (imageCount > limit) {
        return parseError(ERROR_CODES.TOO_MANY_IMAGES, `图片数量超过限制（最大 ${limit} 张），未发送不完整题目`);
    }
    const policy = modelId ? getImagePolicy(modelId) : IMAGE_POLICY.OPTIONAL;
    if (imageCount && policy === IMAGE_POLICY.FORBIDDEN) return parseError(ERROR_CODES.IMAGE_FORBIDDEN);
    if (!imageCount && policy === IMAGE_POLICY.REQUIRED) return parseError(ERROR_CODES.IMAGE_REQUIRED);

    const imagePaths = [];
    let totalBytes = 0;
    async function content(value) {
        if (typeof value === 'string') return value;
        if (!Array.isArray(value)) throw invalidImage();
        let result = '';
        for (const item of value) {
            if (item?.type === 'text' && typeof item.text === 'string') {
                result += item.text;
            } else if (item?.type === 'image_url') {
                const saved = await saveImage(item.image_url?.url, tempDir);
                imagePaths.push(saved.filename);
                totalBytes += saved.bytes;
                if (totalBytes > MAX_TOTAL_BYTES) throw invalidImage();
                result += `[图片${imagePaths.length}]`;
            } else {
                throw invalidImage();
            }
        }
        return result;
    }
    try {
        let prompt;
        if (textMode) {
            let system = '';
            let history = '';
            let current = '';
            for (let index = 0; index < relevant.length; index++) {
                const message = relevant[index];
                const text = await content(message.content);
                if (message.role === 'system' || message.role === 'developer') {
                    system += text + '\n';
                } else if (index === lastUser) {
                    current = text;
                } else {
                    history += `${message.role === 'user' ? 'User' : 'AI'}: ${text}\n`;
                }
            }
            prompt = (system ? `=== 系统指令 ===\n${system}\n` : '')
                + (history ? `=== 历史对话 ===\n${history}\n` : '')
                + (system || history ? `=== 当前输入 ===\nUser: ${current}` : current);
        } else {
            prompt = (await content(messages[lastUser].content)).trim();
        }
        if (imagePaths.length !== imageCount) throw invalidImage();
        logger.info('服务器', '请求内容完整性检查通过', {
            id: requestId, model: modelId, images: imagePaths.length
        });
        return {
            success: true,
            data: {
                prompt, imagePaths, modelId, modelName: modelId,
                isStreaming: data.stream === true,
                strictImages: !!(textMode && imagePaths.length)
            }
        };
    } catch {
        cleanupImagePaths(imagePaths);
        return parseError(ERROR_CODES.INVALID_IMAGE);
    }
}
