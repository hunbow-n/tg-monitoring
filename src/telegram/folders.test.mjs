import test from 'node:test';
import assert from 'node:assert/strict';
import {Api} from 'telegram';
import * as folderLogic from './folders.mjs';
import {sourceSections} from '../../public/source-sections.mjs';

const {dialogFolders} = folderLogic;

const peer = id => new Api.InputPeerChannel({channelId: id, accessHash: 1});
const dialog = ({broadcast = false, archived = false, unreadCount = 0, muteUntil = 0} = {}) => ({
    isGroup: !broadcast, isChannel: true, archived, unreadCount, unreadMentionsCount: 0,
    entity: {broadcast}, dialog: {notifySettings: {muteUntil}},
});

const userDialog = ({id, contact = false, bot = false, self = false, date = 0}) => [String(id), {
    id: {toString: () => String(id)},
    title: self ? 'Избранное' : `Пользователь ${id}`,
    date,
    isUser: true,
    isGroup: false,
    isChannel: false,
    archived: false,
    unreadCount: 0,
    unreadMentionsCount: 0,
    entity: {contact, bot, self},
    dialog: {notifySettings: {}},
}];

test('maps group and broadcast dialogs to Telegram folders', () => {
    const filters = [
        new Api.DialogFilter({
            id: 2,
            title: new Api.TextWithEntities({text: 'Работа', entities: []}),
            groups: true,
            pinnedPeers: [],
            includePeers: [],
            excludePeers: []
        }),
        new Api.DialogFilter({
            id: 3,
            title: new Api.TextWithEntities({text: 'Каналы', entities: []}),
            broadcasts: true,
            pinnedPeers: [],
            includePeers: [],
            excludePeers: []
        }),
    ];
    const dialogs = new Map([['-10010', dialog()], ['-10020', dialog({broadcast: true})]]);
    const result = dialogFolders(filters, dialogs);
    assert.deepEqual(result.folders, [{id: 2, title: 'Работа', pinned: []}, {id: 3, title: 'Каналы', pinned: []}]);
    assert.deepEqual(result.memberships.get('-10010'), [2]);
    assert.deepEqual(result.memberships.get('-10020'), [3]);
});

test('explicit includes and excludes override category matching', () => {
    const filter = new Api.DialogFilter({
        id: 4,
        title: new Api.TextWithEntities({text: 'Точное', entities: []}),
        broadcasts: true,
        excludeRead: true,
        pinnedPeers: [],
        includePeers: [peer(10)],
        excludePeers: [peer(20)]
    });
    const dialogs = new Map([['-10010', dialog()], ['-10020', dialog({broadcast: true})]]);
    const result = dialogFolders([filter], dialogs);
    assert.deepEqual(result.memberships.get('-10010'), [4]);
    assert.deepEqual(result.memberships.get('-10020'), []);
});

test('keeps saved messages and every personal dialog as readable sources', () => {
    const dialogs = new Map([userDialog({id: 1, self: true}), userDialog({id: 2, contact: true}), userDialog({
        id: 3,
        bot: true
    }), ['-10010', dialog()]]);
    assert.deepEqual(folderLogic.readableDialogs?.(dialogs).map(([id]) => id), ['1', '2', '3', '-10010']);
});

test('matches contacts, non-contacts and bots to Telegram folders', () => {
    const filters = [
        new Api.DialogFilter({
            id: 5,
            title: new Api.TextWithEntities({text: 'Люди', entities: []}),
            contacts: true,
            nonContacts: true,
            pinnedPeers: [],
            includePeers: [],
            excludePeers: []
        }),
        new Api.DialogFilter({
            id: 6,
            title: new Api.TextWithEntities({text: 'Боты', entities: []}),
            bots: true,
            pinnedPeers: [],
            includePeers: [],
            excludePeers: []
        }),
    ];
    const dialogs = new Map([userDialog({id: 1, self: true}), userDialog({
        id: 2,
        contact: true
    }), userDialog({id: 3}), userDialog({id: 4, bot: true})]);
    const result = dialogFolders(filters, dialogs);
    assert.deepEqual(result.memberships.get('1'), []);
    assert.deepEqual(result.memberships.get('2'), [5]);
    assert.deepEqual(result.memberships.get('3'), [5]);
    assert.deepEqual(result.memberships.get('4'), [6]);
});

test('keeps Telegram folder order and puts pinned chats before selected and recent chats', () => {
    const sources = [
        {id: 'saved', kind: 'saved', title: 'Избранное', date: 5, folders: []},
        {id: 'selected-old', kind: 'group', title: 'Выбранный', date: 10, folders: [2]},
        {id: 'new', kind: 'group', title: 'Новый', date: 100, folders: [2]},
        {id: 'middle', kind: 'group', title: 'Средний', date: 50, folders: [2]},
        {id: 'other', kind: 'group', title: 'Другая папка', date: 200, folders: [3]},
    ];
    const sections = sourceSections(sources, [{id: 2, title: 'Работа', pinned: ['middle', 'new']}, {
        id: 3,
        title: 'Новости',
        pinned: []
    }], new Set(['selected-old']), 2);
    assert.deepEqual(sections.map(s => [s.title, s.sources.map(x => x.id)]), [
        ['Избранное', ['saved']], ['Работа', ['middle', 'new', 'selected-old']], ['Новости', ['other']],
    ]);
});

test('архивные чаты видны только в секции «Архив»', () => {
    const sections = sourceSections([
        {id: 'a', kind: 'group', title: 'Архивный', date: 1, folders: [2], archived: true},
        {id: 'b', kind: 'group', title: 'Обычный', date: 2, folders: []},
    ], [{id: 2, title: 'Работа'}], new Set());
    assert.deepEqual(sections.map(s => [s.title, s.sources.map(x => x.id)]), [['Без папки', ['b']], ['Архив', ['a']]]);
});

test('search ignores the per-folder limit and finds sources by folder title', () => {
    const sources = Array.from({length: 55}, (_, i) => ({
        id: String(i),
        kind: 'group',
        title: `Чат ${i}`,
        date: i,
        folders: [2]
    }));
    const sections = sourceSections(sources, [{id: 2, title: 'Работа'}], new Set(), 50, 'работа');
    assert.equal(sections[0].sources.length, 55);
});

test('источник без названия не ломает поиск', () => {
    const sections = sourceSections([{id: '1', kind: 'user', title: null, date: 1, folders: []}, {
        id: '2',
        kind: 'group',
        title: 'Чат',
        date: 2,
        folders: []
    }], [], new Set(), 50, 'чат');
    assert.deepEqual(sections.map(s => s.sources.map(x => x.id)), [['2']]);
});
