import {randomUUID} from 'node:crypto';
import {createWriteStream, openAsBlob} from 'node:fs';
import {mkdir, open, rm} from 'node:fs/promises';
import path from 'node:path';

// Instagram (профессиональный аккаунт) через Instagram Graph API. Проверено на живом аккаунте (12.2026):
// публикация рилсов, фото, каруселей и сторис, комментарии, ответы, скрытие, Директ, статистика.
// Видео загружается напрямую (upload_type=resumable). Картинки Graph API берёт только по публичной ссылке image_url.
export const IG_LIMITS = {
    caption: 2200, hashtags: 30, mentions: 20, comment: 2200, message: 1000, carousel: 10,
    video: 1024 * 1024 * 1024, uploadTtl: 48 * 3600000, publications: 500, sent: 500, mediaPage: 50
};
const TYPES = ['reel', 'image', 'carousel', 'story'];
const ID = /^\d{1,30}$/;
const httpError = (httpStatus, message) => Object.assign(new Error(message), {httpStatus});

export function parseTime(value, now = Date.now()) {
    if (value === undefined || value === null || value === '') return null;
    const at = typeof value === 'number' ? value : typeof value === 'string' && /(Z|[+-]\d\d:?\d\d)$/.test(value.trim()) ? Date.parse(value) : NaN;
    if (!Number.isFinite(at)) throw httpError(400, 'publishAt: ISO с часовым поясом или Unix ms.');
    if (at < now + 60000) throw httpError(400, 'publishAt: не раньше чем через минуту. Без publishAt публикация выходит сразу.');
    if (at > now + 75 * 86400000) throw httpError(400, 'publishAt: не позднее чем через 75 дней.');
    return at;
}

