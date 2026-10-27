import test from 'node:test';
import assert from 'node:assert/strict';
import {createVk, parsePhotoId, parseTime, randomIdFor, VK_MEDIA_HOST} from './service.mjs';
import {encodeParams} from './api.mjs';
import {vkOperation} from './routes.mjs';
import {operationFor} from '../security/agent-routes.mjs';

const TOKEN = 'vk1.a.' + 'x'.repeat(40);

function fakeVk(overrides = {}) {
    const calls = [];
    const responses = {
        'groups.getById': () => ({groups: [{id: 91340598, name: 'БимБам', screen_name: 'bimbam46'}]}),
        'groups.getTokenPermissions': () => ({permissions: ['wall', 'photos', 'messages', 'manage'].map(name => ({name}))}),
        'groups.setLongPollSettings': () => 1,
        'wall.post': () => ({post_id: 600 + calls.filter(c => c.method === 'wall.post').length}),
        'wall.createComment': () => ({comment_id: 77}),
        'messages.send': () => 1234,
        ...overrides
    };
    return {
        calls,
        call: async (method, params, options) => {
            calls.push({method, params, token: options.token});
            const r = responses[method];
            if (!r) throw Object.assign(new Error(`VK ${method}: недоступно (код 27)`), {httpStatus: 403});
            return r(params);
        }
    };
}

async function connected(extra = {}) {
    const state = {}, vk = fakeVk(extra.responses);
    let clock = 1_000_000;
    const service = createVk({state, persist() {}, vk, envToken: () => TOKEN, now: () => clock, ...extra});
    await service.connect();
    return {state, vk, service, tick: ms => clock += ms};
}

test('Подключение по ключу из .env запоминает группу, права и включает Long Poll', async () => {
    const {state, vk, service} = await connected();
    assert.deepEqual(state.community.scopes, ['wall', 'photos', 'messages', 'manage']);
    assert.equal(state.community.id, 91340598);
    assert.equal(state.token, undefined, 'ключ из .env не копируется в private');
    assert.equal(service.status().tokenSource, 'env');
    assert.equal(service.status().longPoll.enabled, true);
    const settings = vk.calls.find(c => c.method === 'groups.setLongPollSettings').params;
    assert.equal(settings.photo_new, 1);
    assert.equal(settings.wall_reply_new, 1);
    assert.throws(() => service.disconnect(), /\.env/);
});

test('Ключ пользователя и мусор не принимаются', async () => {
    const service = createVk({state: {}, persist() {}, vk: fakeVk()});
    await assert.rejects(service.connect({token: 'abc'}), /vk1\.a\./);
    await assert.rejects(service.connect({}), /Вставьте ключ/);
});

test('Пост: отложенный, фото только своей группы, повтор по idempotencyKey не создаёт второй', async () => {
    const {vk, service, state} = await connected();
    service.addPhoto({link: 'https://vk.ru/photo-91340598_416217572', note: 'праздник'});
    const post = await service.createPost({text: 'Привет', photoIds: ['photo-91340598_416217572'], publishAt: 1_000_000 + 3600_000, idempotencyKey: 'a:1'}, 'agent-1');
    const call = vk.calls.find(c => c.method === 'wall.post').params;
    assert.equal(call.owner_id, -91340598);
    assert.equal(call.from_group, 1);
    assert.equal(call.publish_date, Math.floor((1_000_000 + 3600_000) / 1000));
    assert.deepEqual(call.attachments, ['photo-91340598_416217572']);
    assert.equal(post.status, 'scheduled');
    assert.equal(post.link, `https://vk.ru/wall-91340598_${post.postId}`);
    assert.deepEqual(state.photos[0].usedIn, [post.postId]);
    assert.equal(await service.createPost({text: 'Привет', idempotencyKey: 'a:1'}, 'agent-1'), post);
    assert.equal(vk.calls.filter(c => c.method === 'wall.post').length, 1);
    await assert.rejects(service.createPost({text: 'x', photoIds: ['photo-1_2']}), /альбома группы/);
    await assert.rejects(service.createPost({text: 'x', publishAt: 1_000_000 + 1000}), /через минуту/);
    await assert.rejects(service.createPost({text: ''}), /text/);
    service.handle({type: 'wall_post_new', event_id: 'e1', object: {id: post.postId, text: 'Привет'}});
    assert.equal(post.status, 'published');
});

