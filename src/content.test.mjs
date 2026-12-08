import test from 'node:test';
import assert from 'node:assert/strict';
import {createContent, nextContentRun, validateScenario} from './content.mjs';
import {publicAddress, sourceText} from './content-sources.mjs';

const scenarioInput = {
    name: 'Неделя проекта',
    recipient: 'my_channel',
    prompt: 'Подготовь пост по источникам',
    worker: 'agent',
    sources: [{type: 'url', url: 'https://example.com/feed'}],
    image: 'none',
    enabled: true
};

function fixture(state = {}, deliveryMetadata = {}) {
    const sent = [];
    let clock = Date.parse('2026-10-05T05:00:00Z');
    let saved = 0;
    const content = createContent({
        state, persist: () => saved++, selection: () => ['123'], deliveries: () => sent, cancel: id => {
            sent.find(d => d.id === id).status = 'cancelled';
        },
        enqueue: async ({post, current, sendAt}) => {
            const d = {
                id: String(sent.length + 1),
                status: 'pending',
                text: current.text,
                recipient: post.recipient,
                sendAt: sendAt || clock,
                ...deliveryMetadata
            };
            sent.push(d);
            return d;
        }, now: () => clock
    });
    return {
        content, state, sent, time: ms => {
            clock += ms;
        }, saved: () => saved
    };
}

test('Публикация ждёт одобрения владельца и не блокирует повторную подготовку после отказа', async () => {
    const {content, sent} = fixture({}, {status: 'awaiting_approval', approvalExpiresAt: 20000});
    const post = content.createPost({title: 'Пост', recipient: 'my_channel', text: 'Тест'});
    const requested = await content.publish(post.id, {version: 1});
    assert.equal(requested.status, 'awaiting_approval');
    assert.equal(requested.approval, undefined);
    assert.equal((await content.publish(post.id, {version: 1})).deliveryId, requested.deliveryId);
    assert.equal(sent.length, 1);
    Object.assign(sent[0], {status: 'cancelled', approvalDecision: 'rejected'});
    const rejected = content.publicPost(content.getPost(post.id));
    assert.equal(rejected.status, 'review');
    assert.equal(rejected.delivery.approvalDecision, 'rejected');
    assert.equal(content.cancelDelivery(post.id, {version: 1}).deliveryId, undefined);
});

