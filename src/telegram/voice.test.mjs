import test from 'node:test';
import assert from 'node:assert/strict';
import {Api} from 'telegram';
import {operationFor} from '../security/agent-routes.mjs';

const peer = new Api.PeerUser({userId: 123n});
const group = {inputEntity: new Api.InputPeerUser({userId: 123n, accessHash: 1n})};
const voice = {className: 'Message', id: 7, peerId: peer, media: {className: 'MessageMediaDocument', document: {
    mimeType: 'audio/ogg', size: 4n, attributes: [{className: 'DocumentAttributeAudio', voice: true, duration: 2}]
}}};
async function fixture({message = voice, denied = false, download = Buffer.from('OggS'), result = {text: 'Привет', transcriptionId: 55n}, invokeError} = {}) {
    const {createVoiceReader} = await import('./voice.mjs');
    const calls = []; let handler;
    const client = {
        addEventHandler(fn) { handler = fn; },
        async getMessages() { calls.push('messages'); return [message]; },
        async downloadMedia() { calls.push('download'); return download; },
        async invoke(request) {
            calls.push(request);
            if (invokeError) throw invokeError;
            return result;
        }
    };
    const reader = createVoiceReader({client, allowedGroup: async () => {
        if (denied) throw Object.assign(new Error('denied'), {httpStatus: 403});
        return group;
    }});
    return {reader, calls, update: update => handler(update)};
}

test('Voice routes use history.read for download and transcription', () => {
    assert.equal(operationFor({path: '/v1/groups/123/messages/7/voice', method: 'GET'}), 'history.read');
    assert.equal(operationFor({path: '/v1/groups/123/messages/7/transcription', method: 'POST'}), 'history.read');
});

test('Downloads voice bytes and safe metadata', async () => {
    const {reader} = await fixture();
    const result = await reader.download('123', '7');
    assert.deepEqual(result.bytes, Buffer.from('OggS'));
    assert.equal(result.mimeType, 'audio/ogg');
    assert.equal(result.fileName, 'voice-7.ogg');
});

test('Rejects invalid IDs, missing messages, non-voice and oversized media before download', async () => {
    const {reader, calls} = await fixture();
    for (const id of ['0', '-1', '1.5', '2147483648', 'x']) await assert.rejects(reader.download('123', id), /INVALID_MESSAGE_ID/);
    assert.deepEqual(calls, []);
    for (const message of [{...voice, id: 8}, {...voice, peerId: new Api.PeerUser({userId: 999n})}, {...voice, media: null}]) {
        const f = await fixture({message});
        await assert.rejects(f.reader.download('123', '7'), e => e.httpStatus === 404);
        assert.ok(!f.calls.includes('download'));
    }
    const large = await fixture({message: {...voice, media: {...voice.media, document: {...voice.media.document, size: 21n * 1024n * 1024n}}}});
    await assert.rejects(large.reader.download('123', '7'), e => e.httpStatus === 413);
    assert.ok(!large.calls.includes('download'));
    const missing = await fixture({message: null});
    await assert.rejects(missing.reader.transcribe('123', '7'), e => e.httpStatus === 404);
});

test('Transcription returns decimal ID, text, quota and updates pending to done', async () => {
    const f = await fixture({result: {pending: true, text: 'При', transcriptionId: 9007199254740993n, trialRemainsNum: 0, trialRemainsUntilDate: 1800000000}});
    const first = await f.reader.transcribe('123', '7');
    assert.equal(first.status, 'pending');
    assert.equal(first.transcriptionId, '9007199254740993');
    assert.equal(first.trialRemainsNum, 0);
    const request = f.calls.find(c => c instanceof Api.messages.TranscribeAudio);
    assert.equal(request.msgId, 7);
    await f.update({className: 'UpdateTranscribedAudio', peer, msgId: 7, transcriptionId: 9007199254740993n, text: 'Привет'});
    const next = await f.reader.transcribe('123', '7');
    assert.equal(next.status, 'done');
    assert.equal(next.text, 'Привет');
    assert.equal(f.calls.filter(c => c instanceof Api.messages.TranscribeAudio).length, 1);
});

