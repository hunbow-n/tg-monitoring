// Клиент VK API: один POST на метод, ключ доступа только в теле запроса (не в URL и не в логах).
export const VK_API_VERSION = '5.199';
const API_BASE = 'https://api.vk.ru/method/';
// Лимиты VK: ключ сообщества — 20 запросов в секунду, ключ пользователя — 3.
const INTERVAL_MS = {community: 55, user: 350};
const TIMEOUT_MS = 30000;

export class VkError extends Error {
    constructor(code, message, method) {
        super(`VK ${method}: ${message} (код ${code})`);
        this.vkCode = code;
        this.vkMethod = method;
        // 5 — ключ недействителен, 15/27/28 — у ключа нет прав на метод, 100 — неверные параметры.
        this.httpStatus = code === 5 || code === 15 || code === 27 || code === 28 ? 403 : code === 6 || code === 9 || code === 29 ? 429 : 400;
    }
}

// Параметры VK передаются строками: массивы — через запятую, объекты — JSON.
export function encodeParams(params = {}) {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        body.set(key, Array.isArray(value) ? value.join(',') : typeof value === 'object' ? JSON.stringify(value) : typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
    }
    return body;
}

export function createVkClient({fetchImpl = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now} = {}) {
    const lastCall = new Map();

    // Запросы одного ключа идут друг за другом с паузой: так не упираемся в «Too many requests».
    async function throttle(token, kind) {
        const previous = lastCall.get(token) || Promise.resolve(0);
        const turn = previous.then(async at => {
            const wait = at + (INTERVAL_MS[kind] || INTERVAL_MS.user) - now();
            if (wait > 0) await sleep(wait);
            return now();
        });
        lastCall.set(token, turn.catch(() => 0));
        await turn;
    }

    async function call(method, params, {token, kind = 'community', retries = 2} = {}) {
        if (!/^[a-z]+\.[a-zA-Z]+$/.test(method)) throw new Error('Некорректное имя метода VK.');
        if (typeof token !== 'string' || !token) throw new Error('Нет ключа доступа VK.');
        for (let attempt = 0; ; attempt++) {
            await throttle(token, kind);
            const body = encodeParams({...params, access_token: token, v: VK_API_VERSION});
            const response = await fetchImpl(API_BASE + method, {
                method: 'POST', body, signal: AbortSignal.timeout(TIMEOUT_MS),
                headers: {'Content-Type': 'application/x-www-form-urlencoded'}
            });
            if (!response.ok) throw new Error(`VK ${method}: HTTP ${response.status}`);
            const data = await response.json();
            if (data.error) {
                const error = new VkError(data.error.error_code, String(data.error.error_msg || 'ошибка').slice(0, 300), method);
                if (data.error.error_code === 6 && attempt < retries) {
                    await sleep(1000 * (attempt + 1));
                    continue;
                }
                throw error;
            }
            return data.response;
        }
    }

    // Загрузка файла на upload_url, который выдал VK. Адрес принимаем только с доменов VK.
    async function upload(uploadUrl, field, bytes, filename, type) {
        const url = new URL(uploadUrl);
        if (url.protocol !== 'https:' || !/(^|\.)(vk\.com|vk\.ru|userapi\.com|vkuser\.net|vk-cdn\.net|vkuseraudio\.net|vkuservideo\.net)$/.test(url.hostname)) throw new Error('VK вернул неожиданный адрес загрузки.');
        const form = new FormData();
        form.append(field, new Blob([bytes], {type}), filename);
        const response = await fetchImpl(url, {method: 'POST', body: form, signal: AbortSignal.timeout(120000)});
        if (!response.ok) throw new Error(`VK upload: HTTP ${response.status}`);
        const data = JSON.parse(await response.text());
        if (data.error) throw new Error('VK upload: ' + String(data.error_descr || data.error).slice(0, 200));
        return data;
    }

    return {call, upload};
}
