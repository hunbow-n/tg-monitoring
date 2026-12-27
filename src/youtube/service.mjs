import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {createWriteStream, openAsBlob} from 'node:fs';
import {mkdir, open, rm} from 'node:fs/promises';
import path from 'node:path';
import {Readable} from 'node:stream';
import {isVideo, parseTime} from '../instagram/service.mjs';
import {probeMp4, shortsProblem} from './mp4.mjs';

// YouTube через Data API v3: загрузка видео и Shorts от имени канала владельца.
// Отдельного API для Shorts нет: YouTube сам делает Shorts из вертикального или квадратного видео до 3 минут.
export const YT_LIMITS = {
    title: 100, description: 5000, tags: 500, video: 4 * 1024 ** 3, uploadTtl: 48 * 3600000,
    publications: 500, shortsSeconds: 180, connectTtl: 10 * 60000
};
const PRIVACY = ['public', 'unlisted', 'private'];
const ACTIVE = ['queued', 'processing'];
const CLIENT_ID = /^[\w.-]{10,200}\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET = /^[\w-]{10,200}$/;
const httpError = (httpStatus, message) => Object.assign(new Error(message), {httpStatus});

const key = value => {
    if (value === undefined) return null;
    if (typeof value !== 'string' || !/^[\w:.-]{1,120}$/.test(value)) throw httpError(400, 'idempotencyKey: до 120 символов, буквы, цифры, _ : . -');
    return value;
};
const flag = (value, field, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') throw httpError(400, `${field}: true или false.`);
    return value;
};
// Видео по ссылке скачивает сам Monitor, поэтому адреса этого компьютера и локальной сети не принимаем.
export function publicVideoUrl(value) {
    let url;
    try {
        url = typeof value === 'string' && value.length <= 2000 ? new URL(value) : null;
    } catch {
        url = null;
    }
    const host = url?.hostname.replace(/^\[|\]$/g, '').toLowerCase() || '';
    const local = !host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
        || /^(?:0|10|127)\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)
        || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) || /^\d+$/.test(host)
        || host.includes(':') && (/^(?:::1?|f[cd]|fe[89ab])/.test(host) || host.startsWith('::ffff:'));
    if (!url || url.protocol !== 'https:' || url.username || url.password || local)
        throw httpError(400, 'videoUrl: публичная ссылка https://… на MP4 (не адрес этого компьютера или локальной сети).');
    return url.href;
}

// YouTube не принимает < и > в названии и описании.
const clean = value => value.replace(/[<>]/g, '');

export function checkMeta(input = {}) {
    const description = input.description === undefined || input.description === null ? '' : input.description;
    if (typeof description !== 'string' || Buffer.byteLength(clean(description)) > YT_LIMITS.description)
        throw httpError(400, `description: до ${YT_LIMITS.description} байт.`);
    let title = input.title;
    if (title === undefined || title === null || title === '') {
        // Без названия берём первую строку описания (подписи рилса): так кросспост работает без лишних полей.
        title = clean(description).split('\n').map(s => s.trim()).find(Boolean) || '';
        if (title.length > YT_LIMITS.title) title = title.slice(0, YT_LIMITS.title - 1).trimEnd() + '…';
    }
    if (typeof title !== 'string' || !clean(title).trim() || clean(title).length > YT_LIMITS.title)
        throw httpError(400, `title: от 1 до ${YT_LIMITS.title} символов (или передайте description — возьмём первую строку).`);
    const tags = input.tags === undefined ? [] : input.tags;
    if (!Array.isArray(tags) || tags.some(t => typeof t !== 'string' || !t.trim() || /[<>,]/.test(t))
        || tags.reduce((n, t) => n + t.length + (t.includes(' ') ? 2 : 0), 0) + Math.max(0, tags.length - 1) > YT_LIMITS.tags)
        throw httpError(400, `tags: массив строк без < > и запятых, всего до ${YT_LIMITS.tags} символов.`);
    const privacyStatus = input.privacyStatus === undefined ? 'public' : input.privacyStatus;
    if (!PRIVACY.includes(privacyStatus)) throw httpError(400, `privacyStatus: ${PRIVACY.join(', ')}.`);
    const categoryId = input.categoryId === undefined ? '22' : String(input.categoryId);
    if (!/^\d{1,3}$/.test(categoryId)) throw httpError(400, 'categoryId: числовой ID категории YouTube (22 — «Люди и блоги»).');
    return {
        title: clean(title).trim(), description: clean(description), tags, privacyStatus, categoryId,
        madeForKids: flag(input.madeForKids, 'madeForKids', false),
        containsSyntheticMedia: flag(input.containsSyntheticMedia, 'containsSyntheticMedia', undefined),
        notifySubscribers: flag(input.notifySubscribers, 'notifySubscribers', true),
        shorts: flag(input.shorts, 'shorts', true)
    };
}