test('Wrong peer or transcription ID update cannot replace cached text', async () => {
    const f = await fixture({result: {pending: true, text: 'Ожидание', transcriptionId: 55n}});
    await f.reader.transcribe('123', '7');
    await f.update({className: 'UpdateTranscribedAudio', peer: new Api.PeerUser({userId: 999n}), msgId: 7, transcriptionId: 55n, text: 'Чужой'});
    await f.update({className: 'UpdateTranscribedAudio', peer, msgId: 7, transcriptionId: 56n, text: 'Другой'});
    assert.equal((await f.reader.transcribe('123', '7')).text, 'Ожидание');
});

test('Permission checked before Telegram access, and checked again before returning', async () => {
    const f = await fixture({denied: true});
    await assert.rejects(f.reader.download('123', '7'), e => e.httpStatus === 403);
    await assert.rejects(f.reader.transcribe('123', '7'), e => e.httpStatus === 403);
    assert.deepEqual(f.calls, []);
    const {createVoiceReader} = await import('./voice.mjs');
    let checks = 0;
    const reader = createVoiceReader({client: {addEventHandler() {}, getMessages: async () => [voice], downloadMedia: async () => Buffer.from('OggS')},
        allowedGroup: async () => { if (++checks > 2) throw Object.assign(new Error('revoked'), {httpStatus: 403}); return group; }});
    await assert.rejects(reader.download('123', '7'), /revoked/);
});

test('Empty download and Telegram transcription failures have useful errors', async () => {
    const empty = await fixture({download: Buffer.alloc(0)});
    await assert.rejects(empty.reader.download('123', '7'), e => e.httpStatus === 404);
    for (const code of ['PREMIUM_ACCOUNT_REQUIRED', 'MSG_VOICE_TOO_LONG', 'TRANSCRIPTION_FAILED', 'FLOOD_WAIT_12']) {
        const f = await fixture({invokeError: Object.assign(new Error(code), {errorMessage: code, seconds: code.startsWith('FLOOD') ? 12 : undefined})});
        await assert.rejects(f.reader.transcribe('123', '7'), e => e.message.includes(code) && e.httpStatus >= 400);
    }
});

test('Cached transcript still requires current chat access', async () => {
    const {createVoiceReader} = await import('./voice.mjs');
    let allowed = true;
    const reader = createVoiceReader({client: {
        addEventHandler() {}, getMessages: async () => [voice], invoke: async () => ({text: 'Секрет', transcriptionId: 1n})
    }, allowedGroup: async () => {
        if (!allowed) throw Object.assign(new Error('revoked'), {httpStatus: 403});
        return group;
    }});
    assert.equal((await reader.transcribe('123', '7')).text, 'Секрет');
    allowed = false;
    await assert.rejects(reader.transcribe('123', '7'), /revoked/);
});

test('Concurrent requests share transcription; early update wins over pending RPC response', async () => {
    const {createVoiceReader} = await import('./voice.mjs');
    let handler, resolveRpc, calls = 0;
    const reader = createVoiceReader({client: {
        addEventHandler(fn) { handler = fn; }, getMessages: async () => [voice],
        invoke: async () => { calls++; return new Promise(resolve => { resolveRpc = resolve; }); }
    }, allowedGroup: async () => group});
    const first = reader.transcribe('123', '7'), second = reader.transcribe('123', '7');
    await new Promise(resolve => setImmediate(resolve));
    handler({className: 'UpdateTranscribedAudio', peer, msgId: 7, transcriptionId: 55n, text: 'Готово'});
    resolveRpc({pending: true, text: '', transcriptionId: 55n});
    const results = await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.ok(results.every(r => r.status === 'done' && r.text === 'Готово'));
});

test('Lost pending update retries after 30 seconds; completed cache expires after 15 minutes', async () => {
    const {createVoiceReader} = await import('./voice.mjs');
    let time = 0, calls = 0;
    const reader = createVoiceReader({now: () => time, client: {
        addEventHandler() {}, getMessages: async () => [voice],
        invoke: async () => ({pending: ++calls === 1, text: 'Текст', transcriptionId: 55n})
    }, allowedGroup: async () => group});
    assert.equal((await reader.transcribe('123', '7')).status, 'pending');
    time = 29000;
    assert.equal((await reader.transcribe('123', '7')).status, 'pending');
    assert.equal(calls, 1);
    time = 30000;
    assert.equal((await reader.transcribe('123', '7')).status, 'done');
    assert.equal(calls, 2);
    time += 15 * 60 * 1000;
    await reader.transcribe('123', '7');
    assert.equal(calls, 3);
});
