import {Api} from 'telegram/tl/index.js';

// Реакция для messages.sendReaction: эмодзи строкой или {customEmojiId} (кастомные — только с Premium).
// Пустой список снимает свои реакции.
export function reactionInput(list) {
    if (!Array.isArray(list) || list.length > 3) throw new Error('reactions: список до 3 реакций, [] — снять свои.');
    return list.map(r => {
        if (typeof r === 'string' && r.trim() && r.length <= 16) return new Api.ReactionEmoji({emoticon: r.trim()});
        if (/^[1-9][0-9]{0,19}$/.test(String(r?.customEmojiId ?? ''))) return new Api.ReactionCustomEmoji({documentId: BigInt(r.customEmojiId)});
        throw new Error('Реакция: эмодзи строкой ("👍") или {"customEmojiId":"ID"}.');
    });
}

const reactionKey = r => r?.className === 'ReactionEmoji' ? {emoji: r.emoticon}
    : r?.className === 'ReactionCustomEmoji' ? {customEmojiId: r.documentId.toString()}
        : {paid: true};

// Сводка реакций сообщения: [{emoji | customEmojiId | paid, count, mine}]. mine — поставлена этим аккаунтом.
export function reactionsOf(reactions) {
    return (reactions?.results || []).map(c => ({...reactionKey(c.reaction), count: c.count, mine: c.chosenOrder != null}));
}
