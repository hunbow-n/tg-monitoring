import test from 'node:test';
import assert from 'node:assert/strict';
import {topicCreate, topicEdit, topicId, topicMove} from './topics.mjs';

test('Ввод для управления топиками проверяется до обращения к Telegram', () => {
    assert.deepEqual(topicCreate({title: ' Заявки '}), {title: 'Заявки'});
    assert.throws(() => topicCreate({title: ''}));
    assert.throws(() => topicCreate({title: 'x'.repeat(129)}));
    assert.deepEqual(topicEdit({title: 'Новое', pinned: true}), {title: 'Новое', pinned: true});
    assert.throws(() => topicEdit({}));
    assert.throws(() => topicEdit({closed: 'yes'}));
    assert.equal(topicId('42'), 42);
    assert.throws(() => topicId('0'));
    assert.deepEqual(topicMove({messageIds: [30, 10, 30]}), {messageIds: [10, 30], deleteOriginals: false});
    assert.throws(() => topicMove({messageIds: []}));
    assert.throws(() => topicMove({messageIds: Array.from({length: 101}, (_, i) => i + 1)}));
    assert.throws(() => topicMove({messageIds: [1], deleteOriginals: 1}));
});