test('События: новые фото альбома попадают в библиотеку, дубли событий отбрасываются', async () => {
    const {service, state} = await connected();
    const update = {
        type: 'photo_new', event_id: 'p1',
        object: {id: 5, owner_id: -91340598, album_id: 1, sizes: [{url: 'https://sun9-1.userapi.com/s.jpg', width: 100}, {url: 'https://sun9-1.userapi.com/b.jpg', width: 1280, height: 960}]}
    };
    service.handle(update);
    service.handle(update);
    assert.equal(state.events.length, 1);
    assert.deepEqual(service.photos().map(p => [p.id, p.url, p.source]), [['photo-91340598_5', 'https://sun9-1.userapi.com/b.jpg', 'album']]);
    service.handle({type: 'photo_new', event_id: 'p2', object: {id: 6, owner_id: 123, sizes: []}});
    assert.equal(service.photos().length, 1, 'фото чужого владельца в библиотеку не попадает');
    service.handle({type: 'message_new', event_id: 'm1', object: {message: {peer_id: 42, from_id: 42, id: 9, text: 'Здравствуйте'}}});
    assert.deepEqual(service.events({types: 'message_new'}).map(e => [e.peerId, e.text]), [[42, 'Здравствуйте']]);
});

test('Сообщения и комментарии: random_id из idempotencyKey, комментарий от имени группы', async () => {
    const {vk, service} = await connected();
    await assert.rejects(service.sendMessage({peerId: 42, text: 'Да'}), /idempotencyKey/);
    await service.sendMessage({peerId: 42, text: 'Да', idempotencyKey: 'k1'});
    assert.equal(vk.calls.at(-1).params.random_id, randomIdFor(42, 'k1'));
    assert.equal(randomIdFor(42, 'k1'), randomIdFor(42, 'k1'));
    assert.ok(randomIdFor(42, 'k1') >= 0 && randomIdFor(42, 'k1') <= 0x7fffffff);
    const comment = await service.comment('535', {text: 'Спасибо!', replyToComment: 10});
    assert.deepEqual(vk.calls.at(-1).params, {owner_id: -91340598, post_id: 535, from_group: 91340598, message: 'Спасибо!', reply_to_comment: 10, guid: undefined, attachments: undefined});
    assert.equal(comment.commentId, 77);
});

test('Без права на стену пост не отправляется в VK', async () => {
    const {vk, service} = await connected({responses: {'groups.getTokenPermissions': () => ({permissions: [{name: 'messages'}]})}});
    await assert.rejects(service.createPost({text: 'x'}), /стена|wall/);
    assert.equal(vk.calls.some(c => c.method === 'wall.post'), false);
    assert.equal(service.status().longPoll.enabled, false);
});

test('Разбор ссылок, времени и параметров VK', () => {
    assert.equal(parsePhotoId('https://vk.ru/photo-91340598_416217572?rev=1'), 'photo-91340598_416217572');
    assert.equal(parsePhotoId('https://vk.ru/albums-91340598'), null);
    for (const host of ['sun9-65.vkuserphoto.ru', 'sun9-1.userapi.com']) assert.ok(VK_MEDIA_HOST.test(host), host);
    for (const host of ['vkuserphoto.ru.evil.example', 'evilvk.ru']) assert.ok(!VK_MEDIA_HOST.test(host), host);
    assert.equal(parseTime(undefined), null);
    assert.equal(parseTime('2026-11-01T10:00:00+03:00', Date.parse('2026-10-27T00:00:00Z')), Date.parse('2026-11-01T07:00:00Z'));
    assert.throws(() => parseTime('2026-11-01T10:00', 0), /часовым поясом/);
    assert.equal(encodeParams({a: [1, 2], b: true, c: undefined, d: {x: 1}}).toString(), 'a=1%2C2&b=1&d=%7B%22x%22%3A1%7D');
});

test('Права агента на /v1/vk: чтение, публикация и переписка раздельно', () => {
    const op = (path, method = 'GET') => operationFor({path, method});
    assert.equal(op('/v1/vk'), 'vk.read');
    assert.equal(op('/v1/vk/photos'), 'vk.read');
    assert.equal(op('/v1/vk/photos/photo-1_2/image'), 'vk.read');
    assert.equal(op('/v1/vk/events'), 'vk.read');
    assert.equal(op('/v1/vk/posts', 'POST'), 'vk.publish');
    assert.equal(op('/v1/vk/posts/535/comments', 'POST'), 'vk.publish');
    assert.equal(op('/v1/vk/messages', 'POST'), 'vk.messages');
    assert.equal(op('/v1/vk/conversations'), 'vk.messages');
    assert.equal(op('/v1/vk/conversations/42/history'), 'vk.messages');
    assert.throws(() => op('/v1/vk/connect', 'POST'), e => e.httpStatus === 404);
    assert.throws(() => op('/v1/vk/photos/x/delete', 'POST'), e => e.httpStatus === 404);
    assert.equal(vkOperation('/v1/vkontakte', 'GET'), null);
});
