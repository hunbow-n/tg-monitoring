import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {checkCaption, createInstagram, isVideo, parseTime} from './service.mjs';
import {encodeParams, InstagramError} from './api.mjs';
import {instagramOperation} from './routes.mjs';
import {operationFor} from '../security/agent-routes.mjs';

const TOKEN = 'EAA' + 'x'.repeat(60);
const IG = '5005';
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(200, 1)]);

function fakeIg({statuses = {}, fail = {}} = {}) {
    const calls = [], uploads = [];
    let next = 100;
    const handle = (method, p, params) => {
        calls.push({method, path: p, params});
        if (fail[p]) throw fail[p];
        if (method === 'GET' && p === IG) return {id: IG, username: 'test.account', name: 'Тест', profile_picture_url: null};
        if (method === 'GET' && p === 'me/permissions') return {data: [{permission: 'instagram_content_publish', status: 'granted'}, {permission: 'ads_read', status: 'declined'}]};
        if (method === 'POST' && p === `${IG}/media`) {
            const id = String(next++);
            return params.upload_type === 'resumable' ? {id, uri: `https://rupload.facebook.com/ig-api-upload/v23.0/${id}`} : {id};
        }
        if (method === 'GET' && params.fields === 'status_code,status') {
            const queue = statuses[p];
            return {status_code: queue?.length ? queue.shift() : 'FINISHED', status: 'test'};
        }
        if (method === 'GET' && params.fields === 'status_code') return {status_code: statuses[p]?.[0] || 'FINISHED'};
        if (method === 'POST' && p === `${IG}/media_publish`) return {id: '900' + params.creation_id};
        if (method === 'GET' && params.fields?.startsWith('permalink')) return {permalink: `https://www.instagram.com/reel/${p}/`};
        if (method === 'POST' && p.endsWith('/replies')) return {id: '555'};
        if (method === 'POST' && p.endsWith('/comments')) return {id: '556'};
        if (method === 'POST' && p === `${IG}/messages`) return {recipient_id: '42', message_id: 'm.1'};
        if (method === 'GET' && p === `${IG}/media`) return {data: [
            {id: '1', permalink: 'https://i/1', comments_count: 2, timestamp: '2026-12-01T00:00:00+0000'},
            {id: '2', permalink: 'https://i/2', comments_count: 0}
        ]};
        if (method === 'GET' && p === '1/comments') return {data: [
            {id: '11', text: 'старый', username: 'a', timestamp: '2026-11-01T00:00:00+0000'},
            {id: '12', text: 'Контент завод', username: 'b', from: {id: '7', username: 'b'}, timestamp: '2026-12-02T00:00:00+0000',
                replies: {data: [{id: '13', text: 'отправил', username: 'test.account', timestamp: '2026-12-02T00:01:00+0000'}]}}
        ]};
        return {success: true};
    };
    return {
        calls, uploads,
        get: async (p, params = {}, o) => (assert.equal(o.token, TOKEN), handle('GET', p, params)),
        post: async (p, params = {}, o) => (assert.equal(o.token, TOKEN), handle('POST', p, params)),
        delete: async (p, params = {}, o) => (assert.equal(o.token, TOKEN), handle('DELETE', p, params)),
        uploadVideo: async (uri, body, size) => {
            uploads.push({uri, size, bytes: Buffer.from(await body.arrayBuffer())});
            return {success: true};
        }
    };
}

async function connected(extra = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'ig-test-'));
    const state = {}, ig = fakeIg(extra);
    let clock = Date.parse('2026-12-10T00:00:00Z');
    const service = createInstagram({
        state, persist() {}, ig, uploadsDir: dir, envToken: () => TOKEN, envUserId: () => IG,
        now: () => clock, sleep: async () => {}, pollMs: 0
    });
    await service.connect();
    return {state, ig, service, dir, tick: ms => clock += ms, cleanup: () => rm(dir, {recursive: true, force: true})};
}

test('Подключение запоминает аккаунт и только выданные разрешения', async () => {
    const {service, cleanup} = await connected();
    const s = service.status();
    assert.equal(s.connected, true);
    assert.equal(s.tokenSource, 'env');
    assert.equal(s.account.username, 'test.account');
    assert.deepEqual(s.account.scopes, ['instagram_content_publish']);
    await cleanup();
});