// Тело videos.insert. При publishAt видео загружается сразу приватным, а публичным его в срок сделает сам YouTube.
export function videoResource(meta, publishAt) {
    return {
        snippet: {title: meta.title, description: meta.description, categoryId: meta.categoryId, ...(meta.tags.length ? {tags: meta.tags} : {})},
        status: {
            privacyStatus: publishAt ? 'private' : meta.privacyStatus,
            ...(publishAt ? {publishAt: new Date(publishAt).toISOString()} : {}),
            selfDeclaredMadeForKids: meta.madeForKids,
            ...(meta.containsSyntheticMedia === undefined ? {} : {containsSyntheticMedia: meta.containsSyntheticMedia})
        }
    };
}

const loopbackPage = (ok, text) => `<!DOCTYPE html><meta charset="utf-8"><title>Monitor · YouTube</title>
<body style="font:16px -apple-system,sans-serif;max-width:560px;margin:15vh auto;padding:0 20px;color:#1d1d1f">
<h2>${ok ? 'YouTube подключён' : 'YouTube не подключён'}</h2><p>${text}</p></body>`;

export function createYoutube({
                                  state, persist, yt, uploadsDir, envClient = () => null, log = () => {},
                                  now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)),
                                  fetchImpl = globalThis.fetch, probe = probeMp4, listen, onConnected = () => {}
                              }) {
    state.publications ||= [];
    state.uploads ||= [];
    let access = null, pending = null, connectError = '';
    const client = () => envClient() || (state.clientId && state.clientSecret ? {clientId: state.clientId, clientSecret: state.clientSecret} : null);
    const channel = () => state.channel && state.refreshToken && client() ? state.channel : null;
    const required = () => {
        const c = channel();
        if (!c) throw httpError(409, 'YouTube не подключён: нажмите «Подключить» во вкладке «YouTube».');
        return c;
    };
    const trim = (list, max) => list.splice(0, Math.max(0, list.length - max));
    const publicPublication = ({uploadUrl, file, ...p}) => p;

    async function accessToken(force = false) {
        if (!force && access && access.expiresAt > now() + 60000) return access.token;
        const {clientId, clientSecret} = client() || {};
        if (!state.refreshToken || !clientId) throw httpError(409, 'YouTube не подключён.');
        const r = await yt.refresh({clientId, clientSecret, refreshToken: state.refreshToken});
        access = {token: r.access_token, expiresAt: now() + (Number(r.expires_in) || 3600) * 1000};
        if (r.refresh_token && r.refresh_token !== state.refreshToken) {
            state.refreshToken = r.refresh_token;
            persist();
        }
        return access.token;
    }

    // Запрос с ключом доступа; на 401 один раз обновляем ключ и повторяем.
    async function authed(fn) {
        try {
            return await fn(await accessToken());
        } catch (e) {
            if (!e.unauthorized) throw e;
            return fn(await accessToken(true));
        }
    }

    async function loadChannel(token) {
        const r = await yt.get('channels', {part: 'snippet', mine: 'true'}, {token});
        const c = r.items?.[0];
        if (!c) throw httpError(409, 'У этого Google-аккаунта нет канала YouTube: создайте канал на youtube.com и подключите снова.');
        return {id: c.id, title: c.snippet?.title || '', customUrl: c.snippet?.customUrl || null, picture: c.snippet?.thumbnails?.default?.url || null};
    }

    // ---- Подключение: Google возвращает браузер на временный адрес http://127.0.0.1:<порт> ----
    function stopPending() {
        if (!pending) return;
        clearTimeout(pending.timer);
        pending.server.close();
        pending = null;
    }

    async function onCallback(url) {
        const p = pending;
        if (!p || url.searchParams.get('state') !== p.state) return {code: 400, ok: false, text: 'Ссылка входа устарела. Нажмите «Подключить» в Monitor ещё раз.'};
        stopPending();
        const error = url.searchParams.get('error');
        if (error) {
            connectError = error === 'access_denied' ? 'Доступ не выдан: вход отменён в окне Google.' : `Google вернул ошибку: ${error.slice(0, 100)}.`;
            return {code: 400, ok: false, text: connectError};
        }
        try {
            const tokens = await yt.exchangeCode({...p.client, code: url.searchParams.get('code') || '', redirectUri: p.redirectUri, verifier: p.verifier});
            if (!tokens.refresh_token) throw httpError(400, 'Google не выдал ключ для фоновой работы. Отзовите доступ в myaccount.google.com/permissions и подключите снова.');
            const granted = String(tokens.scope || '').split(' ');
            if (!granted.includes('https://www.googleapis.com/auth/youtube.upload')) throw httpError(400, 'Не выдано право на загрузку видео: при входе отметьте все галочки.');
            access = {token: tokens.access_token, expiresAt: now() + (Number(tokens.expires_in) || 3600) * 1000};
            const info = await loadChannel(tokens.access_token);
            Object.assign(state, {refreshToken: tokens.refresh_token, channel: {...info, scopes: granted.filter(Boolean), connectedAt: now()}});
            connectError = '';
            persist();
            onConnected(state.channel);
            return {code: 200, ok: true, text: `Канал «${info.title}» подключён. Окно можно закрыть и вернуться в Monitor.`};
        } catch (e) {
            access = null;
            connectError = String(e.message).slice(0, 300);
            return {code: 400, ok: false, text: connectError};
        }
    }

    const defaultListen = handler => new Promise((resolve, reject) => {
        const server = createServer(async (req, res) => {
            const url = new URL(req.url, 'http://127.0.0.1');
            if (url.pathname !== '/') return res.writeHead(404).end();
            const r = await handler(url);
            res.writeHead(r.code, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'}).end(loopbackPage(r.ok, r.text));
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => resolve({server, port: server.address().port}));
    });

    // ---- Загрузки ----
    async function dropUpload(upload) {
        state.uploads = state.uploads.filter(u => u !== upload);
        await rm(upload.file, {force: true}).catch(() => {});
    }

    async function cleanUploads() {
        const used = new Set(state.publications.filter(p => ACTIVE.includes(p.status) || p.status === 'failed').map(p => p.uploadId));
        const stale = state.uploads.filter(u => !used.has(u.id) && u.createdAt < now() - YT_LIMITS.uploadTtl);
        for (const u of stale) await dropUpload(u);
        if (stale.length) persist();
    }

    // Пишет поток байт во временный файл и проверяет, что это MP4/MOV.
    async function writeVideo(stream, by, size) {
        if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0)) throw httpError(400, 'Пустой файл.');
        if (size > YT_LIMITS.video) throw httpError(413, 'Видео больше 4 ГБ.');
        await mkdir(uploadsDir, {recursive: true, mode: 0o700});
        const uploadId = randomUUID(), file = path.join(uploadsDir, uploadId + '.mp4');
        let written = 0;
        await new Promise((resolve, reject) => {
            const out = createWriteStream(file, {mode: 0o600});
            const fail = e => {
                stream.unpipe?.(out);
                out.destroy();
                reject(e);
            };
            stream.on('data', chunk => {
                written += chunk.length;
                if (written > YT_LIMITS.video) fail(httpError(413, 'Видео больше 4 ГБ.'));
            });
            stream.on('error', fail);
            out.on('error', fail);
            out.on('finish', resolve);
            stream.pipe(out);
        }).catch(async e => {
            await rm(file, {force: true});
            throw e;
        });
        const handle = await open(file, 'r'), head = Buffer.alloc(12);
        await handle.read(head, 0, 12, 0);
        await handle.close();
        if (!written || !isVideo(head)) {
            await rm(file, {force: true});
            throw httpError(400, 'Нужно видео MP4 или MOV.');
        }
        const upload = {id: uploadId, file, size: written, by, createdAt: now()};
        state.uploads.push(upload);
        persist();
        return upload;
    }

    async function saveUpload(stream, {by = 'owner', size} = {}) {
        required();
        const upload = await writeVideo(stream, by, size);
        void cleanUploads();
        const {file: _, ...visible} = upload;
        return visible;
    }

    async function download(record) {
        record.step = 'downloading';
        persist();
        // Переадресации проверяем сами: иначе публичная ссылка могла бы увести на адрес локальной сети.
        let response, url = record.videoUrl;
        for (let hop = 0; ; hop++) {
            response = await fetchImpl(url, {redirect: 'manual', signal: AbortSignal.timeout(30 * 60000)});
            const next = response.status >= 300 && response.status < 400 && response.headers.get('location');
            if (!next) break;
            if (hop >= 5) throw httpError(502, 'Видео по ссылке: слишком много переадресаций.');
            url = publicVideoUrl(new URL(next, url).href);
        }
        if (!response.ok || !response.body) throw httpError(502, `Видео по ссылке не скачалось: HTTP ${response.status}.`);
        const length = Number(response.headers.get('content-length')) || undefined;
        const upload = await writeVideo(Readable.fromWeb(response.body), record.by, length);
        record.uploadId = upload.id;
        persist();
        return upload;
    }

    // ---- Публикация ----
    async function upload(record, file) {
        const blob = await openAsBlob(file.file);
        for (let attempt = 0; ; attempt++) {
            try {
                if (record.uploadUrl) {
                    const s = await authed(token => yt.uploadOffset(record.uploadUrl, blob.size, {token}));
                    if (s.done) return s.video;
                    if (s.expired) record.uploadUrl = null;
                    else if (s.offset) {
                        record.uploaded = s.offset;
                        return await authed(token => yt.uploadBytes(record.uploadUrl, blob, s.offset, {token}));
                    }
                }
                if (!record.uploadUrl) {
                    record.uploadUrl = await authed(token => yt.startUpload({
                        token, metadata: videoResource(record.meta, record.publishAt), size: blob.size, notifySubscribers: record.meta.notifySubscribers
                    }));
                    persist();
                }
                return await authed(token => yt.uploadBytes(record.uploadUrl, blob, 0, {token}));
            } catch (e) {
                // Обрыв сети или 5xx: спрашиваем у YouTube, сколько байт дошло, и докачиваем остаток.
                const network = !e.httpStatus && !e.reason;
                if ((!e.transient && !network) || attempt >= 4) throw e;
                log('youtube upload retry', e);
                await sleep(2000 * 2 ** attempt);
            }
        }
    }

    async function run(record) {
        required();
        Object.assign(record, {status: 'processing', error: ''});
        persist();
        let file = record.uploadId && state.uploads.find(u => u.id === record.uploadId);
        if (!file && record.videoUrl) file = await download(record);
        if (!file) throw httpError(410, 'Файл загрузки удалён. Загрузите видео заново.');
        if (record.meta.shorts && !record.uploadUrl) {
            record.step = 'checking';
            const info = await probe(file.file).catch(e => (log('youtube probe', e), null));
            record.video = info ? {duration: info.duration, width: info.width, height: info.height} : null;
            const problem = shortsProblem(info, YT_LIMITS.shortsSeconds);
            if (problem) throw httpError(400, `Не Shorts: ${problem}. Обрежьте видео или опубликуйте как обычное (shorts: false).`);
        }
        record.step = 'uploading';
        persist();
        const video = await upload(record, file);
        Object.assign(record, {
            status: 'published', step: 'done', videoId: video.id, publishedAt: now(), uploadUrl: null,
            url: record.meta.shorts ? `https://www.youtube.com/shorts/${video.id}` : `https://www.youtube.com/watch?v=${video.id}`,
            privacyStatus: video.status?.privacyStatus || null
        });
        persist();
        await dropUpload(file);
        persist();
    }

    // Загрузки идут по одной: лимит YouTube — около 100 видео в сутки на проект.
    let chain = Promise.resolve(), timer = null;
    const due = () => state.publications.filter(p => p.status === 'queued');

    function kick() {
        chain = chain.then(async () => {
            for (const record of due()) {
                try {
                    await run(record);
                } catch (e) {
                    Object.assign(record, {status: 'failed', error: String(e.message).slice(0, 500), failedAt: now()});
                    persist();
                    log('youtube publish', e);
                }
            }
        });
        return chain;
    }

    const find = (publicationId, by) => {
        const p = state.publications.find(p => p.id === publicationId && (!by || p.by === by));
        if (!p) throw httpError(404, 'Публикация не найдена.');
        return p;
    };

    const service = {
        status() {
            const c = channel();
            return {
                connected: !!c, channel: c, clientSource: envClient() ? 'env' : state.clientId ? 'ui' : null,
                connecting: !!pending, connectError: connectError || null,
                publications: {active: state.publications.filter(p => ACTIVE.includes(p.status)).length, total: state.publications.length}
            };
        },

        // Начинает вход через Google: возвращает ссылку, которую владелец открывает в браузере.
        async connect(input = {}) {
            const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
            const clientSecret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : '';
            if (clientId || clientSecret) {
                if (envClient()) throw httpError(409, 'Client ID задан в .env (YOUTUBE_CLIENT_ID): поля в интерфейсе оставьте пустыми.');
                if (!CLIENT_ID.test(clientId)) throw httpError(400, 'Client ID выглядит как 1234…apps.googleusercontent.com.');
                if (!CLIENT_SECRET.test(clientSecret)) throw httpError(400, 'Вставьте Client secret из Google Cloud.');
                Object.assign(state, {clientId, clientSecret});
                persist();
            }
            const c = client();
            if (!c) throw httpError(400, 'Нужны Client ID и Client secret OAuth-клиента типа «Desktop app» из Google Cloud.');
            stopPending();
            const verifier = randomBytes(48).toString('base64url');
            const challenge = createHash('sha256').update(verifier).digest('base64url');
            const stateToken = randomBytes(24).toString('base64url');
            const {server, port} = await (listen || defaultListen)(onCallback);
            const redirectUri = `http://127.0.0.1:${port}`;
            pending = {
                state: stateToken, verifier, redirectUri, client: c, server,
                timer: setTimeout(() => {
                    connectError = 'Вход не завершён за 10 минут. Нажмите «Подключить» ещё раз.';
                    stopPending();
                }, YT_LIMITS.connectTtl)
            };
            pending.timer.unref?.();
            connectError = '';
            return {authUrl: yt.authUrl({clientId: c.clientId, redirectUri, state: stateToken, challenge}), expiresAt: now() + YT_LIMITS.connectTtl};
        },

        disconnect() {
            stopPending();
            access = null;
            Object.assign(state, {refreshToken: null, channel: null});
            persist();
            return service.status();
        },

        start(intervalMs = 30000) {
            // Прерванные перезапуском загрузки продолжаются с той же сессии загрузки.
            for (const p of state.publications) if (p.status === 'processing') p.status = 'queued';
            clearInterval(timer);
            timer = setInterval(() => {
                if (channel() && due().length) void kick();
                void cleanUploads();
            }, intervalMs);
            timer.unref?.();
            if (channel() && due().length) void kick();
        },
        stop() {
            clearInterval(timer);
            stopPending();
        },
        idle: () => chain,

        saveUpload,

        publish(input = {}, by = 'owner') {
            required();
            const idempotencyKey = key(input.idempotencyKey);
            const repeat = idempotencyKey && state.publications.find(p => p.idempotencyKey === idempotencyKey && p.by === by);
            if (repeat) return publicPublication(repeat);
            let uploadId = null, videoUrl = null;
            if (input.uploadId !== undefined) {
                const u = state.uploads.find(u => u.id === input.uploadId);
                if (!u || u.by !== by) throw httpError(404, `Загрузка ${input.uploadId} не найдена или загружена другим агентом.`);
                uploadId = u.id;
            } else if (input.videoUrl !== undefined) {
                videoUrl = publicVideoUrl(input.videoUrl);
            } else throw httpError(400, 'Нужно видео: uploadId (POST /uploads) или videoUrl.');
            const meta = checkMeta(input);
            const publishAt = parseTime(input.publishAt, now());
            const record = {
                id: randomUUID(), uploadId, videoUrl, meta, publishAt, status: 'queued', step: 'waiting', by, idempotencyKey,
                createdAt: now(), error: '', uploadUrl: null, videoId: null, url: null
            };
            state.publications.push(record);
            trim(state.publications, YT_LIMITS.publications);
            persist();
            void kick();
            return publicPublication(record);
        },

        publications: ({by} = {}) => [...state.publications].reverse().filter(p => !by || p.by === by).map(publicPublication),
        publication: (publicationId, {by} = {}) => publicPublication(find(publicationId, by)),
        cancel(publicationId, {by} = {}) {
            const p = find(publicationId, by);
            if (p.status !== 'failed') throw httpError(409, 'Отменить можно только упавшую публикацию: загрузка начинается сразу.');
            p.status = 'cancelled';
            persist();
            return publicPublication(p);
        },
        retry(publicationId, {by} = {}) {
            const p = find(publicationId, by);
            if (p.status !== 'failed') throw httpError(409, 'Повторить можно только упавшую публикацию.');
            Object.assign(p, {status: 'queued', error: ''});
            persist();
            void kick();
            return publicPublication(p);
        },

        // Состояние видео на YouTube: обработка, приватность, длительность.
        async video(videoId) {
            required();
            if (typeof videoId !== 'string' || !/^[\w-]{11}$/.test(videoId)) throw httpError(400, 'videoId: 11 символов из ссылки на видео.');
            const r = await authed(token => yt.get('videos', {part: 'snippet,status,processingDetails,contentDetails,statistics', id: videoId}, {token}));
            const v = r.items?.[0];
            if (!v) throw httpError(404, 'Видео не найдено на канале или ещё не появилось.');
            return {
                id: v.id, title: v.snippet?.title, publishedAt: v.snippet?.publishedAt, duration: v.contentDetails?.duration,
                privacyStatus: v.status?.privacyStatus, publishAt: v.status?.publishAt || null, uploadStatus: v.status?.uploadStatus,
                rejectionReason: v.status?.rejectionReason || null, processing: v.processingDetails?.processingStatus || null,
                views: v.statistics?.viewCount === undefined ? null : Number(v.statistics.viewCount)
            };
        }
    };
    return service;
}
