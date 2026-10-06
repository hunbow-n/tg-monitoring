import {CustomFile} from 'telegram/client/uploads.js';
import {parseMarkdown} from './markdown.mjs';

function threadOptions(record) {
    const replyTo = record.replyToMessageId || (record.topicId > 1 ? record.topicId : undefined);
    const topMsgId = record.topicId > 1 ? record.topicId : undefined;
    return {...(replyTo ? {replyTo} : {}), ...(topMsgId ? {topMsgId} : {})};
}

export function sendOutgoing(client, entity, record) {
    const thread = threadOptions(record);
    const formatted = record.format === 'markdown' ? parseMarkdown(record.text) : null;
    const formatting = formatted ? {formattingEntities: formatted.entities} : {};
    const text = formatted?.message ?? record.text;
    if (record.photoBytes) return client.sendFile(entity, {
        file: new CustomFile('photo' + (record.photoName || '.png'), record.photoBytes.length, '', record.photoBytes),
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