test('Рилс с диска: загрузка, обработка, публикация, permalink и удаление временного файла', async () => {
    const {service, ig, state, dir, cleanup} = await connected({statuses: {100: ['IN_PROGRESS', 'FINISHED']}});
    const upload = await service.saveUpload(Readable.from([MP4]), {by: 'agent-1', size: MP4.length});
    assert.equal(upload.size, MP4.length);
    assert.equal(upload.file, undefined, 'путь к файлу наружу не отдаётся');
    const p = service.publish({type: 'reel', caption: 'Тест #ai', media: [{uploadId: upload.id}], idempotencyKey: 'r1'}, 'agent-1');
    assert.equal(p.status, 'queued');
    await service.idle();
    const done = service.publication(p.id);
    assert.equal(done.status, 'published', done.error);
    assert.equal(done.mediaId, '900100');
    assert.equal(done.permalink, 'https://www.instagram.com/reel/900100/');
    const create = ig.calls.find(c => c.path === `${IG}/media`);
    assert.deepEqual({t: create.params.media_type, u: create.params.upload_type, c: create.params.caption, f: create.params.share_to_feed},
        {t: 'REELS', u: 'resumable', c: 'Тест #ai', f: true});
    assert.deepEqual(ig.uploads[0].bytes, MP4);
    assert.equal(state.uploads.length, 0);
    assert.deepEqual(await readdir(dir), []);
    assert.equal(service.publish({type: 'reel', media: [{uploadId: 'x'}], idempotencyKey: 'r1'}, 'agent-1').id, p.id, 'повтор по ключу не создаёт вторую');
    await cleanup();
});

test('Загрузка принимает только видео и не даёт чужую загрузку другому агенту', async () => {
    const {service, cleanup} = await connected();
    await assert.rejects(service.saveUpload(Readable.from([Buffer.from('\x89PNG\r\n\x1a\n0000')])), /MP4 или MOV/);
    const upload = await service.saveUpload(Readable.from([MP4]), {by: 'agent-1'});
    assert.throws(() => service.publish({type: 'reel', media: [{uploadId: upload.id}]}, 'agent-2'), /другим агентом/);
    await cleanup();
});

test('Карусель: элементы, родительский контейнер с подписью, публикация', async () => {
    const {service, ig, cleanup} = await connected();
    const p = service.publish({type: 'carousel', caption: 'Подборка', media: [{imageUrl: 'https://cdn.example/1.jpg', altText: 'один'}, {videoUrl: 'https://cdn.example/2.mp4'}]});
    await service.idle();
    assert.equal(service.publication(p.id).status, 'published');
    const creates = ig.calls.filter(c => c.path === `${IG}/media`).map(c => c.params);
    assert.equal(creates[0].is_carousel_item, true);
    assert.equal(creates[0].image_url, 'https://cdn.example/1.jpg');
    assert.equal(creates[0].caption, undefined, 'подпись только у карусели целиком');
    assert.equal(creates[1].media_type, 'VIDEO');
    assert.deepEqual({t: creates[2].media_type, ch: creates[2].children, c: creates[2].caption}, {t: 'CAROUSEL', ch: '100,101', c: 'Подборка'});
    await cleanup();
});

test('Проверки входа: тип, число элементов, подпись, сторис без подписи, картинка не рилс', async () => {
    const {service, cleanup} = await connected();
    assert.throws(() => service.publish({type: 'post', media: []}), /type/);
    assert.throws(() => service.publish({type: 'carousel', media: [{imageUrl: 'https://a/1.jpg'}]}), /от 2 до 10/);
    assert.throws(() => service.publish({type: 'reel', media: [{imageUrl: 'https://a/1.jpg'}]}), /Рилс — это видео/);
    assert.throws(() => service.publish({type: 'story', caption: 'x', media: [{imageUrl: 'https://a/1.jpg'}]}), /сторис нет подписи/);
    assert.throws(() => service.publish({type: 'image', media: [{imageUrl: 'http://a/1.jpg'}]}), /публичная ссылка https/);
    assert.throws(() => checkCaption(Array.from({length: 31}, (_, i) => '#t' + i).join(' ')), /30 хэштегов/);
    assert.equal(checkCaption('ok #one'), 'ok #one');
    await cleanup();
});

test('Ошибка обработки помечает публикацию failed, retry доводит её до конца', async () => {
    const {service, cleanup} = await connected({statuses: {100: ['ERROR']}});
    const p = service.publish({type: 'image', media: [{imageUrl: 'https://cdn.example/1.jpg'}]});
    await service.idle();
    const failed = service.publication(p.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /не обработал медиа/);
    service.retry(p.id);
    await service.idle();
    const done = service.publication(p.id);
    assert.equal(done.status, 'published');
    assert.equal(done.containerId, '101', 'упавший контейнер создан заново');
    await cleanup();
});

test('Отложенная публикация ждёт своего времени и выходит после него', async () => {
    const {service, tick, cleanup} = await connected();
    const p = service.publish({type: 'image', media: [{imageUrl: 'https://cdn.example/1.jpg'}], publishAt: '2026-12-10T01:00:00Z'});
    assert.equal(p.status, 'scheduled');
    service.start(10);
    await new Promise(r => setTimeout(r, 30));
    await service.idle();
    assert.equal(service.publication(p.id).status, 'scheduled');
    tick(2 * 3600000);
    await new Promise(r => setTimeout(r, 30));
    await service.idle();
    service.stop();
    assert.equal(service.publication(p.id).status, 'published');
    assert.throws(() => parseTime('2026-12-10T00:00:30Z', Date.parse('2026-12-10T00:00:00Z')), /через минуту/);
    await cleanup();
});