test('Контент: версии, доработка и отдельное одобрение публикации', async () => {
    const {content: c, sent} = fixture();
    const p = c.createPost({
        title: 'Пост',
        recipient: 'my_channel',
        text: '**Первый** [источник](https://example.com)',
        imageId: 'old-image'
    });
    assert.equal(p.status, 'review');
    assert.equal(p.version, 1);
    assert.equal(sent.length, 0);
    assert.equal(p.versions[0].preview.message, 'Первый источник');
    const task = c.revise(p.id, {version: 1, prompt: 'Сократи', scope: 'text', worker: 'agent'});
    assert.equal(c.publicPost(c.getPost(p.id)).status, 'working');
    await assert.rejects(c.publish(p.id, {version: 1}), /дорабатывается/);
    assert.throws(() => c.edit(p.id, {version: 1, text: 'Подмена'}), /дорабатывается/);
    const claimed = c.claim(task.id, 'test-agent');
    assert.throws(() => c.claim(task.id, 'second-agent'), /не ждёт/);
    assert.throws(() => c.complete(task.id, {title: 'Правка', text: 'Второй'}, 'wrong'), /другому исполнителю/);
    const revised = c.complete(task.id, {
        title: 'Правка',
        text: 'Второй',
        imageId: 'replace-image'
    }, claimed.claimToken);
    assert.equal(revised.version, 2);
    assert.equal(revised.versions[1].imageId, 'old-image');
    assert.equal(revised.task.claimToken, undefined);
    await assert.rejects(c.publish(p.id, {version: 1}), /Версия поста изменилась/);
    const published = await c.publish(p.id, {version: 2});
    assert.equal(published.status, 'scheduled');
    assert.equal(sent.length, 1);
    assert.equal(published.approval.version, 2);
    await c.publish(p.id, {version: 2});
    assert.equal(sent.length, 1);
    assert.throws(() => c.edit(p.id, {version: 2, text: 'Изменение'}), /отмените/);
    c.cancelDelivery(p.id, {version: 2});
    assert.equal(sent[0].status, 'cancelled');
    assert.equal(c.getPost(p.id).approval, undefined);
    const restored = c.restore(p.id, {version: 2, restoreVersion: 1});
    assert.equal(restored.version, 3);
    assert.equal(restored.versions.at(-1).text, p.versions[0].text);
});
test('Контент: два одновременных клика создают одну отправку', async () => {
    const {content: c, sent} = fixture();
    const p = c.createPost({title: 'Пост', recipient: 'my_channel', text: 'Текст'});
    const result = await Promise.allSettled([c.publish(p.id, {version: 1}), c.publish(p.id, {version: 1})]);
    assert.equal(sent.length, 1);
    assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
});
test('Контент: отменённая задача не может вернуть результат', () => {
    const {content: c} = fixture();
    const s = c.saveScenario(scenarioInput);
    const t = c.runScenario(s.id);
    const claim = c.claim(t.id, 'agent');
    c.cancelTask(t.id);
    assert.throws(() => c.complete(t.id, {title: 'Запоздал', text: 'x'}, claim.claimToken), /отменена/);
    assert.equal(c.getPost(t.postId).version, 0);
});
test('Контент: пустой результат, ошибки валидации и лимиты не портят состояние', () => {
    const {content: c} = fixture();
    const s = c.saveScenario({...scenarioInput, maxDailyRuns: 1});
    const task = c.runScenario(s.id);
    assert.throws(() => c.runScenario(s.id), /Ожидает агента с/);
    assert.equal(task.trigger, 'owner');
    const claim = c.claim(task.id, 'agent');
    assert.throws(() => c.runScenario(s.id), /Агент agent готовит пост с/);
    const p = c.complete(task.id, {noMaterial: true}, claim.claimToken);
    assert.equal(p.status, 'archived');
    assert.equal(p.versions.length, 0);
    assert.throws(() => c.runScenario(s.id), /лимит запусков/);
    const draft = c.createPost({title: 'Пост', recipient: 'my_channel', text: 'Текст'});
    assert.throws(() => c.edit(draft.id, {version: 1, text: 'x', sources: [{url: 'file:///tmp/foo'}]}), /публичный/);
    assert.equal(c.getPost(draft.id).version, 1);
});
test('Контент: подпись к фото проверяется до очереди отправки', async () => {
    const {content: c, sent} = fixture();
    const p = c.createPost({title: 'Пост', recipient: 'my_channel', text: 'x'.repeat(1025), imageId: 'image'});
    await assert.rejects(c.publish(p.id, {version: 1}), /1024/);
    assert.equal(sent.length, 0);
});
test('Контент: неизвестная доставка не повторяется автоматически', async () => {
    const {content: c, sent} = fixture();
    const p = c.createPost({title: 'Пост', recipient: 'my_channel', text: 'Текст'});
    await c.publish(p.id, {version: 1});
    sent[0].status = 'unknown';
    assert.equal(c.publicPost(c.getPost(p.id)).status, 'delivery_unknown');
    assert.throws(() => c.cancelDelivery(p.id, {version: 1}), /неизвестен/);
    await c.publish(p.id, {version: 1});
    assert.equal(sent.length, 1);
    sent[0].status = 'sent';
    sent[0].link = 'https://t.me/test/1';
    assert.equal(c.publicPost(c.getPost(p.id)).status, 'published');
});
test('Контент: перезапуск восстанавливает связь с уже сохранённой отправкой', async () => {
    const state = {};
    const records = [];
    const options = {
        state, persist: () => {
        }, selection: () => [], deliveries: () => records, cancel: () => {
        }, enqueue: ({post, current}) => {
            const record = {
                id: 'delivery',
                status: 'pending',
                contentPostId: post.id,
                contentVersion: post.version,
                text: current.text
            };
            records.push(record);
            return record;
        }
    };
    let c = createContent(options);
    const p = c.createPost({title: 'Пост', recipient: 'my_channel', text: 'Текст'});
    await c.publish(p.id, {version: 1});
    delete c.getPost(p.id).deliveryId;
    delete c.getPost(p.id).approval;
    c = createContent(options);
    assert.equal(c.publicPost(c.getPost(p.id)).status, 'scheduled');
    await c.publish(p.id, {version: 1});
    assert.equal(records.length, 1);
    records[0].status = 'failed';
    c.cancelDelivery(p.id, {version: 1});
    c = createContent(options);
    assert.equal(c.publicPost(c.getPost(p.id)).status, 'review');
});
test('Контент: расписание использует часовую зону и не наверстывает пропущенные дни', () => {
    const schedule = {time: '09:00', timeZone: 'Europe/Moscow', days: [1, 3, 5]};
    assert.equal(nextContentRun(schedule, Date.parse('2026-10-05T05:00:00Z')), Date.parse('2026-10-05T06:00:00Z'));
    assert.equal(nextContentRun(schedule, Date.parse('2026-10-05T06:00:00Z')), Date.parse('2026-10-07T06:00:00Z'));
    const {content: c, time, state} = fixture();
    const s = c.saveScenario({...scenarioInput, schedule});
    time(3600000);
    c.tick();
    assert.equal(state.tasks.length, 1);
    assert.equal(s.nextRun, Date.parse('2026-10-07T06:00:00Z'));
    c.tick();
    assert.equal(state.tasks.length, 1);
    assert.equal(state.tasks[0].trigger, 'schedule');
    time(2 * 86400000);
    c.tick();
    assert.equal(state.tasks.length, 1);
    assert.match(s.error, /^Запуск по расписанию 7 октября в 09:00 пропущен\. Ожидает агента с 5 октября в 09:00\./);
});
test('Контент: очередь проверки ограничена, перезапуск не повторяет платные задачи', () => {
    const {content: c, state} = fixture();
    const s = c.saveScenario({...scenarioInput, maxReviewPosts: 1});
    const t = c.runScenario(s.id);
    const claim = c.claim(t.id, 'agent');
    c.complete(t.id, {title: 'Пост', text: 'Текст'}, claim.claimToken);
    assert.throws(() => c.runScenario(s.id), /Очередь проверки заполнена/);
    const p = c.createPost({title: 'Пост', recipient: 'my_channel', text: 'Текст'});
    const revision = c.revise(p.id, {version: 1, prompt: 'Измени', worker: 'api', scope: 'text'});
    revision.status = 'running';
    fixture(state);
    assert.equal(revision.status, 'failed');
    assert.match(revision.error, /перезапустилась/);
});
test('Контент: источники и расписания валидируются', () => {
    assert.throws(() => validateScenario({
        ...scenarioInput,
        sources: [{type: 'chat', groupId: '456'}]
    }, ['123']), /разрешённый чат/);
    assert.throws(() => validateScenario({
        ...scenarioInput,
        worker: 'api',
        sources: [{type: 'project', description: '/project'}]
    }, []), /только внешний агент/);
    assert.throws(() => validateScenario({
        ...scenarioInput,
        schedule: {time: '25:00', days: [1], timeZone: 'UTC'}
    }, []), /время/);
    assert.equal(publicAddress('127.0.0.1'), false);
    assert.equal(publicAddress('10.0.0.1'), false);
    assert.equal(publicAddress('::1'), false);
    assert.equal(publicAddress('::ffff:127.0.0.1'), false);
    assert.equal(publicAddress('8.8.8.8'), true);
    assert.equal(sourceText(Buffer.from('<script>bad()</script><title>Новость</title><p>Текст &amp; факт</p>')), 'Новость\nТекст & факт');
});
