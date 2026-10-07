import test from 'node:test';
import assert from 'node:assert/strict';
import {Api} from 'telegram/tl/index.js';
import bigInt from 'big-integer';
import {parsePeerInput, peerLink, resolvePeer} from './resolve.mjs';

test('Поиск chatId: разбор форматов ввода', () => {
    const cases = {
        'me': {kind: 'me'},
        '@Durov': {kind: 'username', value: 'durov'},
        'durov': {kind: 'username', value: 'durov'},
        'https://t.me/durov': {kind: 'username', value: 'durov'},
        't.me/durov/123': {kind: 'username', value: 'durov'},
        'telegram.me/s/durov': {kind: 'username', value: 'durov'},
        'https://t.me/c/1234567890/55': {kind: 'id', value: '-1001234567890'},
        'https://t.me/+AbCdEf123': {kind: 'invite', value: 'AbCdEf123'},
        't.me/joinchat/AbCdEf123': {kind: 'invite', value: 'AbCdEf123'},
        'tg://user?id=777': {kind: 'id', value: '777'},
        'tg://resolve?domain=durov': {kind: 'username', value: 'durov'},
        'tg://join?invite=AbC': {kind: 'invite', value: 'AbC'},
        'https://web.telegram.org/a/#-1001234567890': {kind: 'id', value: '-1001234567890'},
        'https://web.telegram.org/k/#@durov': {kind: 'username', value: 'durov'},
        '-1001234567890': {kind: 'id', value: '-1001234567890'},
        '123456': {kind: 'id', value: '123456'},
        '+7 (999) 123-45-67': {kind: 'phone', value: '79991234567'},
    };
    for (const [input, expected] of Object.entries(cases)) assert.deepEqual(parsePeerInput(input), expected, input);
    for (const bad of ['', '   ', 'https://example.com/durov', 'ab', 't.me/c/abc']) assert.throws(() => parsePeerInput(bad), bad);
});

const channel = new Api.Channel({id: bigInt(1234567890), title: 'Канал', username: 'news', megagroup: true, photo: new Api.ChatPhotoEmpty(), date: 0});

test('Поиск chatId: голый ID пробует варианты и подгружает диалоги', async () => {
    const asked = [];
    let loaded = false;
    const client = {
        getEntity: async id => {
            asked.push(id);
            if (loaded && id === '-1001234567890') return channel;
            throw new Error('Could not find the input entity');
        },
    };
    assert.deepEqual(await resolvePeer(client, '1234567890', async () => loaded = true),
        {chatId: '-1001234567890', type: 'supergroup', title: 'Канал', username: 'news'});
    assert.deepEqual(asked, ['1234567890', '-1001234567890', '-1234567890', '1234567890', '-1001234567890']);
    await assert.rejects(resolvePeer({getEntity: async () => {
        throw new Error('nope');
    }}, '-42'), /не встречался/);
});

test('Поиск chatId: инвайт в чат, где аккаунт не состоит', async () => {
    const client = {invoke: async () => new Api.ChatInvite({title: 'Закрытый', participantsCount: 5, photo: new Api.PhotoEmpty({id: bigInt(0)})})};
    await assert.rejects(resolvePeer(client, 't.me/+abc'), /не состоит в «Закрытый»/);
    const joined = {invoke: async () => new Api.ChatInviteAlready({chat: channel})};
    assert.equal((await resolvePeer(joined, 't.me/+abc')).chatId, '-1001234567890');
});

test('Поиск chatId: телефон для агента закрыт', async () => {
    await assert.rejects(resolvePeer({}, '+7 999 123-45-67', undefined, {phone: false}), /только владельцу/);
});

test('Поиск chatId: ссылка «Открыть в Telegram»', () => {
    assert.equal(peerLink({chatId: '42', type: 'user', username: 'durov'}), 'https://t.me/durov');
    assert.equal(peerLink({chatId: '42', type: 'user', username: ''}), 'tg://user?id=42');
    assert.equal(peerLink({chatId: '-1001234567890', type: 'channel', username: ''}, 77), 'https://t.me/c/1234567890/77');
    assert.equal(peerLink({chatId: '-1001234567890', type: 'supergroup', username: ''}), 'https://t.me/c/1234567890/1');
    assert.equal(peerLink({chatId: '-42', type: 'group', username: ''}), null);
});
