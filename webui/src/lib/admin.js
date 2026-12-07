export class AdminRequestError extends Error {
    constructor(status, message) {
        super(message);
        this.name = 'AdminRequestError';
        this.status = status;
    }
}

export async function readAdminJSON(url, options = {}) {
    const response = await fetch(url, {
        ...options,
        signal: options.signal ?? AbortSignal.timeout(10000),
    });
    if (!response.ok) {
        throw new AdminRequestError(response.status,
            response.status === 401 || response.status === 403
                ? '管理会话已失效，请重新登录'
                : `服务请求失败 (${response.status})`);
    }
    return response.json();
}

export function adminErrorMessage(error) {
    return error instanceof AdminRequestError ? error.message
        : '暂时无法连接服务，保留上次数据';
}
