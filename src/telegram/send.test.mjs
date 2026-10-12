import test from 'node:test';
import assert from 'node:assert/strict';
import {editOutgoing, replaceInMessage, sendOutgoing} from './send.mjs';
import {Api} from 'telegram/tl/index.js';

test('Текст отправляется сообщением, фото — файлом с подписью', async () => {
    const calls = [];
    const client = {
        sendMessage: async (entity, options) => {
            calls.push(['message', entity, options]);
            return {id: 10, date: 20};
        },
        sendFile: async (entity, options) => {
            calls.push(['file', entity, options]);
            return {id: 11, date: 21};
        },
    };
    const entity = {id: 1};
    assert.deepEqual(await sendOutgoing(client, entity, {text: 'Текст'}), {id: 10, date: 20});
    assert.deepEqual(await sendOutgoing(client, entity, {text: 'Подпись', photoPath: '/tmp/photo.jpg'}), {
        id: 11,
        date: 21
    });
    assert.deepEqual(calls, [
        ['message', entity, {message: 'Текст', parseMode: false, linkPreview: false}],
        ['file', entity, {file: '/tmp/photo.jpg', caption: 'Подпись', parseMode: false}],
    ]);
});

test('Ответ и топик передаются при отправке фото', async () => {
    let options;
    const client = {
        sendFile: async (_entity, value) => {
            options = value;
            return {id: 12, date: 22};
        }
    };
    await sendOutgoing(client, {}, {text: 'Фото', photoPath: '/tmp/photo.png', topicId: 7, replyToMessageId: 9});
    assert.deepEqual(options, {file: '/tmp/photo.png', caption: 'Фото', parseMode: false, replyTo: 9, topMsgId: 7});
});

test('Markdown-ссылки и оформление передаются сущностями при отправке текста и подписи', async () => {
    const calls = [];
    const client = {
        sendMessage: async (_entity, options) => {
            calls.push(options);
            return {id: 20, date: 30};
        },
        sendFile: async (_entity, options) => {
            calls.push(options);
            return {id: 21, date: 31};
        },
    };
    await sendOutgoing(client, {}, {text: '**Вышла** [Java](https://java.example/27)', format: 'markdown'});
    await sendOutgoing(client, {}, {
        text: '[Фото](https://example.org)',
        format: 'markdown',
        photoPath: '/tmp/photo.png'
    });
    assert.equal(calls[0].message, 'Вышла Java');
    assert.deepEqual(calls[0].formattingEntities.map(({className, offset, length, url}) => ({
        className,
        offset,
        length, ...(url ? {url} : {})
    })), [
        {className: 'MessageEntityBold', offset: 0, length: 5},
        {className: 'MessageEntityTextUrl', offset: 6, length: 4, url: 'https://java.example/27'},
    ]);
    assert.equal(calls[1].caption, 'Фото');
    assert.equal(calls[1].formattingEntities[0].className, 'MessageEntityTextUrl');
    assert.equal(calls[0].parseMode, false);
    assert.equal(calls[1].parseMode, false);
});

test('Правка передаёт новый текст и Markdown-сущности', async () => {
    let call;
    const client = {editMessage: async (...args) => (call = args, {id: 5})};
    await editOutgoing(client, 'peer', 5, {text: '**Новое**', format: 'markdown'});
    assert.equal(call[0], 'peer');
    assert.equal(call[1].message, 5);
    assert.equal(call[1].text, 'Новое');
    assert.equal(call[1].formattingEntities.length, 1);
});

test('Замена фрагмента сдвигает всё оформление, включая кастомные эмодзи и упоминания', () => {
    const text = '😀 Привет, Иван! Ссылка тут.';
    const emoji = new Api.MessageEntityCustomEmoji({offset: 0, length: 2, documentId: 1n}),
        mention = new Api.MessageEntityMentionName({offset: 11, length: 4, userId: 7n}),
        link = new Api.MessageEntityTextUrl({offset: 17, length: 6, url: 'https://a.b'});
    const result = replaceInMessage(text, [emoji, mention, link], [{find: 'Привет', with: 'Добрый день'}, {find: 'тут', with: 'здесь'}]);
    assert.equal(result.text, '😀 Добрый день, Иван! Ссылка здесь.');
    assert.deepEqual(result.entities.map(e => [e.className, e.offset, e.length]), [
        ['MessageEntityCustomEmoji', 0, 2], ['MessageEntityMentionName', 16, 4], ['MessageEntityTextUrl', 22, 6]]);
    assert.equal(result.entities[0].documentId, 1n);
    assert.ok(result.entities[2] instanceof Api.MessageEntityTextUrl);
    assert.equal(replaceInMessage(text, [link], [{find: 'Ссылка', with: 'Сайт'}]).entities[0].length, 4);
    assert.throws(() => replaceInMessage(text, [link], [{find: 'Ссылка тут', with: 'x'}]), /задевает оформление/);
    assert.throws(() => replaceInMessage(text, [link], [{find: 'ка тут', with: 'x'}]), /задевает оформление/);
    assert.deepEqual(replaceInMessage(text, [link], [{find: ' Ссылка тут', with: ''}]).entities, []);
    assert.throws(() => replaceInMessage(text, [], [{find: 'нет', with: 'x'}]), /не найден/);
    assert.throws(() => replaceInMessage('а а', [], [{find: 'а', with: 'б'}]), /несколько раз/);
});


test('Comment sends explicitly use the personal account and the discussion root', async () => {
    let sent;
    const client = {sendMessage: async (_peer, options) => {sent = options; return {id: 1};}};
    await sendOutgoing(client, {}, {text: 'Comment', replyToMessageId: 100, sendAsSelf: true});
    assert.equal(sent.replyTo, 100);
    assert.equal(sent.sendAs.className, 'InputPeerSelf');
});
