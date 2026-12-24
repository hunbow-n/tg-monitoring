import {randomUUID} from 'node:crypto';
import {lstatSync, realpathSync} from 'node:fs';
import path from 'node:path';

const integer = (value, min, max, label) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Некорректное значение: ${label}.`);
    return n;
};

export function validateAction(input = {}, previous, now = Date.now()) {
    const mode = input.mode || 'none';
    if (!['none', 'dm', 'reply', 'notify'].includes(mode)) throw new Error('Неизвестное действие правила.');
    if (mode === 'none') return {mode};
    const text = validateText(input.text || (mode === 'notify' ? 'AIANT: новая находка' : ''));
    const action = {
        mode, text, maxPerRun: integer(input.maxPerRun ?? 3, 1, 20, 'лимит за запуск'),
        cooldownHours: integer(input.cooldownHours ?? 720, 1, 8760, 'пауза для одного адресата'),
        minImportance: input.minImportance || 'high', ...(mode === 'notify' ? {
            recipient: validateSend({
                recipient: input.recipient || 'me',
                text: 'x',
                idempotencyKey: 'validate'
            }).recipient,
            personalize: input.personalize === true,
            contactText: input.contactText ? validateText(input.contactText) : '',
            contactCriteria: input.contactText ? validateText(input.contactCriteria) : ''
        } : {})
    };
    if (!['high', 'medium', 'low'].includes(action.minImportance)) throw new Error('Неизвестная важность.');
    // Re-enabling or changing outbound instructions starts a new time boundary. Never trust caller's timestamp.
    const unchanged = previous && Object.keys(action).every(k => action[k] === previous[k]);
    return {...action, enabledAt: unchanged ? previous.enabledAt : now};
}

export function validateText(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 4096) throw new Error('Текст: от 1 до 4096 символов.');
    return text.trim();
}

function validatePhotoPath(value, mediaValidator) {
    if (value == null || value === '') return undefined;
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('Путь к фото должен быть абсолютным.');
    let stat;
    try {
        stat = lstatSync(value);
    } catch (e) {
        if (e.code === 'ENOENT') throw new Error('Файл фото не найден.');
        throw e;
    }
    if (stat.isSymbolicLink()) throw new Error('Файл фото не должен быть символической ссылкой.');
    if (!stat.isFile()) throw new Error('Путь к фото должен указывать на файл.');
    const media = process.env.MONITOR_MEDIA_DIR,
        relative = media ? path.relative(realpathSync(media), realpathSync(value)) : '..';
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Фото должно лежать в папке private/media программы.');
    if (!['.jpg', '.jpeg', '.png', '.webp'].includes(path.extname(value).toLowerCase())) throw new Error('Фото должно быть JPEG, PNG или WebP.');
    if (mediaValidator) {
        mediaValidator(value);
        return value;
    }
    if (!stat.size || stat.size > 20 * 1024 * 1024) throw new Error('Размер фото должен быть от 1 байта до 20 МБ.');
    return value;
}

export const DOCUMENT_EXTENSIONS = ['.pdf', '.html', '.htm', '.md', '.txt', '.csv', '.doc', '.docx', '.xls', '.xlsx', '.pptx', '.zip'];

// Документ уходит файлом как есть (без сжатия). Те же границы, что у фото: только из private/media.
function validateDocumentPath(value) {
    if (value == null || value === '') return undefined;
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('Путь к документу должен быть абсолютным.');
    let stat;
    try {
        stat = lstatSync(value);
    } catch (e) {
        if (e.code === 'ENOENT') throw new Error('Файл документа не найден.');
        throw e;
    }
    if (stat.isSymbolicLink()) throw new Error('Документ не должен быть символической ссылкой.');
    if (!stat.isFile()) throw new Error('Путь к документу должен указывать на файл.');
    const media = process.env.MONITOR_MEDIA_DIR,
        relative = media ? path.relative(realpathSync(media), realpathSync(value)) : '..';
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Документ должен лежать в папке private/media программы.');
    if (!DOCUMENT_EXTENSIONS.includes(path.extname(value).toLowerCase())) throw new Error('Тип документа не поддерживается: ' + DOCUMENT_EXTENSIONS.join(', ') + '.');
    if (!stat.size || stat.size > 50 * 1024 * 1024) throw new Error('Размер документа должен быть от 1 байта до 50 МБ.');
    return value;
}

// Single canonical form for queued recipients and agent recipient allow-lists.
export const recipientKey = value => (typeof value === 'string' ? value.trim() : '')
    .replace(/^@?https?:\/\/(?:www\.)?t\.me\//i, '').replace(/^@?t\.me\//i, '').replace(/^@/, '').toLowerCase();

export function validateSend(input, now = Date.now(), mediaValidator) {
    const text = validateText(input.text);
    const photoPath = validatePhotoPath(input.photoPath, mediaValidator);
    const documentPath = validateDocumentPath(input.documentPath);
    if (photoPath && documentPath) throw new Error('Укажите photoPath или documentPath, не оба сразу.');
    if (input.format != null && input.format !== 'markdown') throw new Error('Неизвестный формат текста.');
    const recipient = recipientKey(input.recipient);
    if (recipient !== 'me' && !/^(?:[a-zA-Z][a-zA-Z0-9_]{3,31}|-?[1-9][0-9]{0,19})$/.test(recipient)) throw new Error('Адресат: @username, ссылка t.me/username или Telegram ID.');
    const idempotencyKey = input.idempotencyKey;
    if (typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9:._-]{1,160}$/.test(idempotencyKey)) throw new Error('Нужен idempotencyKey: 1–160 латинских букв, цифр или :._-');
    const sendAt = input.sendAt == null ? now : typeof input.sendAt === 'number' ? input.sendAt : Date.parse(input.sendAt);
    if (!Number.isSafeInteger(sendAt) || sendAt < 0 || sendAt > now + 366 * 86400000) throw new Error('sendAt: дата ISO или Unix ms, не позднее года вперёд.');
    return {
        recipient,
        text,
        idempotencyKey,
        sendAt, ...(photoPath ? {photoPath} : {}), ...(documentPath ? {documentPath} : {}), ...(input.format ? {format: input.format} : {}),
        topicId: integer(input.topicId ?? 0, 0, 2147483647, 'топик'),
        replyToMessageId: integer(input.replyToMessageId ?? 0, 0, 2147483647, 'ответ на сообщение')
    };
}

// Тот же idempotencyKey с другим содержимым — ошибка, а не повтор.
export const conflicts = (existing, value, input) =>
    ['recipient', 'text', 'photoPath', 'documentPath', 'format', 'topicId', 'replyToMessageId'].some(k => existing[k] !== value[k]) ||
    (input.sendAt != null && existing.sendAt !== value.sendAt);

export function createOutbox({
                                 records, persist, resolve, deliver, canSend = async () => {
    }, now = Date.now, mediaValidator, onApproval = () => {}, onPreDeliveryFailure = () => {}, log = () => {
    }
                             }) {
    // A process may die after Telegram accepted the send but before local persistence.
    for (const r of records) if (r.status === 'sending') {
        r.status = 'unknown';
        r.error = r.deletion ? 'Процесс остановился во время удаления. Проверьте результат в Telegram.'
            : 'Процесс остановился во время отправки. Проверьте Telegram; автоматического повтора нет.';
    }
    persist();
    let working = false, nextSendAt = 0;

    function enqueue(input, metadata = {}) {
        const value = validateSend(input, now(), mediaValidator);
        const existing = records.find(r => r.idempotencyKey === value.idempotencyKey);
        if (existing) {
            if (conflicts(existing, value, input) || ['commentChannelId', 'commentPostId', 'commentRootMessageId', 'sendAsSelf'].some(k => existing[k] !== metadata[k])) throw new Error('Этот idempotencyKey уже использован для другого сообщения.');
            return existing;
        }
        return append({...value, ...metadata});
    }

    function append(input) {
        const record = {...input, id: randomUUID(),
            status: input.approvalExpiresAt ? 'awaiting_approval' : 'pending', createdAt: now()};
        records.push(record);
        persist();
        return record;
    }

    function enqueueDeletion(input) {
        const existing = records.find(r => r.originAgentId === input.originAgentId && r.accountId === input.accountId &&
            r.deletion && JSON.stringify(r.deletion) === JSON.stringify(input.deletion) &&
            ['awaiting_approval', 'pending', 'sending', 'unknown'].includes(r.status));
        return existing || append({...input, sendAt: now()});
    }

    function cancel(id) {
        const record = records.find(r => r.id === id);
        if (!record) throw new Error('Сообщение не найдено.');
        if (record.status !== 'pending') throw new Error('Отменить можно только ожидающее сообщение.');
        record.status = 'cancelled';
        record.completedAt = now();
        persist();
        return record;
    }

    function settleApproval(record, decision) {
        const at = now();
        Object.assign(record, {
            approvalDecision: decision, approvalDecidedAt: at,
            status: decision === 'approved' ? 'pending' : 'cancelled'
        });
        if (decision !== 'approved') record.completedAt = at;
        persist();
        onApproval(record);
    }

    function expireApprovals() {
        for (const record of records) {
            if (record.status === 'awaiting_approval' && record.approvalExpiresAt <= now()) settleApproval(record, 'expired');
        }
    }

    function decideApproval(id, approved, authorize = () => {}) {
        const record = records.find(r => r.id === id);
        if (!record || record.status !== 'awaiting_approval') throw Object.assign(new Error('Запрос больше не ожидает решения.'), {httpStatus: 409});
        if (record.approvalExpiresAt <= now()) {
            settleApproval(record, 'expired');
            throw Object.assign(new Error('Срок подтверждения истёк.'), {httpStatus: 409});
        }
        if (approved) authorize(record);
        settleApproval(record, approved ? 'approved' : 'rejected');
        return record;
    }

    async function tick() {
        if (working || now() < nextSendAt) return;
        const record = records.find(r => r.status === 'pending' && r.sendAt <= now());
        if (!record) return;
        working = true;
        try {
            // Validation/recipient lookup failures are known not to have sent anything.
            await canSend(record);
            const peer = await resolve(record);
            // A cancellation can arrive while the peer lookup is in flight.
            if (record.status !== 'pending') return;
            await canSend(record);
            if (record.status !== 'pending') return;
            record.status = 'sending';
            record.startedAt = now();
            persist();
            try {
                const result = await deliver(record, peer);
                record.status = 'sent';
                record.messageId = result.id;
                record.telegramDate = result.date;
                if (result.outcome) record.outcome = result.outcome;
                record.completedAt = now();
                record.link = result.link || null;
                persist();
            } catch (e) {
                // Explicit Telegram RPC rejection means no send; transport failures are ambiguous.
                record.status = e.errorMessage ? 'failed' : 'unknown';
                record.error = String(e.errorMessage || e.message || 'SEND_FAILED').slice(0, 300);
                record.completedAt = now();
                persist();
                if (e.seconds) nextSendAt = Math.max(nextSendAt, now() + Number(e.seconds) * 1000);
                log('outbox ' + record.id + ' ' + record.status, e);
            }
        } catch (e) {
            if (record.status === 'pending') {
                record.status = 'failed';
                record.error = String(e.message).slice(0, 300);
                record.completedAt = now();
                persist();
                onPreDeliveryFailure(record);
                log('outbox ' + record.id + ' failed', e);
            }
        } finally {
            working = false;
            nextSendAt = Math.max(nextSendAt, now() + 3000);
        }
    }

    return {enqueue, enqueueDeletion, cancel, tick, decideApproval, expireApprovals};
}

export function actionCandidates({action, findings, messages, afterId = 0, since = 0, selfId, now = Date.now()}) {
    if (!action || action.mode === 'none') return [];
    const rank = {low: 1, medium: 2, high: 3}, byId = new Map(messages.map(m => [m.id, m]));
    const seen = new Set(), result = [];
    for (const f of findings) {
        if ((rank[f.importance] || 0) < rank[action.minImportance]) continue;
        // One recipient per finding: the agent/model must identify the actual request first.
        const m = byId.get(f.messages?.[0]?.id);
        if (!m || seen.has(m.id) || m.id <= afterId || m.date < since || (action.mode !== 'notify' && m.date * 1000 <= action.enabledAt) || m.date * 1000 > now + 60000) continue;
        if (m.out || m.senderId === selfId || !m.senderId || m.senderBot || m.senderIsUser !== true) continue;
        seen.add(m.id);
        result.push(m);
    }
    return result;
}