test('Перезапуск после media_publish не публикует второй раз', async () => {
    const {service, state, ig, cleanup} = await connected({statuses: {700: ['PUBLISHED']}});
    state.publications.push({
        id: 'p1', type: 'image', caption: '', options: {}, items: [{kind: 'image', source: 'url', url: 'https://a/1.jpg', containerId: '700'}],
        status: 'processing', step: 'publishing', containerId: '700', by: 'owner', createdAt: 0
    });
    service.start(1000);
    await service.idle();
    service.stop();
    assert.equal(service.publication('p1').status, 'published');
    assert.equal(ig.calls.filter(c => c.path === `${IG}/media_publish`).length, 0);
    await cleanup();
});

test('Комментарии: новые после since с ответами, ответ, private reply один раз', async () => {
    const {service, ig, cleanup} = await connected();
    const recent = await service.recentComments({since: Date.parse('2026-11-15T00:00:00Z')});
    assert.deepEqual(recent.comments.map(c => [c.id, c.parentId, c.own]), [['12', null, false], ['13', '12', true]]);
    assert.equal(recent.comments[0].fromId, '7');
    assert.equal(ig.calls.filter(c => c.path === '2/comments').length, 0, 'публикации без комментариев не запрашиваются');
    assert.deepEqual(await service.reply('12', {text: 'Спасибо!'}), {commentId: '12', replyId: '555'});
    const first = await service.privateReply('12', {text: 'Держи материал'}, 'agent-1');
    const second = await service.privateReply('12', {text: 'Держи материал'}, 'agent-1');
    assert.equal(first.messageId, 'm.1');
    assert.equal(second.repeated, true);
    const sent = ig.calls.filter(c => c.path === `${IG}/messages`);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].params.recipient, {comment_id: '12'});
    await assert.rejects(service.reply('abc', {text: 'x'}), /числовой ID/);
    await assert.rejects(service.sendMessage({recipientId: '42', text: 'x'}), /idempotencyKey обязателен/);
    await cleanup();
});

test('Без подключения сервис отвечает 409 с подсказкой', async () => {
    const service = createInstagram({state: {}, persist() {}, ig: fakeIg(), uploadsDir: tmpdir()});
    assert.throws(() => service.publish({type: 'image'}), e => e.httpStatus === 409 && /не подключён/.test(e.message));
});

test('Права агента для /v1/instagram и неизвестные пути', () => {
    const cases = [
        ['GET', '/v1/instagram', 'instagram.read'], ['GET', '/v1/instagram/comments', 'instagram.read'],
        ['GET', '/v1/instagram/media/1/insights', 'instagram.read'], ['GET', '/v1/instagram/publications/abc-1', 'instagram.read'],
        ['POST', '/v1/instagram/uploads', 'instagram.publish'], ['POST', '/v1/instagram/publications', 'instagram.publish'],
        ['POST', '/v1/instagram/publications/abc/retry', 'instagram.publish'],
        ['POST', '/v1/instagram/comments/1/replies', 'instagram.comments'], ['POST', '/v1/instagram/media/1/comments', 'instagram.comments'],
        ['POST', '/v1/instagram/comments/1/delete', 'instagram.comments'],
        ['POST', '/v1/instagram/comments/1/private-reply', 'instagram.messages'], ['GET', '/v1/instagram/conversations', 'instagram.messages'],
        ['POST', '/v1/instagram/messages', 'instagram.messages']
    ];
    for (const [method, p, want] of cases) assert.equal(operationFor({path: p, method}), want, `${method} ${p}`);
    assert.equal(instagramOperation('/v1/instagramx', 'GET'), null);
    assert.equal(instagramOperation('/v1/instagram/nope', 'GET'), undefined);
    assert.throws(() => operationFor({path: '/v1/instagram/comments/1/replies', method: 'GET'}), e => e.httpStatus === 404);
});

test('Ошибки Graph API превращаются в понятные HTTP-статусы', () => {
    assert.equal(new InstagramError({code: 190, message: 'expired'}, 'x').httpStatus, 403);
    assert.equal(new InstagramError({code: 4}, 'x').httpStatus, 429);
    assert.equal(new InstagramError({code: 100, subcode: 2207027}, 'x').httpStatus, 409);
    assert.equal(encodeParams({recipient: {comment_id: '1'}, a: undefined, b: true}).toString(), 'recipient=%7B%22comment_id%22%3A%221%22%7D&b=true');
    assert.equal(isVideo(MP4), true);
});

test('Все события аудита из маршрутов Instagram разрешены журналом', async () => {
    const {createAudit} = await import('../security/audit.mjs');
    const {readFile} = await import('node:fs/promises');
    const source = await readFile(new URL('./routes.mjs', import.meta.url), 'utf8');
    const types = [...new Set([...source.matchAll(/record\(req, '([\w.]+)'/g)].map(m => m[1]))];
    assert.ok(types.length >= 10);
    const audit = createAudit({state: [], persist() {}});
    for (const type of types) assert.doesNotThrow(() => audit({type, actorId: 'owner', result: 'ok'}), type);
});
