import test from 'node:test';
import assert from 'node:assert/strict';
import {parseMarkdown, toMarkdown} from './markdown.mjs';
import {Api} from 'telegram/tl/index.js';

const summary = entities => entities.map(({className, offset, length, url, language, collapsed}) => ({
    className, offset, length,
    ...(url ? {url} : {}), ...(language ? {language} : {}), ...(collapsed ? {collapsed} : {})
}));

test('Markdown-ссылки становятся текстом с Telegram-сущностью ссылки', () => {
    const parsed = parseMarkdown('OpenAI [Пишут](https://openai.com/news) и вышла [Java 27](https://java.example/27).');
    assert.equal(parsed.message, 'OpenAI Пишут и вышла Java 27.');
    assert.deepEqual(summary(parsed.entities), [
        {className: 'MessageEntityTextUrl', offset: 7, length: 5, url: 'https://openai.com/news'},
        {className: 'MessageEntityTextUrl', offset: 21, length: 7, url: 'https://java.example/27'},
    ]);
});

test('Базовое Markdown-форматирование превращается в Telegram-сущности', () => {
    const parsed = parseMarkdown('**жирный** _курсив_ ~~зачёркнутый~~ `код`');
    assert.equal(parsed.message, 'жирный курсив зачёркнутый код');
    assert.deepEqual(summary(parsed.entities), [
        {className: 'MessageEntityBold', offset: 0, length: 6},
        {className: 'MessageEntityItalic', offset: 7, length: 6},
        {className: 'MessageEntityStrike', offset: 14, length: 11},
        {className: 'MessageEntityCode', offset: 26, length: 3},
    ]);
});

test('Подчёркивание и спойлер создают Telegram-сущности', () => {
    const parsed = parseMarkdown('__подчеркнутый__ ||спойлер||');
    assert.equal(parsed.message, 'подчеркнутый спойлер');
    assert.deepEqual(summary(parsed.entities), [
        {className: 'MessageEntityUnderline', offset: 0, length: 12},
        {className: 'MessageEntitySpoiler', offset: 13, length: 7},
    ]);
});

test('Цитаты и сворачиваемые цитаты занимают свои текстовые диапазоны', () => {
    const parsed = parseMarkdown('> Обычная цитата\n> Вторая строка\n\n>! Сворачиваемая\n>! часть');
    assert.equal(parsed.message, 'Обычная цитата\nВторая строка\n\nСворачиваемая\nчасть');
    assert.deepEqual(summary(parsed.entities), [
        {className: 'MessageEntityBlockquote', offset: 0, length: 'Обычная цитата\nВторая строка'.length},
        {
            className: 'MessageEntityBlockquote',
            offset: 'Обычная цитата\nВторая строка\n\n'.length,
            length: 'Сворачиваемая\nчасть'.length,
            collapsed: true
        },
    ]);
});

test('Кодовый блок становится моноширинной Telegram-сущностью с языком', () => {
    const parsed = parseMarkdown('```java\nSystem.out.println(1);\n```');
    assert.equal(parsed.message, 'System.out.println(1);');
    assert.deepEqual(summary(parsed.entities), [
        {className: 'MessageEntityPre', offset: 0, length: parsed.message.length, language: 'java'},
    ]);
});

test('Ссылки могут содержать выделенный текст, а смещения учитывают UTF-16', () => {
    const parsed = parseMarkdown('🤖 [**OpenAI**](https://openai.com)');
    assert.equal(parsed.message, '🤖 OpenAI');
    assert.deepEqual(summary(parsed.entities), [
        {className: 'MessageEntityTextUrl', offset: 3, length: 6, url: 'https://openai.com'},
        {className: 'MessageEntityBold', offset: 3, length: 6},
    ]);
});

test('Экранированные маркеры Markdown остаются обычными символами', () => {
    const parsed = parseMarkdown('Символы \\* и \\_');
    assert.equal(parsed.message, 'Символы * и _');
    assert.deepEqual(parsed.entities, []);
});

test('Подчёркивания внутри идентификаторов не трактуются как курсив', () => {
    const parsed = parseMarkdown('snake_case_value и _курсив_');
    assert.equal(parsed.message, 'snake_case_value и курсив');
    assert.deepEqual(summary(parsed.entities), [
        {className: 'MessageEntityItalic', offset: 19, length: 6},
    ]);
});

test('Обычный текст и некорректная ссылка остаются буквальными', () => {
    const parsed = parseMarkdown('plain **текст** и [ссылка](javascript:alert(1))');
    assert.equal(parsed.message, 'plain текст и [ссылка](javascript:alert(1))');
    assert.deepEqual(summary(parsed.entities), [
        {className: 'MessageEntityBold', offset: 6, length: 5},
    ]);
});

test('Форматирование и ссылки оригинала переводятся в Markdown без потерь', () => {
    for (const source of [
        '**жирный** _курсив_ ~~з~~ `код` и [ссылка](https://a.b/c) 2\\*3\\_x',
        '> цитата\n> вторая\nтекст',
        '```js\nconst a = 1\n```',
        '__под__ ||спойлер|| [**жирная ссылка**](https://x.y)',
    ]) {
        const parsed = parseMarkdown(source);
        assert.equal(toMarkdown(parsed.message, parsed.entities), source);
    }
    const url = new Api.MessageEntityUrl({offset: 0, length: 12});
    assert.equal(toMarkdown('https://a.bc', [url]), 'https://a.bc');
    assert.equal(toMarkdown('😀 эмодзи', [new Api.MessageEntityCustomEmoji({offset: 0, length: 2, documentId: 1n})]), null);
});
