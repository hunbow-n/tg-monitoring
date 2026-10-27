import {VK_API_VERSION} from './api.mjs';

// События, которые включаем в Bots Long Poll: переписка, комментарии и посты.
// photo_new — новое фото в альбоме сообщества: так библиотека картинок пополняется без загрузки через API.
export const LONG_POLL_EVENTS = ['message_new', 'message_reply', 'message_edit', 'message_allow', 'message_deny',
    'wall_post_new', 'wall_reply_new', 'wall_reply_edit', 'wall_reply_delete', 'photo_new', 'group_join', 'group_leave'];

// Самый крупный вариант фото: orig_photo в 5.199, иначе максимальный по ширине из sizes.
export function largestPhoto(photo = {}) {
    if (photo.orig_photo?.url) return {url: photo.orig_photo.url, width: photo.orig_photo.width, height: photo.orig_photo.height};
    const best = [...(photo.sizes || [])].sort((a, b) => (b.width || 0) - (a.width || 0))[0];
    return best ? {url: best.url, width: best.width, height: best.height} : {url: null};
}

// Включает Long Poll в настройках сообщества (нужно право «управление»).
export async function enableLongPoll(vk, {groupId, token}) {
    await vk.call('groups.setLongPollSettings', {
        group_id: groupId, enabled: 1, api_version: VK_API_VERSION,
        ...Object.fromEntries(LONG_POLL_EVENTS.map(e => [e, 1]))
    }, {token});
}

// Один цикл ожидания событий. Возвращает новое состояние подключения и пришедшие события.
export async function pollOnce(vk, {groupId, token, server, fetchImpl = globalThis.fetch, wait = 25}) {
    let current = server;
    if (!current) current = await vk.call('groups.getLongPollServer', {group_id: groupId}, {token});
    const url = new URL(current.server);
    if (url.protocol !== 'https:' || !/(^|\.)(vk\.com|vk\.ru)$/.test(url.hostname)) throw new Error('VK вернул неожиданный адрес Long Poll.');
    url.search = new URLSearchParams({act: 'a_check', key: current.key, ts: current.ts, wait: String(wait)}).toString();
    const response = await fetchImpl(url, {signal: AbortSignal.timeout((wait + 15) * 1000)});
    if (!response.ok) throw new Error('VK Long Poll: HTTP ' + response.status);
    const data = await response.json();
    // failed=1 — история устарела, продолжаем с новым ts; 2 и 3 — нужен новый ключ сервера.
    if (data.failed === 1) return {server: {...current, ts: data.ts}, updates: []};
    if (data.failed) return {server: null, updates: []};
    return {server: {...current, ts: data.ts}, updates: data.updates || []};
}

// Короткая запись события для журнала: без лишних вложенных данных VK.
export function eventRecord(groupId, update, at = Date.now()) {
    const o = update.object || {}, m = o.message || o;
    const base = {id: update.event_id || `${update.type}:${at}:${Math.random().toString(36).slice(2)}`, groupId, type: update.type, at};
    if (update.type.startsWith('message_')) return {
        ...base, peerId: m.peer_id ?? o.user_id, fromId: m.from_id ?? o.user_id, messageId: m.id, conversationMessageId: m.conversation_message_id,
        text: m.text ?? '', date: m.date, attachments: (m.attachments || []).map(a => a.type), outgoing: m.out === 1 || update.type === 'message_reply'
    };
    if (update.type.startsWith('wall_reply_')) return {
        ...base, postId: o.post_id, commentId: o.id, fromId: o.from_id ?? o.deleter_id, text: o.text ?? '', date: o.date,
        replyToComment: o.reply_to_comment, attachments: (o.attachments || []).map(a => a.type)
    };
    if (update.type === 'wall_post_new') return {...base, postId: o.id, fromId: o.from_id, text: o.text ?? '', date: o.date, postType: o.post_type};
    if (update.type === 'photo_new') return {
        ...base, photoId: `photo${o.owner_id}_${o.id}`, ownerId: o.owner_id, albumId: o.album_id, text: o.text ?? '', date: o.date, ...largestPhoto(o)
    };
    return {...base, userId: o.user_id};
}
