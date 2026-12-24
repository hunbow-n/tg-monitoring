import test from 'node:test';
import assert from 'node:assert/strict';
import {buildFeed, createGithub, imageKind, splitPost} from './rss.mjs';
import {createVk} from './service.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');

function fakeGithub({isPrivate = false, fail = null} = {}) {
    const files = new Map(), calls = [];
    const factory = options => ({
        check: async () => ({private: isPrivate, defaultBranch: 'main'}),
        put: async (path, bytes) => {
            calls.push({path, options});
            if (fail === path) throw Object.assign(new Error('GitHub: сбой'), {httpStatus: 502});
            files.set(path, Buffer.from(bytes));
        }
    });
    return {factory, files, calls};
}

function service(gh, extra = {}) {
    let clock = Date.parse('2026-10-27T10:00:00Z');
    const state = {community: {id: 91340598, name: 'БимБам', scopes: ['wall']}};
    return {state, vk: createVk({state, persist() {}, vk: {call: async () => ({})}, envToken: () => 'vk1.a.' + 'x'.repeat(30), github: gh.factory, now: () => clock++, ...extra})};
}

test('Лента RSS: заголовок, текст, картинка и экранирование', () => {
    const xml = buildFeed({
        name: 'Бим & Бам', baseUrl: 'https://o.github.io/feed', now: 0,
        items: [{guid: 'g1', title: 'Праздник <скоро>', body: 'Строка 1\nСтрока 2\n\n]]> конец', page: 'p/g1.html', createdAt: 0, image: {path: 'images/g1.png', type: 'image/png', size: 10}}]
    });
    assert.match(xml, /<title>Бим &amp; Бам<\/title>/);
    assert.match(xml, /<title>Праздник &lt;скоро&gt;<\/title>/);
    assert.match(xml, /<guid isPermaLink="false">g1<\/guid>/);
    assert.match(xml, /<enclosure url="https:\/\/o.github.io\/feed\/images\/g1.png" type="image\/png" length="10"\/>/);
    assert.match(xml, /<p>Строка 1<br>Строка 2<\/p><p>]]&gt; конец<\/p>/, 'текст не может закрыть CDATA');
    assert.deepEqual(splitPost('Заголовок\nТекст поста'), {title: 'Заголовок', body: 'Текст поста'});
    assert.deepEqual(splitPost('Только одна строка'), {title: '', body: 'Только одна строка'});
    assert.equal(imageKind(PNG), 'png');
    assert.equal(imageKind(Buffer.from('GIF89a')), null);
});

test('Публикация через RSS: картинка, страница и лента уходят в репозиторий, повтор по ключу — без второй записи', async () => {
    const gh = fakeGithub(), {vk, state} = service(gh);
    await assert.rejects(vk.publishRss({text: 'x'}), /не настроена/);
    await vk.configureRss({repo: 'https://github.com/Hunbow-N/bimbam-feed', token: 'github_pat_x'});
    assert.equal(state.rss.baseUrl, 'https://hunbow-n.github.io/bimbam-feed');
    assert.equal(vk.rss().token, undefined, 'токен не отдаётся наружу');
    assert.equal(vk.rss().tokenSource, 'ui');
    const item = await vk.publishRss({text: 'Новогодние праздники\nЗаказывайте аниматоров заранее.', imageBase64: PNG.toString('base64'), idempotencyKey: 'a:1'}, 'agent-1');
    assert.equal(item.status, 'in_feed');
    assert.deepEqual(gh.calls.map(c => c.path), [item.image.path, item.page, 'feed.xml']);
    assert.deepEqual(gh.files.get(item.image.path), PNG);
    const feed = gh.files.get('feed.xml').toString();
    assert.match(feed, /<title>Новогодние праздники<\/title>/);
    assert.match(feed, /Заказывайте аниматоров заранее/);
    assert.equal((await vk.publishRss({text: 'другое', idempotencyKey: 'a:1'}, 'agent-1')).id, item.id);
    assert.equal(gh.calls.length, 3);
    await assert.rejects(vk.publishRss({text: 'x', imageBase64: Buffer.from('GIF89a....').toString('base64')}), /PNG или JPEG/);
});

test('Сбой GitHub не оставляет запись в ленте; приватный репозиторий отклоняется', async () => {
    const gh = fakeGithub({fail: 'feed.xml'}), {vk, state} = service(gh);
    await vk.configureRss({repo: 'o/feed', token: 't'});
    await assert.rejects(vk.publishRss({text: 'Пост'}), /сбой/);
    assert.equal(state.rss.items.length, 0);
    const hidden = service(fakeGithub({isPrivate: true}));
    await assert.rejects(hidden.vk.configureRss({repo: 'o/feed', token: 't'}), /приватный/);
    assert.throws(() => createGithub({repo: '../etc', token: 't'}), /owner\/name/);
});

test('Две публикации подряд идут по очереди и обе попадают в ленту', async () => {
    const gh = fakeGithub(), {vk} = service(gh);
    await vk.configureRss({repo: 'o/feed', token: 't'});
    await Promise.all([vk.publishRss({text: 'Первый'}), vk.publishRss({text: 'Второй'})]);
    const feed = gh.files.get('feed.xml').toString();
    assert.match(feed, /Первый/);
    assert.match(feed, /Второй/);
    assert.equal(vk.rss().items.length, 2);
});
