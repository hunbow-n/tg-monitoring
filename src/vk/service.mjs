import {createHash, randomUUID} from 'node:crypto';
import {enableLongPoll, eventRecord, pollOnce} from './longpoll.mjs';
import {buildFeed, createGithub, imageKind, itemPage, RSS_LIMITS, splitPost} from './rss.mjs';

// Сообщество ВКонтакте по ключу сообщества. Что этот ключ умеет, проверено на живой группе (10.2026):
// посты и отложенные посты, фото из альбома группы, комментарии от имени группы, переписка, Long Poll.
// Удалять/править посты, читать стену и загружать новые фото на стену или в альбом VK этим ключом не даёт.
export const VK_LIMITS = {text: 16000, photos: 10, comment: 4000, message: 4000, events: 1000, posts: 500, library: 500};
const PHOTO_ID = /^photo(-?\d+)_(\d+)$/;
// Домены, с которых VK отдаёт картинки (в 2026 — в том числе vkuserphoto.ru).
export const VK_MEDIA_HOST = /(^|\.)(userapi\.com|vk\.com|vk\.ru|vkuser\.net|vkuserphoto\.ru|vk-cdn\.net)$/;
const httpError = (httpStatus, message) => Object.assign(new Error(message), {httpStatus});

export function parsePhotoId(value) {
    if (typeof value !== 'string') return null;
    const match = /photo(-?\d+_\d+)/.exec(value.trim());
    return match ? 'photo' + match[1] : null;
}

export function parseTime(value, now = Date.now()) {
    if (value === undefined || value === null || value === '') return null;
    const at = typeof value === 'number' ? value : typeof value === 'string' && /(Z|[+-]\d\d:?\d\d)$/.test(value.trim()) ? Date.parse(value) : NaN;
    if (!Number.isFinite(at)) throw httpError(400, 'publishAt: ISO с часовым поясом или Unix ms.');
    if (at < now + 60000) throw httpError(400, 'publishAt: не раньше чем через минуту. Без publishAt пост выходит сразу.');
    if (at > now + 365 * 86400000) throw httpError(400, 'publishAt: не позднее чем через год.');
    return at;
}

// random_id сообщения VK — int32. Один idempotencyKey даёт один random_id: VK сам отсекает повтор за последний час.
export const randomIdFor = (peerId, key) => createHash('sha256').update(`${peerId}:${key}`).digest().readInt32BE(0) & 0x7fffffff;

const text = (value, field, max) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw httpError(400, `${field}: от 1 до ${max} символов.`);
    return value;
};
const key = value => {
    if (value === undefined) return null;
    if (typeof value !== 'string' || !/^[\w:.-]{1,120}$/.test(value)) throw httpError(400, 'idempotencyKey: до 120 символов, буквы, цифры, _ : . -');
    return value;
};

