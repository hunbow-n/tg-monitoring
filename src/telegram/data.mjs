import {reactionsOf} from './reactions.mjs';
import {formattingOf, toMarkdown} from './markdown.mjs';

export function topicIdOf(message, forum) {
    if (!forum) return null;
    if (message.action?.className === 'MessageActionTopicCreate') return message.id;
    const reply = message.replyTo;
    if (reply?.forumTopic) return reply.replyToTopId || reply.replyToMsgId || 1;
    return 1;
}

export function senderNameOf(message) {
    const s = message.sender;
    if (!s) return message.postAuthor || null;
    if (s.title) return s.title;
    const name = [s.firstName, s.lastName].filter(Boolean).join(' ');
    return name || (s.username ? '@' + s.username : null);
}

// Превью для интерфейса: только уменьшенные копии, оригиналы не скачиваются.
const thumbOf = (sizes = []) => ['x', 'm', 'y', 's'].find(t => (sizes ?? []).some(s => s.type === t)) || null;

export function mediaThumb(media) {
    const c = media?.className;
    if (c === 'MessageMediaPhoto') return thumbOf(media.photo?.sizes);
    if (c === 'MessageMediaDocument') return thumbOf(media.document?.thumbs);
    if (c === 'MessageMediaWebPage') {
        const w = media.webpage;
        return w?.document ? thumbOf(w.document.thumbs) : thumbOf(w?.photo?.sizes);
    }
    return null;
}

// Картинка для агента: фото и картинку-файл (до 20 МБ) целиком, у остального — превью. null — показать нечего.
export function mediaPhoto(media) {
    const d = media?.className === 'MessageMediaDocument' && media.document;
    if (media?.className === 'MessageMediaPhoto' && media.photo?.sizes?.length) return {full: true};
    if (d && /^image\/(jpeg|png|webp)$/.test(d.mimeType) && Number(d.size?.toString?.() ?? d.size) <= 20 * 1048576) return {full: true};
    const thumb = mediaThumb(media);
    return thumb ? {thumb} : null;
}

export const imageType = b => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' ? 'image/webp'
    : b[0] === 0x89 && b.subarray(1, 4).toString() === 'PNG' ? 'image/png' : 'image/jpeg';