export function checkCaption(value) {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string' || value.length > IG_LIMITS.caption) throw httpError(400, `caption: до ${IG_LIMITS.caption} символов.`);
    if ((value.match(/(^|\s)#[^\s#]+/g) || []).length > IG_LIMITS.hashtags) throw httpError(400, `caption: не больше ${IG_LIMITS.hashtags} хэштегов.`);
    if ((value.match(/(^|\s)@[\w.]+/g) || []).length > IG_LIMITS.mentions) throw httpError(400, `caption: не больше ${IG_LIMITS.mentions} упоминаний.`);
    return value;
}

// MP4 и MOV начинаются с атома ftyp на смещении 4.
export const isVideo = head => head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp';

const text = (value, field, max) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw httpError(400, `${field}: от 1 до ${max} символов.`);
    return value;
};
const key = value => {
    if (value === undefined) return null;
    if (typeof value !== 'string' || !/^[\w:.-]{1,120}$/.test(value)) throw httpError(400, 'idempotencyKey: до 120 символов, буквы, цифры, _ : . -');
    return value;
};
const id = (value, field) => {
    if (typeof value !== 'string' || !ID.test(value)) throw httpError(400, `${field}: числовой ID Instagram.`);
    return value;
};
const httpsUrl = (value, field) => {
    if (typeof value !== 'string' || value.length > 2000 || !/^https:\/\/[^\s]+$/.test(value)) throw httpError(400, `${field}: публичная ссылка https://….`);
    return value;
};
const count = (value, fallback, max) => Math.min(Math.max(Number(value) || fallback, 1), max);

const MEDIA_FIELDS = 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count,thumbnail_url,media_url,is_comment_enabled';
const COMMENT_FIELDS = 'id,text,username,timestamp,like_count,hidden,parent_id,from{id,username},replies{id,text,username,timestamp,like_count,hidden,from{id,username}}';
const INSIGHTS = {
    REELS: 'views,reach,likes,comments,shares,saved,total_interactions,ig_reels_avg_watch_time',
    STORY: 'views,reach,replies,shares,total_interactions',
    FEED: 'views,reach,likes,comments,shares,saved,total_interactions'
};

export function createInstagram({
                                    state, persist, ig, uploadsDir, envToken = () => null, envUserId = () => null,
                                    log = () => {}, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), pollMs = 5000
                                }) {
    state.publications ||= [];
    state.uploads ||= [];
    state.sent ||= [];
    const token = () => envToken() || state.token || null;
    const account = () => state.account && token() ? state.account : null;
    const required = () => {
        const a = account();
        if (!a) throw httpError(409, 'Instagram не подключён: добавьте ключ во вкладке «Instagram».');
        return a;
    };
    const opts = () => ({token: token()});
    const get = (p, params) => ig.get(p, params, opts());
    const post = (p, params) => ig.post(p, params, opts());
    const trim = (list, max) => list.splice(0, Math.max(0, list.length - max));
    const publicPublication = ({items, ...p}) => ({...p, items: items.map(({file, ...i}) => i)});

    // Повтор с тем же idempotencyKey возвращает прежний результат и не отправляет второй раз.
    async function once(by, idempotencyKey, kind, fn) {
        const k = key(idempotencyKey);
        const repeat = k && state.sent.find(s => s.key === k && s.by === by && s.kind === kind);
        if (repeat) return {...repeat.result, repeated: true};
        const result = await fn();
        if (k) {
            state.sent.push({key: k, by, kind, result, at: now()});
            trim(state.sent, IG_LIMITS.sent);
            persist();
        }
        return result;
    }

    // ---- Загрузки видео ----
    async function dropUpload(upload) {
        state.uploads = state.uploads.filter(u => u !== upload);
        await rm(upload.file, {force: true}).catch(() => {});
    }

    async function cleanUploads() {
        const used = new Set(state.publications.filter(p => ['scheduled', 'queued', 'processing'].includes(p.status)).flatMap(p => p.items.map(i => i.uploadId)));
        const stale = state.uploads.filter(u => !used.has(u.id) && u.createdAt < now() - IG_LIMITS.uploadTtl);
        for (const u of stale) await dropUpload(u);
        if (stale.length) persist();
    }

    // Принимает поток байт видео: пишет во временный файл и проверяет, что это MP4/MOV.
    async function saveUpload(stream, {by = 'owner', size} = {}) {
        required();
        if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0)) throw httpError(400, 'Пустой файл.');
        if (size > IG_LIMITS.video) throw httpError(413, 'Видео больше 1 ГБ.');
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
                if (written > IG_LIMITS.video) fail(httpError(413, 'Видео больше 1 ГБ.'));
            });
            stream.on('error', fail);
            out.on('error', fail);
            out.on('finish', resolve);
            stream.pipe(out);
        }).catch(async e => {
            await rm(file, {force: true});
            throw e;
        });
        const handle = await open(file);
        const head = Buffer.alloc(12);
        await handle.read(head, 0, 12, 0);
        await handle.close();
        if (!written || !isVideo(head)) {
            await rm(file, {force: true});
            throw httpError(400, 'Нужно видео MP4 или MOV. Картинки Instagram принимает только по публичной ссылке (imageUrl).');
        }
        const upload = {id: uploadId, file, size: written, type: 'video/mp4', by, createdAt: now()};
        state.uploads.push(upload);
        persist();
        void cleanUploads();
        const {file: _, ...visible} = upload;
        return visible;
    }

    // ---- Публикации ----
    function item(input, by, type) {
        if (!input || typeof input !== 'object') throw httpError(400, 'media: [{uploadId} | {videoUrl} | {imageUrl}].');
        if (input.uploadId !== undefined) {
            const upload = state.uploads.find(u => u.id === input.uploadId);
            if (!upload || upload.by !== by) throw httpError(404, `Загрузка ${input.uploadId} не найдена или загружена другим агентом.`);
            return {kind: 'video', source: 'upload', uploadId: upload.id, size: upload.size};
        }
        if (input.videoUrl !== undefined) return {kind: 'video', source: 'url', url: httpsUrl(input.videoUrl, 'videoUrl')};
        if (input.imageUrl !== undefined) {
            if (type === 'reel') throw httpError(400, 'Рилс — это видео: передайте uploadId или videoUrl.');
            return {kind: 'image', source: 'url', url: httpsUrl(input.imageUrl, 'imageUrl'), altText: typeof input.altText === 'string' ? input.altText.slice(0, 1000) : undefined};
        }
        throw httpError(400, 'Элемент media: uploadId, videoUrl или imageUrl.');
    }

    function validate(input, by) {
        const type = input.type;
        if (!TYPES.includes(type)) throw httpError(400, `type: ${TYPES.join(', ')}.`);
        const media = Array.isArray(input.media) ? input.media : [];
        if (type === 'carousel' ? media.length < 2 || media.length > IG_LIMITS.carousel : media.length !== 1)
            throw httpError(400, type === 'carousel' ? `Карусель: от 2 до ${IG_LIMITS.carousel} элементов.` : 'Нужен ровно один элемент media.');
        const items = media.map(m => item(m, by, type));
        if (type === 'image' && items[0].kind !== 'image') throw httpError(400, 'Для видео используйте type: "reel".');
        if (type === 'story' && input.caption) throw httpError(400, 'У сторис нет подписи: уберите caption.');
        const collaborators = input.collaborators === undefined ? [] : input.collaborators;
        if (!Array.isArray(collaborators) || collaborators.length > 3 || collaborators.some(c => typeof c !== 'string' || !/^[\w.]{1,30}$/.test(c)))
            throw httpError(400, 'collaborators: до 3 username без @.');
        if (input.thumbOffset !== undefined && !(Number.isSafeInteger(input.thumbOffset) && input.thumbOffset >= 0)) throw httpError(400, 'thumbOffset: миллисекунды от начала видео.');
        return {
            type, items, caption: checkCaption(input.caption),
            options: {
                shareToFeed: type === 'reel' ? input.shareToFeed !== false : undefined,
                coverUrl: input.coverUrl === undefined ? undefined : httpsUrl(input.coverUrl, 'coverUrl'),
                thumbOffset: input.thumbOffset, collaborators: collaborators.length ? collaborators : undefined,
                locationId: input.locationId === undefined ? undefined : id(String(input.locationId), 'locationId')
            },
            publishAt: parseTime(input.publishAt, now())
        };
    }

    async function waitContainer(containerId, record) {
        const deadline = now() + 20 * 60000;
        for (; ;) {
            const s = await get(containerId, {fields: 'status_code,status'});
            if (s.status_code === 'FINISHED' || s.status_code === 'PUBLISHED') return s.status_code;
            if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED')
                throw httpError(502, `Instagram не обработал медиа: ${String(s.status || s.status_code).slice(0, 300)}`);
            if (now() > deadline) throw httpError(504, 'Instagram обрабатывает медиа дольше 20 минут.');
            record.step = 'processing_media';
            await sleep(pollMs);
        }
    }

    async function createContainer(record, entry) {
        const a = required(), {type, caption, options} = record, carousel = type === 'carousel';
        const params = {
            ...(carousel ? {is_carousel_item: true} : {}),
            ...(type === 'story' ? {media_type: 'STORIES'} : {}),
            ...(type === 'reel' ? {media_type: 'REELS', share_to_feed: options.shareToFeed, cover_url: options.coverUrl, thumb_offset: options.thumbOffset} : {}),
            ...(carousel && entry.kind === 'video' ? {media_type: 'VIDEO'} : {}),
            ...(!carousel && type !== 'story' ? {caption: caption || undefined, collaborators: options.collaborators, location_id: options.locationId} : {}),
            ...(entry.kind === 'image' ? {image_url: entry.url, alt_text: entry.altText} : {}),
            ...(entry.kind === 'video' && entry.source === 'url' ? {video_url: entry.url} : {}),
            ...(entry.source === 'upload' ? {upload_type: 'resumable'} : {})
        };
        const upload = entry.source === 'upload' && state.uploads.find(u => u.id === entry.uploadId);
        if (entry.source === 'upload' && !upload) throw httpError(410, 'Файл загрузки удалён. Загрузите видео заново.');
        const created = await post(`${a.id}/media`, params);
        if (upload) {
            record.step = 'uploading';
            await ig.uploadVideo(created.uri, await openAsBlob(upload.file), upload.size, opts());
        }
        // Контейнер запоминаем только после загрузки: недогруженный при повторе создаётся заново.
        entry.containerId = created.id;
        persist();
    }

    async function run(record) {
        const a = required();
        record.status = 'processing';
        record.error = '';
        persist();
        if (record.step === 'publishing' && record.containerId) {
            // Перезапуск во время публикации: если контейнер уже опубликован, второй раз не публикуем.
            const s = await get(record.containerId, {fields: 'status_code'});
            if (s.status_code === 'PUBLISHED') return finish(record, null);
        }
        for (const entry of record.items) if (!entry.containerId) await createContainer(record, entry);
        record.step = 'processing_media';
        persist();
        for (const entry of record.items) await waitContainer(entry.containerId, record).catch(e => {
            // Контейнер с ошибкой Instagram не оживает: при повторе создаём его заново.
            entry.containerId = null;
            persist();
            throw e;
        });
        if (record.type === 'carousel') {
            if (!record.containerId) {
                const parent = await post(`${a.id}/media`, {
                    media_type: 'CAROUSEL', children: record.items.map(i => i.containerId).join(','),
                    caption: record.caption || undefined, collaborators: record.options.collaborators, location_id: record.options.locationId
                });
                record.containerId = parent.id;
                persist();
            }
            await waitContainer(record.containerId, record).catch(e => {
                record.containerId = null;
                persist();
                throw e;
            });
        } else record.containerId = record.items[0].containerId;
        record.step = 'publishing';
        persist();
        const published = await post(`${a.id}/media_publish`, {creation_id: record.containerId});
        return finish(record, published.id);
    }

    async function finish(record, mediaId) {
        Object.assign(record, {status: 'published', step: 'done', mediaId, publishedAt: now()});
        if (mediaId) {
            try {
                const m = await get(mediaId, {fields: 'permalink,media_product_type,timestamp'});
                record.permalink = m.permalink;
            } catch (e) {
                log('instagram permalink', e);
            }
        }
        persist();
        for (const entry of record.items) {
            const upload = entry.source === 'upload' && state.uploads.find(u => u.id === entry.uploadId);
            if (upload) await dropUpload(upload);
        }
        persist();
    }

    // Публикации идут по одной: так не упираемся в лимиты и порядок выхода совпадает с порядком постановки.
    let chain = Promise.resolve(), timer = null;
    const due = () => state.publications.filter(p => p.status === 'queued' || (p.status === 'scheduled' && p.publishAt <= now()));

    function kick() {
        chain = chain.then(async () => {
            for (const record of due()) {
                try {
                    await run(record);
                } catch (e) {
                    Object.assign(record, {status: 'failed', error: String(e.message).slice(0, 500), failedAt: now()});
                    persist();
                    log('instagram publish', e);
                }
            }
        });
        return chain;
    }

    const service = {
        status() {
            const a = account();
            const active = state.publications.filter(p => ['scheduled', 'queued', 'processing'].includes(p.status)).length;
            return {connected: !!a, tokenSource: envToken() ? 'env' : state.token ? 'ui' : null, account: a, publications: {active, total: state.publications.length}};
        },

        // Проверяет ключ и аккаунт. userId — ID профессионального аккаунта Instagram (из панели разработчика Meta).
        async connect(input = {}) {
            const supplied = typeof input.token === 'string' && input.token.trim() ? input.token.trim() : null;
            const candidate = supplied || envToken() || state.token;
            const userId = typeof input.userId === 'string' && input.userId.trim() ? input.userId.trim() : envUserId() || state.account?.id;
            if (!candidate) throw httpError(400, 'Вставьте ключ доступа Instagram.');
            if (!/^[\w-]{40,1000}$/.test(candidate)) throw httpError(400, 'Это не похоже на ключ доступа Meta.');
            id(userId, 'userId');
            const options = {token: candidate};
            const info = await ig.get(userId, {fields: 'id,username,name,profile_picture_url'}, options);
            let scopes = [];
            try {
                scopes = ((await ig.get('me/permissions', {}, options)).data || []).filter(p => p.status === 'granted').map(p => p.permission);
            } catch (e) {
                log('instagram permissions', e);
            }
            if (supplied) state.token = supplied;
            state.account = {id: info.id, username: info.username, name: info.name || '', picture: info.profile_picture_url || null, scopes, connectedAt: now()};
            persist();
            return service.status();
        },

        disconnect() {
            if (envToken()) throw httpError(409, 'Ключ задан в .env (INSTAGRAM_ACCESS_TOKEN): удалите его оттуда и перезапустите программу.');
            Object.assign(state, {token: null, account: null});
            persist();
            return service.status();
        },

        start(intervalMs = 30000) {
            // Прерванные перезапуском публикации продолжаются с сохранённых контейнеров.
            for (const p of state.publications) if (p.status === 'processing') p.status = 'queued';
            clearInterval(timer);
            timer = setInterval(() => {
                if (account() && due().length) void kick();
                void cleanUploads();
            }, intervalMs);
            timer.unref?.();
            if (account() && due().length) void kick();
        },
        stop() {
            clearInterval(timer);
        },
        idle: () => chain,

        saveUpload,

        async profile() {
            const a = required();
            const [profile, limit] = await Promise.all([
                get(a.id, {fields: 'id,username,name,biography,website,followers_count,follows_count,media_count,profile_picture_url'}),
                get(`${a.id}/content_publishing_limit`, {fields: 'quota_usage,config'}).catch(() => null)
            ]);
            const quota = limit?.data?.[0];
            return {...profile, publishingLimit: quota ? {used: quota.quota_usage, total: quota.config?.quota_total, windowHours: (quota.config?.quota_duration || 86400) / 3600} : null};
        },

        publish(input = {}, by = 'owner') {
            required();
            const idempotencyKey = key(input.idempotencyKey);
            const repeat = idempotencyKey && state.publications.find(p => p.idempotencyKey === idempotencyKey && p.by === by);
            if (repeat) return publicPublication(repeat);
            const checked = validate(input, by);
            const record = {
                id: randomUUID(), ...checked, status: checked.publishAt ? 'scheduled' : 'queued', step: 'waiting',
                by, idempotencyKey, createdAt: now(), error: '', containerId: null, mediaId: null, permalink: null
            };
            state.publications.push(record);
            trim(state.publications, IG_LIMITS.publications);
            persist();
            if (!checked.publishAt) void kick();
            return publicPublication(record);
        },

        publications: ({by} = {}) => [...state.publications].reverse().filter(p => !by || p.by === by).map(publicPublication),
        publication(publicationId, {by} = {}) {
            const p = state.publications.find(p => p.id === publicationId && (!by || p.by === by));
            if (!p) throw httpError(404, 'Публикация не найдена.');
            return publicPublication(p);
        },
        cancel(publicationId, {by} = {}) {
            const p = state.publications.find(p => p.id === publicationId && (!by || p.by === by));
            if (!p) throw httpError(404, 'Публикация не найдена.');
            if (!['scheduled', 'failed'].includes(p.status)) throw httpError(409, 'Отменить можно только запланированную или упавшую публикацию.');
            p.status = 'cancelled';
            persist();
            return publicPublication(p);
        },
        retry(publicationId, {by} = {}) {
            const p = state.publications.find(p => p.id === publicationId && (!by || p.by === by));
            if (!p) throw httpError(404, 'Публикация не найдена.');
            if (p.status !== 'failed') throw httpError(409, 'Повторить можно только упавшую публикацию.');
            Object.assign(p, {status: 'queued', error: ''});
            persist();
            void kick();
            return publicPublication(p);
        },

        async media({limit, after} = {}) {
            const a = required();
            const r = await get(`${a.id}/media`, {fields: MEDIA_FIELDS, limit: count(limit, 12, IG_LIMITS.mediaPage), after: typeof after === 'string' ? after : undefined});
            return {media: r.data || [], next: r.paging?.next ? r.paging.cursors?.after || null : null};
        },
        async mediaItem(mediaId) {
            required();
            return get(id(mediaId, 'mediaId'), {fields: MEDIA_FIELDS + ',children{id,media_type,media_url,thumbnail_url}'});
        },
        async insights(mediaId, {metrics} = {}) {
            required();
            const m = await get(id(mediaId, 'mediaId'), {fields: 'media_product_type'});
            const wanted = typeof metrics === 'string' && /^[a-z_,]{1,300}$/.test(metrics) ? metrics : INSIGHTS[m.media_product_type] || INSIGHTS.FEED;
            const r = await get(`${mediaId}/insights`, {metric: wanted});
            return {mediaId, type: m.media_product_type, metrics: Object.fromEntries((r.data || []).map(x => [x.name, x.values?.[0]?.value ?? x.total_value?.value ?? null]))};
        },
        async setCommentsEnabled(mediaId, enabled) {
            required();
            if (typeof enabled !== 'boolean') throw httpError(400, 'enabled: true или false.');
            await post(id(mediaId, 'mediaId'), {comment_enabled: enabled});
            return {mediaId, commentsEnabled: enabled};
        },

        async comments(mediaId, {limit, after} = {}) {
            required();
            const r = await get(`${id(mediaId, 'mediaId')}/comments`, {fields: COMMENT_FIELDS, limit: count(limit, 50, 100), after: typeof after === 'string' ? after : undefined});
            return {mediaId, comments: r.data || [], next: r.paging?.next ? r.paging.cursors?.after || null : null};
        },

        // Новые комментарии на последних публикациях: агент опрашивает их сам, передавая since.
        async recentComments({since, media} = {}) {
            const a = required();
            const after = Number(since) || now() - 86400000;
            const list = (await get(`${a.id}/media`, {fields: 'id,permalink,caption,comments_count,timestamp', limit: count(media, 10, 25)})).data || [];
            const comments = [];
            for (const m of list.filter(m => m.comments_count > 0)) {
                const r = await get(`${m.id}/comments`, {fields: COMMENT_FIELDS, limit: 100});
                for (const c of r.data || []) for (const x of [c, ...(c.replies?.data || []).map(rp => ({...rp, parent_id: c.id}))]) {
                    const at = Date.parse(x.timestamp);
                    if (at > after) comments.push({
                        id: x.id, mediaId: m.id, permalink: m.permalink, text: x.text, username: x.username || x.from?.username,
                        fromId: x.from?.id || null, timestamp: x.timestamp, at, parentId: x.parent_id || null, hidden: !!x.hidden,
                        own: (x.username || x.from?.username) === a.username
                    });
                }
            }
            comments.sort((x, y) => x.at - y.at);
            return {since: after, checkedAt: now(), comments};
        },

        async commentOnMedia(mediaId, input = {}, by = 'owner') {
            required();
            const target = id(mediaId, 'mediaId'), message = text(input.text, 'text', IG_LIMITS.comment);
            return once(by, input.idempotencyKey, 'comment', async () => ({mediaId: target, commentId: (await post(`${target}/comments`, {message})).id}));
        },
        async reply(commentId, input = {}, by = 'owner') {
            required();
            const target = id(commentId, 'commentId'), message = text(input.text, 'text', IG_LIMITS.comment);
            return once(by, input.idempotencyKey, 'reply', async () => ({commentId: target, replyId: (await post(`${target}/replies`, {message})).id}));
        },
        async hide(commentId, hidden) {
            required();
            if (typeof hidden !== 'boolean') throw httpError(400, 'hidden: true или false.');
            await post(id(commentId, 'commentId'), {hide: hidden});
            return {commentId, hidden};
        },
        async deleteComment(commentId) {
            required();
            await ig.delete(id(commentId, 'commentId'), {}, opts());
            return {commentId, deleted: true};
        },

        // Личное сообщение автору комментария (private reply): одно на комментарий, в течение 7 дней.
        async privateReply(commentId, input = {}, by = 'owner') {
            const a = required();
            const target = id(commentId, 'commentId'), message = text(input.text, 'text', IG_LIMITS.message);
            return once(by, input.idempotencyKey || `private-reply:${target}`, 'private_reply', async () => {
                const r = await post(`${a.id}/messages`, {recipient: {comment_id: target}, message: {text: message}});
                return {commentId: target, recipientId: r.recipient_id || null, messageId: r.message_id || null};
            });
        },
        async conversations({limit} = {}) {
            const a = required();
            const r = await get(`${a.id}/conversations`, {platform: 'instagram', fields: 'id,updated_time,participants,messages.limit(1){id,message,from,created_time}', limit: count(limit, 20, 50)});
            return {
                conversations: (r.data || []).map(c => ({
                    id: c.id, updatedAt: c.updated_time,
                    participants: (c.participants?.data || []).map(p => ({id: p.id, username: p.username})),
                    lastMessage: c.messages?.data?.[0] ? {id: c.messages.data[0].id, text: c.messages.data[0].message, from: c.messages.data[0].from, at: c.messages.data[0].created_time} : null
                }))
            };
        },
        async messages(conversationId, {limit} = {}) {
            required();
            if (typeof conversationId !== 'string' || !/^[\w-]{1,200}$/.test(conversationId)) throw httpError(400, 'conversationId из /conversations.');
            const r = await get(conversationId, {fields: `messages.limit(${count(limit, 30, 100)}){id,message,from,to,created_time,attachments}`});
            return {conversationId, order: 'newest_first', messages: (r.messages?.data || []).map(m => ({id: m.id, text: m.message, from: m.from, to: m.to?.data, at: m.created_time, attachments: (m.attachments?.data || []).map(x => x.mime_type || x.type || 'file')}))};
        },
        // Писать можно тем, кто сам написал аккаунту за последние 24 часа (правило Instagram).
        async sendMessage(input = {}, by = 'owner') {
            const a = required();
            const recipientId = id(String(input.recipientId ?? ''), 'recipientId'), message = text(input.text, 'text', IG_LIMITS.message);
            if (!key(input.idempotencyKey)) throw httpError(400, 'idempotencyKey обязателен: повтор с тем же ключом не дублирует сообщение.');
            return once(by, input.idempotencyKey, 'message', async () => {
                const r = await post(`${a.id}/messages`, {recipient: {id: recipientId}, message: {text: message}});
                return {recipientId, messageId: r.message_id || null};
            });
        }
    };
    return service;
}
