import {getPeerId} from 'telegram/Utils.js';
import {Api} from 'telegram';

const USERNAME = /^[a-zA-Z][a-zA-Z0-9_]{3,31}$/;
const ID = /^-?[1-9][0-9]{0,19}$/;

// Строка от пользователя → что искать: me, username, id (помеченный или голый), phone, invite.
export function parsePeerInput(raw) {
    let s = String(raw ?? '').trim();
    if (!s) throw new Error('Пустая строка.');
    if (/^(me|self)$/i.test(s)) return {kind: 'me'};
    if (/^\+?[0-9][0-9 ()-]{6,}$/.test(s) && /^\+|[ ()-]/.test(s)) return {kind: 'phone', value: s.replace(/\D/g, '')};
    if (ID.test(s)) return {kind: 'id', value: s};
    if (USERNAME.test(s.replace(/^@/, ''))) return {kind: 'username', value: s.replace(/^@/, '').toLowerCase()};

    if (/^tg:/i.test(s)) {
        const url = new URL(s.replace(/^tg:\/*/i, 'tg://'));
        const p = url.searchParams, host = url.hostname.toLowerCase();
        if (host === 'user' && ID.test(p.get('id') || '')) return {kind: 'id', value: p.get('id')};
        if (host === 'resolve' && USERNAME.test(p.get('domain') || '')) return {kind: 'username', value: p.get('domain').toLowerCase()};
        if (host === 'join' && p.get('invite')) return {kind: 'invite', value: p.get('invite')};
        throw new Error('Неизвестная ссылка tg://.');
    }

    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    let url;
    try {
        url = new URL(s);
    } catch {
        throw new Error('Не похоже на username, ссылку, телефон или ID.');
    }
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    // web.telegram.org/a/#-1001234567890, /k/#@username
    if (host === 'web.telegram.org') return parsePeerInput(decodeURIComponent(url.hash.slice(1)).split(/[_?]/)[0]);
    if (!['t.me', 'telegram.me', 'telegram.dog'].includes(host)) throw new Error('Поддерживаются ссылки t.me, telegram.me и web.telegram.org.');
    const [first = '', second = ''] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (/^[+ ]/.test(first)) return {kind: 'invite', value: first.slice(1)};
    if (first === 'joinchat' && second) return {kind: 'invite', value: second};
    // t.me/c/1234567890/55 — приватный канал/супергруппа: id без префикса -100.
    if (first === 'c' && /^[1-9][0-9]*$/.test(second)) return {kind: 'id', value: '-100' + second};
    if (first === 's' && USERNAME.test(second)) return {kind: 'username', value: second.toLowerCase()};
    if (USERNAME.test(first)) return {kind: 'username', value: first.toLowerCase()};
    throw new Error('Не удалось разобрать ссылку.');
}

const typeOf = e => e.className === 'User' ? (e.bot ? 'bot' : 'user')
    : e.className === 'Channel' ? (e.forum ? 'forum' : e.megagroup || e.gigagroup ? 'supergroup' : 'channel')
        : 'group';

export const describePeer = entity => ({
    chatId: getPeerId(entity).toString(),
    type: typeOf(entity),
    title: entity.className === 'User' ? [entity.firstName, entity.lastName].filter(Boolean).join(' ') || (entity.deleted ? 'Удалённый аккаунт' : '') : entity.title || '',
    username: entity.username || entity.usernames?.find(u => u.active)?.username || '',
});

// Ссылка «Открыть в Telegram». У приватного канала/супергруппы ссылка есть только на сообщение:
// lastMessageId из диалогов открывает чат внизу, без него — с первого сообщения. У обычной группы без username ссылки нет.
export function peerLink({chatId, type, username}, lastMessageId) {
    if (username) return 'https://t.me/' + username;
    if (type === 'user' || type === 'bot') return 'tg://user?id=' + chatId;
    if (chatId.startsWith('-100')) return `https://t.me/c/${chatId.slice(4)}/${lastMessageId || 1}`;
    return null;
}

// loadDialogs подтягивает диалоги в кэш клиента: по голому ID Telegram находит только знакомых аккаунту.
// phone:false — для агентов: связка «телефон → аккаунт» остаётся у владельца.
export async function resolvePeer(client, raw, loadDialogs = async () => {
}, {phone = true} = {}) {
    const input = parsePeerInput(raw);
    if (input.kind === 'phone' && !phone) throw new Error('Поиск по телефону доступен только владельцу.');
    if (input.kind === 'me') return describePeer(await client.getMe());
    if (input.kind === 'username') return describePeer(await client.getEntity(input.value));
    if (input.kind === 'phone') {
        const {peer, users} = await client.invoke(new Api.contacts.ResolvePhone({phone: input.value}));
        return describePeer(users.find(u => getPeerId(u) === getPeerId(peer)) || users[0]);
    }
    if (input.kind === 'invite') {
        const invite = await client.invoke(new Api.messages.CheckChatInvite({hash: input.value}));
        if (invite.chat) return describePeer(invite.chat);
        throw new Error(`Аккаунт не состоит в «${invite.title}» (${invite.participantsCount} участников): по инвайту ID не получить, пока не вступите.`);
    }
    // Голое положительное число может быть и пользователем, и каналом без -100, и обычной группой без минуса.
    const candidates = input.value.startsWith('-') ? [input.value] : [input.value, '-100' + input.value, '-' + input.value];
    for (const attempt of [0, 1]) {
        for (const id of candidates) {
            try {
                return describePeer(await client.getEntity(id));
            } catch (e) {
                if (e.seconds) throw e; // FLOOD_WAIT — не долбим Telegram остальными вариантами
            }
        }
        if (!attempt) await loadDialogs();
    }
    throw new Error('Чат с таким ID не встречался аккаунту: Telegram отдаёт данные по ID только знакомых чатов и людей. Попробуйте username или ссылку.');
}
