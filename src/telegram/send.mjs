import {Api} from 'telegram';
import {CustomFile} from 'telegram/client/uploads.js';
import {parseMarkdown} from './markdown.mjs';

function threadOptions(record) {
    const replyTo = record.replyToMessageId || (record.topicId > 1 ? record.topicId : undefined);
    const topMsgId = record.topicId > 1 ? record.topicId : undefined;
    return {...(replyTo ? {replyTo} : {}), ...(topMsgId ? {topMsgId} : {})};
}

function formatted(record) {
    const parsed = record.format === 'markdown' ? parseMarkdown(record.text) : null;
    return {text: parsed?.message ?? record.text, formatting: parsed ? {formattingEntities: parsed.entities} : {}};
}

export function sendOutgoing(client, entity, record) {
    const thread = {...threadOptions(record), ...(record.sendAsSelf ? {sendAs: new Api.InputPeerSelf()} : {})};
    const {text, formatting} = formatted(record);
    if (record.photoBytes) return client.sendFile(entity, {
        file: new CustomFile('photo' + (record.photoName || '.png'), record.photoBytes.length, '', record.photoBytes),
        caption: text,
        parseMode: false, ...formatting, ...thread
    });
    if (record.documentPath) return client.sendFile(entity, {
        file: record.documentPath,
        forceDocument: true,
        caption: text,
        parseMode: false, ...formatting, ...thread
    });
    if (record.photoPath) return client.sendFile(entity, {
        file: record.photoPath,
        caption: text,
        parseMode: false, ...formatting, ...thread
    });
    return client.sendMessage(entity, {message: text, parseMode: false, linkPreview: false, ...formatting, ...thread});
}

// Меняет текст или подпись к фото уже доставленного сообщения.
export function editOutgoing(client, entity, messageId, edit) {
    const {text, formatting} = edit.entities ? {text: edit.text, formatting: {formattingEntities: edit.entities}} : formatted(edit);
    return client.editMessage(entity, {message: messageId, text, parseMode: false, linkPreview: !!edit.linkPreview, ...formatting});
}

// Копия TL-сущности с новыми границами: класс и прочие поля (url, documentId, userId) сохраняются.
const moved = (entity, offset, length) => Object.assign(Object.create(Object.getPrototypeOf(entity)), entity, {offset, length});

// Точечная замена фрагментов: всё оформление оригинала, включая кастомные эмодзи и упоминания
// по ID, сдвигается вместе с текстом. Фрагмент должен встречаться ровно один раз.
export function replaceInMessage(text, entities, replacements) {
    if (!Array.isArray(replacements) || !replacements.length || replacements.length > 50) throw new Error('replace: от 1 до 50 замен {find, with}.');
    let out = text, list = [...(entities || [])];
    for (const r of replacements) {
        if (typeof r?.find !== 'string' || !r.find || typeof r.with !== 'string') throw new Error('Каждая замена: {"find":"непустой фрагмент","with":"новый текст"}.');
        const quote = '«' + r.find.slice(0, 40) + '»', s = out.indexOf(r.find), e = s + r.find.length,
            delta = r.with.length - r.find.length;
        if (s < 0) throw new Error('Фрагмент не найден: ' + quote + '.');
        if (out.indexOf(r.find, s + 1) >= 0) throw new Error('Фрагмент ' + quote + ' встречается несколько раз — расширьте его.');
        list = list.flatMap(en => {
            const end = en.offset + en.length;
            if (end <= s) return [en];
            if (en.offset >= e) return [moved(en, en.offset + delta, en.length)];
            // Замена внутри оформления: жирный, ссылка или упоминание растягиваются на новый текст.
            if (en.offset <= s && end >= e && en.className !== 'MessageEntityCustomEmoji') return [moved(en, en.offset, en.length + delta)];
            // Оформление внутри заменяемого куска молча не теряем: только явное удаление (with: "").
            if (en.offset >= s && end <= e && !r.with) return [];
            throw new Error('Замена ' + quote + ' задевает оформление (ссылку, жирный и т.п.) — замените текст внутри него или удалите фрагмент целиком (with: "").');
        }).filter(en => en.length > 0);
        out = out.slice(0, s) + r.with + out.slice(e);
    }
    if (!out.trim() || out.length > 4096) throw new Error('Текст после замен: от 1 до 4096 символов.');
    return {text: out, entities: list};
}