export function createVk({state, persist, vk, envToken = () => null, rssEnvToken = () => null, github = createGithub, log = () => {}, now = Date.now, fetchImpl = globalThis.fetch}) {
    state.photos ||= [];
    state.posts ||= [];
    state.events ||= [];
    state.longPoll ||= {};
    state.rss ||= {items: []};
    const token = () => envToken() || state.token || null;
    const community = () => state.community && token() ? state.community : null;
    const required = () => {
        const c = community();
        if (!c) throw httpError(409, 'ВКонтакте не подключён: добавьте ключ сообщества в разделе «ВКонтакте».');
        return c;
    };
    const call = (method, params) => vk.call(method, params, {token: token()});
    const has = scope => !!community()?.scopes.includes(scope);
    const need = scope => {
        if (!has(scope)) throw httpError(403, `У ключа сообщества нет права «${scope}». Создайте ключ с этим правом.`);
    };
    const trim = (list, max) => list.splice(0, Math.max(0, list.length - max));

    function ownPhotos(ids = []) {
        const c = required();
        if (!Array.isArray(ids) || ids.length > VK_LIMITS.photos) throw httpError(400, `photoIds: до ${VK_LIMITS.photos} фото.`);
        return ids.map(id => {
            const parsed = parsePhotoId(id), match = parsed && PHOTO_ID.exec(parsed);
            // Только фото этой группы: чужое фото VK тоже прикрепит, но это уже не наша библиотека.
            if (!match || Number(match[1]) !== -c.id) throw httpError(400, `Фото ${id}: нужно фото из альбома группы (photo-${c.id}_…).`);
            return parsed;
        });
    }

    function addPhoto(input, source = 'manual') {
        const id = parsePhotoId(input.id || input.link), c = required();
        if (!id || Number(PHOTO_ID.exec(id)[1]) !== -c.id) throw httpError(400, `Ссылка на фото из альбома группы: https://vk.ru/photo-${c.id}_…`);
        const existing = state.photos.find(p => p.id === id);
        const record = {
            id, url: input.url || existing?.url || null, width: input.width || existing?.width, height: input.height || existing?.height,
            note: typeof input.note === 'string' ? input.note.slice(0, 500) : existing?.note || '', albumId: input.albumId ?? existing?.albumId ?? null,
            source: existing?.source || source, addedAt: existing?.addedAt || now(), usedIn: existing?.usedIn || []
        };
        if (existing) Object.assign(existing, record); else state.photos.push(record);
        trim(state.photos, VK_LIMITS.library);
        persist();
        return existing || record;
    }

    function handle(update) {
        const c = community();
        if (!c) return;
        const record = eventRecord(c.id, update, now());
        if (state.events.some(e => e.id === record.id)) return;
        state.events.push(record);
        trim(state.events, VK_LIMITS.events);
        if (record.type === 'photo_new' && record.ownerId === -c.id) addPhoto({id: record.photoId, url: record.url, width: record.width, height: record.height, albumId: record.albumId}, 'album');
        if (record.type === 'wall_post_new') for (const p of state.posts) if (p.postId === record.postId && p.status === 'scheduled') {
            p.status = 'published';
            p.publishedAt = now();
        }
        state.longPoll.lastEventAt = now();
    }

    let running = false, stopped = false, server = null;

    // Один цикл Long Poll на процесс. Ошибки сети — пауза и повтор, ошибка ключа — остановка с причиной.
    async function loop(sleep) {
        if (running) return;
        running = true;
        let delay = 0;
        try {
            while (!stopped && community() && state.longPoll.enabled) {
                if (delay) await sleep(delay);
                try {
                    const result = await pollOnce(vk, {groupId: community().id, token: token(), server, fetchImpl});
                    server = result.server;
                    for (const update of result.updates) handle(update);
                    if (result.updates.length) persist();
                    if (state.longPoll.error) {
                        state.longPoll.error = '';
                        persist();
                    }
                    delay = 0;
                } catch (e) {
                    server = null;
                    state.longPoll.error = String(e.message).slice(0, 300);
                    persist();
                    log('vk long poll', e);
                    if (e.httpStatus === 403) {
                        state.longPoll.enabled = false;
                        persist();
                        break;
                    }
                    delay = Math.min((delay || 2000) * 2, 60000);
                }
            }
        } finally {
            running = false;
        }
    }

    const rssToken = () => rssEnvToken() || state.rss.token || null;
    const rssPublic = () => {
        const {token, items, ...config} = state.rss;
        return {
            configured: !!(config.repo && rssToken()), ...config, tokenSource: rssEnvToken() ? 'env' : token ? 'ui' : null,
            feedUrl: config.baseUrl ? config.baseUrl + '/feed.xml' : null,
            items: [...items].reverse().map(({body, ...item}) => ({...item, text: body}))
        };
    };
    // Публикации через GitHub идут строго по одной: иначе две записи ленты перезапишут друг друга.
    let rssQueue = Promise.resolve();

    const service = {
        status() {
            const c = community();
            return {
                connected: !!c, tokenSource: envToken() ? 'env' : state.token ? 'ui' : null, community: c,
                longPoll: {enabled: !!state.longPoll.enabled, running, error: state.longPoll.error || '', lastEventAt: state.longPoll.lastEventAt || null},
                counts: {photos: state.photos.length, posts: state.posts.length, events: state.events.length}
            };
        },

        // Проверяет ключ, запоминает группу и включает Long Poll (нужно право manage).
        async connect(input = {}) {
            const supplied = typeof input.token === 'string' && input.token.trim() ? input.token.trim() : null;
            const candidate = supplied || envToken() || state.token;
            if (!candidate) throw httpError(400, 'Вставьте ключ доступа сообщества.');
            if (!/^vk1\.a\.[\w-]{20,}$/.test(candidate)) throw httpError(400, 'Это не похоже на ключ сообщества VK (начинается с vk1.a.).');
            const by = (method, params) => vk.call(method, params, {token: candidate});
            const info = await by('groups.getById', {fields: 'screen_name,photo_100'});
            const group = (info.groups || info)[0];
            if (!group?.id) throw httpError(400, 'VK не вернул группу. Нужен ключ сообщества, а не пользователя.');
            const permissions = await by('groups.getTokenPermissions', {});
            if (supplied) state.token = supplied;
            if (state.community?.id !== group.id) Object.assign(state, {photos: [], posts: [], events: [], longPoll: {}});
            state.community = {
                id: group.id, name: group.name, screenName: group.screen_name || `club${group.id}`, photo: group.photo_100 || null,
                scopes: (permissions.permissions || []).map(p => p.name), connectedAt: now()
            };
            state.longPoll.error = '';
            if (state.community.scopes.includes('manage')) {
                try {
                    await enableLongPoll(vk, {groupId: group.id, token: candidate});
                    state.longPoll.enabled = true;
                } catch (e) {
                    state.longPoll = {enabled: false, error: String(e.message).slice(0, 300)};
                }
            } else state.longPoll = {enabled: false, error: 'Для событий (сообщения, комментарии, новые фото) нужен ключ с правом «управление сообществом».'};
            server = null;
            persist();
            return service.status();
        },

        disconnect() {
            if (envToken()) throw httpError(409, 'Ключ задан в .env (VK_COMMUNITY_TOKEN): удалите его оттуда и перезапустите программу.');
            stopped = true;
            Object.assign(state, {token: null, community: null, longPoll: {}});
            persist();
            return service.status();
        },

        start(sleep = ms => new Promise(r => setTimeout(r, ms))) {
            stopped = false;
            void loop(sleep);
        },
        stop() {
            stopped = true;
        },

        async createPost(input = {}, by = 'owner') {
            const c = required();
            need('wall');
            const idempotencyKey = key(input.idempotencyKey);
            const repeat = idempotencyKey && state.posts.find(p => p.idempotencyKey === idempotencyKey && p.by === by);
            if (repeat) return repeat;
            const message = text(input.text, 'text', VK_LIMITS.text), photos = ownPhotos(input.photoIds), publishAt = parseTime(input.publishAt, now());
            const result = await call('wall.post', {
                owner_id: -c.id, from_group: 1, message, attachments: photos.length ? photos : undefined,
                publish_date: publishAt ? Math.floor(publishAt / 1000) : undefined
            });
            const post = {
                id: randomUUID(), postId: result.post_id, text: message, photoIds: photos, publishAt, by, idempotencyKey,
                status: publishAt ? 'scheduled' : 'published', createdAt: now(),
                link: `https://vk.ru/wall-${c.id}_${result.post_id}`
            };
            state.posts.push(post);
            for (const id of photos) state.photos.find(p => p.id === id)?.usedIn.push(post.postId);
            trim(state.posts, VK_LIMITS.posts);
            persist();
            return post;
        },

        listPosts: () => [...state.posts].reverse(),

        rss: rssPublic,

        // Настройка репозитория ленты. Токен GitHub — fine-grained, только этот репозиторий, Contents: read and write.
        async configureRss(input = {}) {
            const repo = typeof input.repo === 'string' ? input.repo.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$|\/$/g, '') : '';
            const branch = typeof input.branch === 'string' && /^[\w./-]{1,100}$/.test(input.branch) ? input.branch : 'main';
            const token = typeof input.token === 'string' && input.token.trim() ? input.token.trim() : rssToken();
            if (!token) throw httpError(400, 'Вставьте токен GitHub с правом записи в репозиторий ленты.');
            const [owner, name] = repo.split('/');
            let baseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() ? input.baseUrl.trim().replace(/\/+$/, '') : `https://${(owner || '').toLowerCase()}.github.io/${name}`;
            if (!/^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(baseUrl)) throw httpError(400, 'Адрес сайта ленты: https://….');
            const info = await github({repo, branch, token, fetchImpl}).check();
            if (info.private) throw httpError(400, 'Репозиторий приватный: GitHub Pages и VK его не увидят. Нужен публичный.');
            Object.assign(state.rss, {repo, branch, baseUrl, name: community()?.name || 'Лента', ...(typeof input.token === 'string' && input.token.trim() ? {token: input.token.trim()} : {})});
            persist();
            return rssPublic();
        },

        async publishRss(input = {}, by = 'owner') {
            if (!state.rss.repo || !rssToken()) throw httpError(409, 'Публикация через RSS не настроена: укажите репозиторий и токен GitHub во вкладке «ВКонтакте».');
            const idempotencyKey = key(input.idempotencyKey);
            const repeat = idempotencyKey && state.rss.items.find(i => i.idempotencyKey === idempotencyKey && i.by === by);
            if (repeat) return {...repeat, text: repeat.body, status: 'in_feed'};
            const {title, body} = splitPost(text(input.text, 'text', RSS_LIMITS.text), typeof input.title === 'string' ? input.title.slice(0, RSS_LIMITS.title) : '');
            let image = null, bytes = null;
            if (input.imageBase64 !== undefined) {
                if (typeof input.imageBase64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.imageBase64)) throw httpError(400, 'imageBase64: картинка PNG или JPEG в base64.');
                bytes = Buffer.from(input.imageBase64, 'base64');
                const kind = imageKind(bytes);
                if (!kind) throw httpError(400, 'Картинка: PNG или JPEG.');
                if (bytes.length > RSS_LIMITS.image) throw httpError(413, 'Картинка больше 15 МБ.');
                image = {kind, type: kind === 'png' ? 'image/png' : 'image/jpeg', size: bytes.length};
            }
            const run = async () => {
                const guid = `${now().toString(36)}-${randomUUID().slice(0, 8)}`;
                const item = {
                    id: randomUUID(), guid, title, body, by, idempotencyKey, createdAt: now(), page: `p/${guid}.html`,
                    image: image ? {path: `images/${guid}.${image.kind}`, type: image.type, size: image.size} : null
                };
                const {repo, branch, baseUrl, name} = state.rss, gh = github({repo, branch, token: rssToken(), fetchImpl});
                const items = [...state.rss.items, item].slice(-RSS_LIMITS.items);
                if (bytes) await gh.put(item.image.path, bytes, `Add image ${guid}`);
                await gh.put(item.page, Buffer.from(itemPage({name, baseUrl, item})), `Add page ${guid}`);
                await gh.put('feed.xml', Buffer.from(buildFeed({name, baseUrl, items, now: now()})), `Publish ${guid}`);
                state.rss.items = items;
                persist();
                return {...item, text: item.body, status: 'in_feed', feedUrl: baseUrl + '/feed.xml', pageUrl: `${baseUrl}/${item.page}`};
            };
            const result = rssQueue.then(run, run);
            rssQueue = result.catch(() => {});
            return result;
        },

        async comment(postId, input = {}) {
            const c = required();
            need('wall');
            if (!Number.isSafeInteger(Number(postId)) || Number(postId) <= 0) throw httpError(400, 'postId — номер поста VK.');
            const replyTo = input.replyToComment === undefined ? undefined : Number(input.replyToComment);
            if (replyTo !== undefined && !(Number.isSafeInteger(replyTo) && replyTo > 0)) throw httpError(400, 'replyToComment — номер комментария.');
            const result = await call('wall.createComment', {
                owner_id: -c.id, post_id: Number(postId), from_group: c.id, message: text(input.text, 'text', VK_LIMITS.comment),
                reply_to_comment: replyTo, guid: key(input.idempotencyKey) || undefined,
                attachments: input.photoIds?.length ? ownPhotos(input.photoIds) : undefined
            });
            return {postId: Number(postId), commentId: result.comment_id, link: `https://vk.ru/wall-${c.id}_${postId}?reply=${result.comment_id}`};
        },

        async sendMessage(input = {}) {
            required();
            need('messages');
            const peerId = Number(input.peerId);
            if (!Number.isSafeInteger(peerId) || peerId <= 0) throw httpError(400, 'peerId — ID диалога из событий или /conversations.');
            const idempotencyKey = key(input.idempotencyKey);
            if (!idempotencyKey) throw httpError(400, 'idempotencyKey обязателен: по нему VK отсекает повторную отправку.');
            const id = await call('messages.send', {
                peer_id: peerId, message: text(input.text, 'text', VK_LIMITS.message), random_id: randomIdFor(peerId, idempotencyKey),
                attachment: input.photoIds?.length ? ownPhotos(input.photoIds) : undefined
            });
            return {peerId, messageId: id};
        },

        async conversations({offset = 0, count = 50} = {}) {
            required();
            need('messages');
            const r = await call('messages.getConversations', {offset: Number(offset) || 0, count: Math.min(Math.max(Number(count) || 50, 1), 200), extended: 1, fields: 'first_name,last_name,screen_name'});
            const names = new Map([...(r.profiles || []).map(p => [p.id, `${p.first_name} ${p.last_name}`]), ...(r.groups || []).map(g => [-g.id, g.name])]);
            return {
                total: r.count, conversations: (r.items || []).map(({conversation: c, last_message: m}) => ({
                    peerId: c.peer.id, type: c.peer.type, title: c.chat_settings?.title || names.get(c.peer.id) || String(c.peer.id),
                    unread: c.unread_count || 0, canWrite: c.can_write?.allowed !== false,
                    lastMessage: m ? {id: m.id, fromId: m.from_id, date: m.date, text: m.text, out: m.out === 1} : null
                }))
            };
        },

        async history(peerId, {offset = 0, count = 50} = {}) {
            required();
            need('messages');
            if (!Number.isSafeInteger(Number(peerId))) throw httpError(400, 'peerId — число.');
            const r = await call('messages.getHistory', {peer_id: Number(peerId), offset: Number(offset) || 0, count: Math.min(Math.max(Number(count) || 50, 1), 200), extended: 1});
            return {
                peerId: Number(peerId), total: r.count, order: 'newest_first',
                messages: (r.items || []).map(m => ({id: m.id, fromId: m.from_id, date: m.date, text: m.text, out: m.out === 1, attachments: (m.attachments || []).map(a => a.type)}))
            };
        },

        events({after = 0, types} = {}) {
            const wanted = typeof types === 'string' && types ? types.split(',') : null;
            return state.events.filter(e => e.at > Number(after || 0) && (!wanted || wanted.includes(e.type))).slice(-500);
        },

        photos: () => [...state.photos].reverse(),
        addPhoto: input => addPhoto(input || {}),
        removePhoto(id) {
            const before = state.photos.length;
            state.photos = state.photos.filter(p => p.id !== id);
            if (state.photos.length === before) throw httpError(404, 'Фото нет в библиотеке.');
            persist();
        },

        // Байты картинки из библиотеки — для превью в интерфейсе и чтобы агент мог посмотреть фото.
        async photoBytes(id) {
            const photo = state.photos.find(p => p.id === id);
            if (!photo?.url) throw httpError(404, 'Картинки нет или VK не прислал её адрес (фото добавлено ссылкой).');
            const url = new URL(photo.url);
            if (url.protocol !== 'https:' || !VK_MEDIA_HOST.test(url.hostname)) throw httpError(400, 'Неожиданный адрес картинки.');
            const response = await fetchImpl(url, {signal: AbortSignal.timeout(30000)});
            if (!response.ok) throw httpError(502, 'VK не отдал картинку: HTTP ' + response.status);
            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.length > 15 * 1024 * 1024) throw httpError(413, 'Картинка больше 15 МБ.');
            return {bytes, type: response.headers.get('content-type')?.startsWith('image/') ? response.headers.get('content-type') : 'image/jpeg'};
        },
        handle
    };
    return service;
}