const fmtSize = n => n >= 1048576 ? `${(n / 1048576).toFixed(1).replace('.', ',')} МБ` : `${Math.max(1, Math.round(n / 1024))} КБ`;
const fmtDuration = sec => {
    const s = Math.round(sec || 0);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const textOf = v => typeof v === 'string' ? v : v?.text || '';

// Описание вложения по метаданным сообщения — без скачивания файла.
export function mediaInfo(media) {
    if (!media) return null;
    const c = media.className,
        info = (kind, label, extra = {}) => ({kind, label, thumb: !!mediaThumb(media), ...extra});
    if (c === 'MessageMediaPhoto') return info('photo', 'фото');
    if (c === 'MessageMediaDocument') {
        const d = media.document || {}, attr = name => (d.attributes || []).find(a => a.className === name);
        const name = attr('DocumentAttributeFilename')?.fileName || null,
            size = Number(d.size?.toString?.() ?? d.size ?? 0);
        const video = attr('DocumentAttributeVideo'), audio = attr('DocumentAttributeAudio'),
            sticker = attr('DocumentAttributeSticker');
        if (sticker) return info('sticker', `стикер ${sticker.alt || ''}`.trim());
        if (attr('DocumentAttributeAnimated')) return info('gif', 'GIF-анимация');
        if (audio?.voice) return info('voice', `голосовое, ${fmtDuration(audio.duration)}`);
        if (video?.roundMessage) return info('round', `видеосообщение, ${fmtDuration(video.duration)}`);
        if (video) return info('video', `видео, ${fmtDuration(video.duration)}`);
        if (audio) return info('audio', `аудио: ${[audio.performer, audio.title].filter(Boolean).join(' — ') || name || 'без названия'}, ${fmtDuration(audio.duration)}`);
        return info('file', `файл: ${name || d.mimeType || 'без имени'}${size ? `, ${fmtSize(size)}` : ''}`, {
            fileName: name,
            size
        });
    }
    if (c === 'MessageMediaWebPage') {
        const w = media.webpage || {}, title = [w.siteName, w.title].filter(Boolean).join(' · ');
        if (!title && !w.description) return null;
        return info('link', `ссылка: ${title || w.url}${w.description ? ` — ${w.description.slice(0, 300)}` : ''}`, {url: w.url || null});
    }
    if (c === 'MessageMediaPoll') {
        const p = media.poll || {};
        return info('poll', `опрос: ${textOf(p.question)} — ${(p.answers || []).map(a => textOf(a.text)).join(' / ')}`);
    }
    if (c === 'MessageMediaVenue') return info('geo', `место: ${[media.title, media.address].filter(Boolean).join(', ')}`);
    if (c === 'MessageMediaGeo' || c === 'MessageMediaGeoLive') return info('geo', 'геопозиция');
    if (c === 'MessageMediaContact') return info('contact', `контакт: ${[media.firstName, media.lastName].filter(Boolean).join(' ')}`);
    if (c === 'MessageMediaDice') return info('dice', `${media.emoticon || 'кубик'} ${media.value ?? ''}`.trim());
    return info('other', 'вложение');
}

export function messageRecord(message, group, topics = new Map()) {
    const topicId = topicIdOf(message, !!group.entity?.forum);
    const channelId = group.entity?.className === 'Channel' ? group.entity.id.toString() : null;
    const inTopic = topicId !== null && topicId !== 1;
    return {
        id: message.id,
        groupId: group.id.toString(),
        groupTitle: group.title,
        date: message.date,
        text: message.message || '',
        // Только у сообщений с форматированием; null — без потерь в Markdown не выражается.
        ...(formattingOf(message.entities).length ? {markdown: toMarkdown(message.message || '', message.entities)} : {}),
        senderId: message.senderId?.toString() || null,
        senderName: senderNameOf(message),
        senderUsername: message.sender?.username || null,
        topicId,
        topicTitle: topicId === null ? null : topics.get(topicId) || (topicId === 1 ? 'Общая' : `Топик ${topicId}`),
        replyToMessageId: message.replyTo?.replyToMsgId || null,
        // Пересланные Telegram править не даёт.
        forwarded: !!message.fwdFrom,
        reactions: reactionsOf(message.reactions),
        link: channelId ? `https://t.me/c/${channelId}/${inTopic ? topicId + '/' : ''}${message.id}` : null,
        hasMedia: !!message.media,
        media: mediaInfo(message.media),
    };
}

const queryNumber = query => (key, fallback, min, max) => {
    const n = query[key] === undefined || query[key] === '' ? fallback : Number(query[key]);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Параметр ${key}: целое число от ${min} до ${max} (INVALID_${key.toUpperCase()}).`);
    return n;
};

export function pageParams(query) {
    const number = queryNumber(query);
    return {
        limit: number('limit', 50, 1, 100),
        before: number('before', 0, 0, 2147483647),
        topicId: number('topicId', 0, 0, 2147483647)
    };
}

// Параметры выгрузки истории: с какого сообщения / с какого момента, сколько максимум.
export function historyParams(query) {
    const number = queryNumber(query);
    const p = {
        afterId: number('afterId', 0, 0, 2147483647),
        since: number('since', 0, 0, 4102444800),
        hours: number('hours', 0, 0, 24 * 90),
        max: number('max', 500, 1, 3000),
        topicId: number('topicId', 0, 0, 2147483647),
    };
    if (!p.since && p.hours) p.since = Math.floor(Date.now() / 1000) - p.hours * 3600;
    if (!p.afterId && !p.since) p.since = Math.floor(Date.now() / 1000) - 24 * 3600;
    return p;
}
