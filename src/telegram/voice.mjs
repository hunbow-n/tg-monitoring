import {Api} from 'telegram';
import {getPeerId} from 'telegram/Utils.js';

const MAX_BYTES = 20 * 1024 * 1024;
const CACHE_MS = 15 * 60 * 1000;
const PENDING_MS = 30 * 1000;
const error = (message, httpStatus = 400) => Object.assign(new Error(message), {httpStatus});
const messageId = value => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) throw error('INVALID_MESSAGE_ID');
    return id;
};
const resultOf = r => ({
    status: r.pending ? 'pending' : 'done', text: r.text || '', transcriptionId: r.transcriptionId.toString(),
    ...(r.trialRemainsNum !== undefined ? {trialRemainsNum: r.trialRemainsNum} : {}),
    ...(r.trialRemainsUntilDate !== undefined ? {trialRemainsUntilDate: r.trialRemainsUntilDate} : {})
});
function transcriptionError(e) {
    const code = e.errorMessage || e.message;
    const messages = {
        PREMIUM_ACCOUNT_REQUIRED: 'Telegram требует Premium или доступную бесплатную квоту.',
        MSG_VOICE_TOO_LONG: 'Голосовое превышает допустимую длительность для расшифровки Telegram.',
        TRANSCRIPTION_FAILED: 'Telegram не смог распознать голосовое.',
        MSG_VOICE_MISSING: 'Telegram не нашёл голосовое в этом сообщении.',
        MSG_ID_INVALID: 'Telegram не нашёл сообщение.'
    };
    if (messages[code]) return error(`${messages[code]} (${code})`, code === 'PREMIUM_ACCOUNT_REQUIRED' ? 403 : 400);
    if (/^FLOOD_WAIT_\d+$/.test(code)) return error(`Лимит Telegram: повторите запрос через ${e.seconds || code.split('_').at(-1)} сек. (${code})`, 429);
    return e;
}

// One reader per Telegram client: cache and update handler cannot cross account reconnects.
export function createVoiceReader({client, allowedGroup, now = Date.now}) {
    const cache = new Map();
    const keyOf = (id, msg) => `${id}/${msg}`;
    const prune = () => {
        for (const [key, entry] of cache) if (now() - entry.createdAt >= CACHE_MS) cache.delete(key);
        while (cache.size >= 100) cache.delete(cache.keys().next().value);
    };
    client.addEventHandler(update => {
        if (update.className !== 'UpdateTranscribedAudio' || !update.peer) return;
        const entry = cache.get(keyOf(getPeerId(update.peer).toString(), update.msgId));
        if (!entry || now() - entry.createdAt >= CACHE_MS) return;
        if (!entry.result) { entry.update = update; return; }
        if (entry.result.transcriptionId !== update.transcriptionId.toString() || entry.result.status === 'done') return;
        entry.result = {...entry.result, ...resultOf(update)};
        entry.updatedAt = now();
    });

    async function getVoice(id, msg) {
        const group = await allowedGroup(id);
        const [message] = await client.getMessages(group.inputEntity, {ids: [msg]});
        if (message?.className !== 'Message' || message.id !== msg || !message.peerId || getPeerId(message.peerId).toString() !== id) throw error('Сообщение не найдено. (MESSAGE_NOT_FOUND)', 404);
        const document = message.media?.className === 'MessageMediaDocument' && message.media.document;
        if (!document?.attributes?.some(a => a.className === 'DocumentAttributeAudio' && a.voice)) throw error('В сообщении нет голосового. (MSG_VOICE_MISSING)', 404);
        await allowedGroup(id);
        return {group, message, document};
    }

    return {
        async download(id, value) {
            const msg = messageId(value);
            const {message, document} = await getVoice(id, msg);
            if (Number(document.size) > MAX_BYTES) throw error('Голосовое больше 20 МБ. (VOICE_TOO_LARGE)', 413);
            const bytes = await client.downloadMedia(message);
            await allowedGroup(id);
            if (!bytes?.length) throw error('Голосовое не скачалось. (VOICE_DOWNLOAD_EMPTY)', 404);
            if (bytes.length > MAX_BYTES) throw error('Голосовое больше 20 МБ. (VOICE_TOO_LARGE)', 413);
            const mimeType = bytes.subarray(0, 4).toString() === 'OggS' ? 'audio/ogg' : 'application/octet-stream';
            return {bytes, mimeType, fileName: `voice-${msg}.${mimeType === 'audio/ogg' ? 'ogg' : 'bin'}`};
        },
        async transcribe(id, value) {
            const msg = messageId(value);
            const {group} = await getVoice(id, msg);
            const key = keyOf(id, msg);
            let entry = cache.get(key);
            if (entry && now() - entry.createdAt >= CACHE_MS) { cache.delete(key); entry = null; }
            if (!entry || (entry.result?.status === 'pending' && now() - entry.updatedAt >= PENDING_MS)) {
                prune();
                entry = {createdAt: now(), updatedAt: now()};
                cache.set(key, entry);
                const current = entry;
                current.promise = (async () => {
                    try {
                        // Recheck consent just before asking Telegram to start recognition.
                        await allowedGroup(id);
                        const result = await client.invoke(new Api.messages.TranscribeAudio({peer: group.inputEntity, msgId: msg}));
                        current.result = resultOf(result);
                        if (current.update && current.update.transcriptionId.toString() === current.result.transcriptionId && current.result.status === 'pending') current.result = {...current.result, ...resultOf(current.update)};
                        current.update = null;
                        current.updatedAt = now();
                    } catch (e) {
                        if (cache.get(key) === current) cache.delete(key);
                        throw transcriptionError(e);
                    }
                })();
            }
            await entry.promise;
            await allowedGroup(id);
            return {...entry.result};
        }
    };
}
