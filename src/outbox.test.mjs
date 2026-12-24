import test from 'node:test';
import assert from 'node:assert/strict';
import {actionCandidates, createOutbox, validateAction, validateSend} from './outbox.mjs';
import {mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const request = (extra = {}) => ({recipient: '@TrueRuslan', text: 'Тест', idempotencyKey: 'test:1', ...extra});
test('Адресаты, время и идемпотентность валидируются', () => {
    assert.equal(validateSend(request()).recipient, 'trueruslan');
    assert.equal(validateSend(request({recipient: 'me'})).recipient, 'me');
    assert.equal(validateSend(request({recipient: 'https://t.me/TrueRuslan'})).recipient, 'trueruslan');
    for (const value of ['https://evil.example', 't.me/user/123', '', 'user?start=1']) assert.throws(() => validateSend(request({recipient: value})));
    assert.throws(() => validateSend(request({sendAt: 'invalid'})));
    assert.throws(() => validateSend(request({idempotencyKey: ''})));
});
test('Повтор ключа не отправляет дважды, конфликт отклоняется, расписание соблюдается', async () => {
    let clock = 1000, calls = 0;
    const records = [];
    const box = createOutbox({
        records, persist() {
        }, resolve: async () => ({}), deliver: async () => {
            calls++;
            return {id: 7, date: 1};
        }, now: () => clock
    });
    const first = box.enqueue(request({sendAt: 5000}));
    assert.equal(box.enqueue(request({sendAt: 5000})), first);
    assert.throws(() => box.enqueue(request({text: 'Другой текст'})), /idempotencyKey/);
    await box.tick();
    assert.equal(calls, 0);
    clock = 5000;
    await Promise.all([box.tick(), box.tick(), box.tick()]);
    assert.equal(calls, 1);
    assert.equal(first.status, 'sent');
    clock = 10000;
    await box.tick();
    assert.equal(calls, 1);
});
test('Отмена во время lookup не отправляет сообщение', async () => {
    let release;
    const lookup = new Promise(r => release = r), records = [];
    let calls = 0;
    const box = createOutbox({
        records, persist() {
        }, resolve: () => lookup, deliver: async () => {
            calls++;
        }
    });
    const item = box.enqueue(request());
    const tick = box.tick();
    await new Promise(r => setImmediate(r));
    box.cancel(item.id);
    release({});
    await tick;
    assert.equal(calls, 0);
    assert.equal(item.status, 'cancelled');
});
test('Подтверждение переживает перезапуск и применяется только один раз', async () => {
    const records = [], decisions = [];
    let sent = 0;
    const deps = {
        records, persist() {},
        resolve: async () => ({}),
        deliver: async () => ({id: ++sent}),
        onApproval: record => decisions.push(record.approvalDecision)
    };
    const item = createOutbox(deps).enqueue(request(), {approvalExpiresAt: Date.now() + 60000});
    const box = createOutbox(deps);
    assert.equal(item.status, 'awaiting_approval');
    await box.tick();
    assert.equal(sent, 0);
    assert.equal(box.decideApproval(item.id, true).status, 'pending');
    assert.throws(() => box.decideApproval(item.id, true), {httpStatus: 409});
    await Promise.all([box.tick(), box.tick()]);
    assert.equal(sent, 1);
    assert.deepEqual(decisions, ['approved']);
});

test('Отказ, истечение срока и потеря прав блокируют отправку', async () => {
    let clock = 1000, sent = 0;
    const decisions = [];
    const box = createOutbox({
        records: [], persist() {}, now: () => clock,
        onApproval: record => decisions.push(record.approvalDecision),
        canSend: async () => { throw new Error('Отозвано'); },
        deliver: async () => { sent++; }
    });
    const rejected = box.enqueue(request(), {approvalExpiresAt: 2000});
    box.decideApproval(rejected.id, false);
    const expired = box.enqueue(request({idempotencyKey: 'expires'}), {approvalExpiresAt: 2000});
    const revoked = box.enqueue(request({idempotencyKey: 'revoked'}), {approvalExpiresAt: 3000});
    assert.throws(() => box.decideApproval(revoked.id, true, () => { throw new Error('Отозвано'); }), /Отозвано/);
    assert.equal(revoked.status, 'awaiting_approval');
    box.decideApproval(revoked.id, true);
    clock = 2000;
    box.expireApprovals();
    assert.throws(() => box.decideApproval(expired.id, true), {httpStatus: 409});
    await box.tick();
    assert.deepEqual([rejected.status, expired.status, revoked.status], ['cancelled', 'cancelled', 'failed']);
    assert.deepEqual(decisions, ['rejected', 'approved', 'expired']);
    assert.equal(sent, 0);
});

test('Удаление ждёт решения и сохраняет результат одной попытки', async () => {
    const records = [];
    let calls = 0;
    const box = createOutbox({
        records, persist() {},
        resolve: async () => ({}),
        deliver: async () => {
            calls++;
            return {outcome: {deleted: [3, 7]}};
        }
    });
    const deletion = {kind: 'delete', target: {messageIds: [3, 7], revoke: true}, input: {chatId: 'me'}};
    const data = {originAgentId: 'agent', accountId: '42', deletion, approvalExpiresAt: Date.now() + 60000};
    const item = box.enqueueDeletion(data);
    assert.equal(box.enqueueDeletion(data).id, item.id);
    await box.tick();
    assert.equal(calls, 0);
    box.decideApproval(item.id, true);
    assert.throws(() => box.decideApproval(item.id, true), {httpStatus: 409});
    await Promise.all([box.tick(), box.tick()]);
    assert.equal(calls, 1);
    assert.equal(item.status, 'sent');
    assert.deepEqual(item.outcome, {deleted: [3, 7]});
});
test('Сбой сети после начала отправки и рестарт не вызывают повтор', async () => {
    const records = [];
    let calls = 0;
    const deps = {
        records, persist() {
        }, resolve: async () => ({}), deliver: async () => {
            calls++;
            throw new Error('network');
        }
    };
    const box = createOutbox(deps);
    const item = box.enqueue(request());
    await box.tick();
    assert.equal(item.status, 'unknown');
    item.status = 'sending';
    const restored = createOutbox(deps);
    assert.equal(item.status, 'unknown');
    await restored.tick();
    assert.equal(calls, 1);
});
test('Формат Markdown валидируется и учитывается при повторе idempotencyKey', () => {
    assert.equal(validateSend(request()).format, undefined);
    assert.equal(validateSend(request({format: 'markdown'})).format, 'markdown');
    assert.throws(() => validateSend(request({format: 'html'})), /формат/);
    const records = [], box = createOutbox({
        records, persist() {
        }, resolve: async () => ({}), deliver: async () => ({id: 1, date: 1})
    });
    box.enqueue(request({format: 'markdown'}));
    assert.throws(() => box.enqueue(request()), /idempotencyKey/);
});
test('Telegram RPC отказ явно отмечен failed', async () => {
    const records = [];
    const box = createOutbox({
        records, persist() {
        }, resolve: async () => ({}), deliver: async () => {
            throw Object.assign(new Error('denied'), {errorMessage: 'USER_IS_BLOCKED'});
        }
    });
    const item = box.enqueue(request());
    await box.tick();
    assert.equal(item.status, 'failed');
    assert.equal(item.error, 'USER_IS_BLOCKED');
});
test('Фото валидируется и участвует в идемпотентности', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aiant-photo-test-'));
    process.env.MONITOR_MEDIA_DIR = dir;
    try {
        const photo = path.join(dir, 'cover.jpg');
        writeFileSync(photo, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        const link = path.join(dir, 'link.jpg');
        symlinkSync(photo, link);
        assert.equal(validateSend(request({photoPath: photo})).photoPath, photo);
        assert.throws(() => validateSend(request({photoPath: 'cover.jpg'})), /абсолютным/);
        assert.throws(() => validateSend(request({photoPath: path.join(dir, 'missing.jpg')})), /не найден/);
        assert.throws(() => validateSend(request({photoPath: link})), /символической ссылкой/);
        const records = [], box = createOutbox({
            records, persist() {
            }, resolve: async () => ({}), deliver: async () => ({id: 1, date: 1})
        });
        box.enqueue(request({photoPath: photo}));
        assert.throws(() => box.enqueue(request({photoPath: null})), /idempotencyKey/);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
test('Документ валидируется, не совмещается с фото и участвует в идемпотентности', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aiant-doc-test-'));
    const outside = mkdtempSync(path.join(tmpdir(), 'aiant-doc-outside-'));
    process.env.MONITOR_MEDIA_DIR = dir;
    try {
        const doc = path.join(dir, 'report.html');
        writeFileSync(doc, '<html></html>');
        const photo = path.join(dir, 'cover.jpg');
        writeFileSync(photo, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        const exe = path.join(dir, 'run.sh');
        writeFileSync(exe, 'echo');
        const empty = path.join(dir, 'empty.pdf');
        writeFileSync(empty, '');
        const foreign = path.join(outside, 'report.pdf');
        writeFileSync(foreign, 'x');
        const link = path.join(dir, 'link.pdf');
        symlinkSync(foreign, link);
        assert.equal(validateSend(request({documentPath: doc})).documentPath, doc);
        assert.throws(() => validateSend(request({documentPath: 'report.html'})), /абсолютным/);
        assert.throws(() => validateSend(request({documentPath: exe})), /не поддерживается/);
        assert.throws(() => validateSend(request({documentPath: empty})), /Размер документа/);
        assert.throws(() => validateSend(request({documentPath: foreign})), /private\/media/);
        assert.throws(() => validateSend(request({documentPath: link})), /символической ссылкой/);
        assert.throws(() => validateSend(request({documentPath: doc, photoPath: photo})), /не оба/);
        const records = [], box = createOutbox({
            records, persist() {
            }, resolve: async () => ({}), deliver: async () => ({id: 1, date: 1})
        });
        box.enqueue(request({documentPath: doc}));
        assert.throws(() => box.enqueue(request()), /idempotencyKey/);
    } finally {
        rmSync(dir, {recursive: true, force: true});
        rmSync(outside, {recursive: true, force: true});
    }
});
test('Автоконтакты: только новые реальные авторы; уведомления могут включать историю', () => {
    const now = 100000, action = validateAction({mode: 'dm', text: 'Здравствуйте'}, null, now);
    const messages = [{id: 1, date: 50, senderId: '10', senderIsUser: true}, {
        id: 2,
        date: 101,
        senderId: '20',
        senderIsUser: true
    }, {id: 3, date: 101, senderId: 'self', senderIsUser: true}, {
        id: 4,
        date: 101,
        senderId: '30',
        senderIsUser: true,
        senderBot: true
    }];
    const findings = [1, 2, 3, 4, 999].map(id => ({importance: 'high', messages: [{id}]}));
    assert.deepEqual(actionCandidates({action, findings, messages, selfId: 'self', now: 102000}).map(m => m.id), [2]);
    const notify = validateAction({mode: 'notify'}, null, now);
    assert.deepEqual(actionCandidates({
        action: notify,
        findings,
        messages,
        selfId: 'self',
        now: 102000
    }).map(m => m.id), [1, 2]);
    assert.equal(validateAction(action, action, now + 1000).enabledAt, now);
    assert.equal(validateAction({...action, text: 'Изменён'}, action, now + 1000).enabledAt, now + 1000);
    assert.throws(() => validateAction({mode: 'notify', contactText: 'Привет'}), /Текст/);
});

test('Фото только из папки media программы', () => {
    const media = mkdtempSync(path.join(tmpdir(), 'aiant-media-')),
        outside = mkdtempSync(path.join(tmpdir(), 'aiant-outside-'));
    try {
        process.env.MONITOR_MEDIA_DIR = media;
        const inside = path.join(media, 'a.png'), other = path.join(outside, 'b.png');
        writeFileSync(inside, 'x');
        writeFileSync(other, 'x');
        const send = photoPath => validateSend({recipient: 'me', text: 't', idempotencyKey: 'k', photoPath});
        assert.equal(send(inside).photoPath, inside);
        assert.throws(() => send(other), /private\/media/);
        assert.throws(() => send(path.join(media, '..', path.basename(outside), 'b.png')), /private\/media/);
    } finally {
        rmSync(media, {recursive: true, force: true});
        rmSync(outside, {recursive: true, force: true});
        delete process.env.MONITOR_MEDIA_DIR;
    }
});
