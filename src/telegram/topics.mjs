// Проверка входа для управления топиками форума. Сами вызовы Telegram — в server.mjs.
const bad = message => {
    throw new Error(message);
};

function title(value) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) bad('Название топика: от 1 до 128 символов.');
    return value.trim();
}

export function topicId(value) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id < 1) bad('Некорректный ID топика.');
    return id;
}

export function topicCreate(body = {}) {
    return {title: title(body.title)};
}

export function topicEdit(body = {}) {
    const out = {};
    if (body.title !== undefined) out.title = title(body.title);
    for (const key of ['closed', 'hidden', 'pinned']) if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean') bad(key + ': true или false.');
        out[key] = body[key];
    }
    if (!Object.keys(out).length) bad('Укажите title, closed, hidden или pinned.');
    return out;
}

export function topicMove(body = {}) {
    const ids = body.messageIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => !Number.isSafeInteger(id) || id < 1)) bad('messageIds: от 1 до 100 ID сообщений.');
    if (body.deleteOriginals !== undefined && typeof body.deleteOriginals !== 'boolean') bad('deleteOriginals: true или false.');
    // По возрастанию: в новом топике сообщения встанут в исходном порядке.
    return {messageIds: [...new Set(ids)].sort((a, b) => a - b), deleteOriginals: body.deleteOriginals === true};
}
