// Клиент Instagram Graph API (Instagram API через вход Facebook для компаний).
// Ключ доступа только в заголовке Authorization: не в URL и не в логах.
export const IG_API_VERSION = 'v23.0';
const GRAPH = 'https://graph.facebook.com/';
const TIMEOUT_MS = 30000;
// Прямая загрузка видео идёт на адрес, который вернул Graph API при создании контейнера.
const UPLOAD_HOST = /^rupload\.facebook\.com$/;

export class InstagramError extends Error {
    constructor({code, subcode, message, userMessage, transient}, path) {
        super(`Instagram ${path}: ${userMessage || message || 'ошибка'} (код ${code}${subcode ? '/' + subcode : ''})`);
        this.igCode = code;
        this.igSubcode = subcode;
        this.transient = !!transient;
        // 190 — ключ недействителен или отозван; 10/200/3 — нет прав; 4/17/32/613 — лимит запросов;
        // 9 и 9004/9007 — медиа ещё не готово или недоступно по ссылке.
        this.httpStatus = code === 190 || code === 10 || code === 200 || code === 3 ? 403
            : [4, 17, 32, 613].includes(code) ? 429
                : code === 9 || subcode === 2207027 ? 409 : 400;
    }
}

// Параметры Graph API передаются строками: массивы и объекты — JSON.
export function encodeParams(params = {}) {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        body.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    return body;
}

export function createInstagramClient({fetchImpl = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms))} = {}) {
    async function request(method, path, params = {}, {token, retries = 2} = {}) {
        if (!/^[\w/]+$/.test(path)) throw new Error('Некорректный путь Graph API.');
        if (typeof token !== 'string' || !token) throw new Error('Нет ключа доступа Instagram.');
        for (let attempt = 0; ; attempt++) {
            const query = method === 'GET' || method === 'DELETE' ? '?' + encodeParams(params) : '';
            const response = await fetchImpl(`${GRAPH}${IG_API_VERSION}/${path}${query}`, {
                method,
                headers: {Authorization: `Bearer ${token}`, ...(query ? {} : {'Content-Type': 'application/x-www-form-urlencoded'})},
                ...(query ? {} : {body: encodeParams(params)}),
                signal: AbortSignal.timeout(TIMEOUT_MS)
            });
            const data = await response.json().catch(() => null);
            if (data?.error) {
                const e = data.error;
                const error = new InstagramError({
                    code: e.code, subcode: e.error_subcode, message: String(e.message || '').slice(0, 300),
                    userMessage: e.error_user_msg ? String(e.error_user_msg).slice(0, 300) : '', transient: e.is_transient
                }, path);
                if ((error.transient || error.httpStatus === 429) && attempt < retries) {
                    await sleep(2000 * (attempt + 1));
                    continue;
                }
                throw error;
            }
            if (!response.ok || !data) throw new Error(`Instagram ${path}: HTTP ${response.status}`);
            return data;
        }
    }

    // Байты видео на rupload.facebook.com. body — Buffer или Blob (fs.openAsBlob не держит файл в памяти).
    async function uploadVideo(uri, body, size, {token}) {
        const url = new URL(uri);
        if (url.protocol !== 'https:' || !UPLOAD_HOST.test(url.hostname)) throw new Error('Instagram вернул неожиданный адрес загрузки.');
        const response = await fetchImpl(url, {
            method: 'POST', body,
            headers: {Authorization: `OAuth ${token}`, offset: '0', file_size: String(size)},
            signal: AbortSignal.timeout(30 * 60000)
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || !data?.success) {
            const reason = data?.debug_info?.message || data?.message || `HTTP ${response.status}`;
            throw Object.assign(new Error('Instagram: видео не загрузилось: ' + String(reason).slice(0, 200)), {httpStatus: 502});
        }
        return data;
    }

    return {
        get: (path, params, options) => request('GET', path, params, options),
        post: (path, params, options) => request('POST', path, params, options),
        delete: (path, params, options) => request('DELETE', path, params, options),
        uploadVideo
    };
}
