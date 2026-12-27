// Клиент YouTube Data API v3 и Google OAuth 2.0 (тип клиента «Desktop app», вход через loopback 127.0.0.1).
// Ключи только в заголовках и теле запроса: не в URL и не в логах.
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/youtube/v3/';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
const UPLOAD_HOST = /^(?:www|youtube)\.googleapis\.com$/;
const TIMEOUT_MS = 30000;
export const YT_SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];

const QUOTA = new Set(['quotaExceeded', 'uploadLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded']);

export class YoutubeError extends Error {
    constructor(status, reason, message, where) {
        super(`YouTube ${where}: ${message || 'ошибка'}${reason ? ` (${reason})` : ''}`);
        this.ytStatus = status;
        this.reason = reason || '';
        this.unauthorized = status === 401;
        this.transient = status >= 500 || status === 429;
        this.httpStatus = status === 401 || status === 403 && !QUOTA.has(reason) ? 403 : QUOTA.has(reason) || status === 429 ? 429
            : status === 404 ? 404 : status >= 500 ? 502 : 400;
    }
}

async function failure(response, where) {
    const data = await response.json().catch(() => null);
    const e = data?.error;
    if (typeof e === 'string') {
        // Ошибки OAuth: invalid_grant — доступ отозван или истёк, нужно переподключить.
        const message = e === 'invalid_grant' ? 'доступ отозван или истёк, переподключите YouTube во вкладке «YouTube»'
            : e === 'invalid_client' ? 'неверный Client ID или Client secret' : String(data.error_description || e).slice(0, 300);
        return new YoutubeError(e === 'invalid_grant' ? 401 : response.status, e, message, where);
    }
    return new YoutubeError(response.status, e?.errors?.[0]?.reason, String(e?.message || `HTTP ${response.status}`).slice(0, 300), where);
}

export function createYoutubeClient({fetchImpl = globalThis.fetch} = {}) {
    async function token(params) {
        const response = await fetchImpl(TOKEN_URL, {
            method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: new URLSearchParams(params), signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (!response.ok) throw await failure(response, 'OAuth');
        return response.json();
    }

    async function get(path, params = {}, {token: access}) {
        if (!/^[a-z]+$/.test(path)) throw new Error('Некорректный путь YouTube API.');
        const response = await fetchImpl(`${API}${path}?${new URLSearchParams(params)}`, {
            headers: {Authorization: `Bearer ${access}`}, signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (!response.ok) throw await failure(response, path);
        return response.json();
    }

    // Начало возобновляемой загрузки: метаданные видео, в ответ — адрес сессии загрузки (живёт около недели).
    async function startUpload({token: access, metadata, size, contentType = 'video/mp4', notifySubscribers = true}) {
        const query = new URLSearchParams({uploadType: 'resumable', part: 'snippet,status', notifySubscribers: String(notifySubscribers)});
        const response = await fetchImpl(`${UPLOAD_URL}?${query}`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${access}`, 'Content-Type': 'application/json; charset=UTF-8',
                'X-Upload-Content-Length': String(size), 'X-Upload-Content-Type': contentType
            },
            body: JSON.stringify(metadata), signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (!response.ok) throw await failure(response, 'upload');
        const location = response.headers.get('location');
        const url = location && new URL(location);
        if (!url || url.protocol !== 'https:' || !UPLOAD_HOST.test(url.hostname)) throw new Error('YouTube вернул неожиданный адрес загрузки.');
        return url.href;
    }

    // Сколько байт сессия уже приняла. done — видео загружено целиком, expired — сессия истекла, начинать заново.
    async function uploadOffset(uploadUrl, size, {token: access}) {
        const response = await fetchImpl(uploadUrl, {
            method: 'PUT', headers: {Authorization: `Bearer ${access}`, 'Content-Range': `bytes */${size}`},
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (response.status === 200 || response.status === 201) return {done: true, video: await response.json()};
        if (response.status === 308) {
            const range = /bytes=0-(\d+)/.exec(response.headers.get('range') || '');
            return {offset: range ? Number(range[1]) + 1 : 0};
        }
        if (response.status === 404 || response.status === 410) return {expired: true};
        throw await failure(response, 'upload');
    }

    // Байты видео с offset до конца. body — Blob (fs.openAsBlob не держит файл в памяти).
    async function uploadBytes(uploadUrl, blob, offset, {token: access}) {
        const size = blob.size;
        const response = await fetchImpl(uploadUrl, {
            method: 'PUT',
            headers: {Authorization: `Bearer ${access}`, 'Content-Type': 'video/mp4', ...(offset ? {'Content-Range': `bytes ${offset}-${size - 1}/${size}`} : {})},
            body: offset ? blob.slice(offset) : blob, signal: AbortSignal.timeout(60 * 60000)
        });
        if (response.status === 200 || response.status === 201) return response.json();
        if (response.status === 308) throw Object.assign(new Error('YouTube принял видео не целиком.'), {transient: true});
        throw await failure(response, 'upload');
    }

    return {
        authUrl: ({clientId, redirectUri, state, challenge}) => `${AUTH_URL}?${new URLSearchParams({
            client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: YT_SCOPES.join(' '),
            access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
            code_challenge: challenge, code_challenge_method: 'S256'
        })}`,
        exchangeCode: ({clientId, clientSecret, code, redirectUri, verifier}) => token({
            client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, code_verifier: verifier, grant_type: 'authorization_code'
        }),
        refresh: ({clientId, clientSecret, refreshToken}) => token({
            client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token'
        }),
        get, startUpload, uploadOffset, uploadBytes
    };
}
