import test from 'node:test';
import assert from 'node:assert/strict';
import {sendOutgoing} from './send.mjs';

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
