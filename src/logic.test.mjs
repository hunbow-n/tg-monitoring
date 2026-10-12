import test from 'node:test';
import assert from 'node:assert/strict';
import {chunkMessages, formatMessage, parseFindings} from './analysis.mjs';
import {adHocJob, enqueueRule, validateRule} from './jobs.mjs';
import {historyParams, imageType, mediaInfo, mediaPhoto, mediaThumb, messageRecord} from './telegram/data.mjs';
import {mergeLlm, publicLlm, validateLlm} from './llm.mjs';

const msg = (id, text, extra = {}) => ({
    id,
    date: 1758550000 + id,
    text,
    senderName: 'Анна',
    topicTitle: null,
    link: `https://t.me/c/1/${id}`,
    hasMedia: false, ...extra
});

test('Чанки не разрывают сообщения и сохраняют порядок', () => {
    const list = Array.from({length: 10}, (_, i) => msg(i + 1, 'x'.repeat(300)));
    const chunks = chunkMessages(list, 1000);
    assert.ok(chunks.length > 1);
    assert.deepEqual(chunks.flat().map(c => c.message.id), list.map(m => m.id));
    for (const c of chunks) assert.ok(c.length >= 1);
});

test('Находки: выдуманные id отбрасываются, JSON в ограждении парсится', () => {
    const byId = new Map([[5, msg(5, 'Ищу подрядчика')]]);
    const text = '```json\n{"findings":[{"title":"Запрос","summary":"s","messageIds":[5,999],"importance":"high"},{"title":"Фантом","summary":"s","messageIds":[42],"importance":"low"}]}\n```';
    const found = parseFindings(text, byId);
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].messages.map(m => m.id), [5]);
    assert.equal(found[0].messages[0].link, 'https://t.me/c/1/5');
    assert.deepEqual(parseFindings('{"findings":[]}', byId), []);
    assert.throws(() => parseFindings('нет json', byId), /NO_JSON/);
});

test('Сообщение для модели содержит id, топик и автора', () => {
    const line = formatMessage(msg(7, 'Привет', {topicTitle: 'Заказы'}));
    assert.match(line, /\[id=7\]/);
    assert.match(line, /топик: Заказы/);
    assert.match(line, /автор: Анна/);
});

test('Правило: курсор ставится в задачу, первый запуск берёт окно lookback', () => {
    const rule = validateRule({
        name: 'Тест',
        prompt: 'ищи',
        groupId: 'g1',
        intervalMinutes: 30,
        lookbackHours: 12,
        enabled: true
    }, ['g1']);
    const jobs = [];
    const now = Date.now();
    const job = enqueueRule(rule, jobs, now);
    assert.equal(job.afterId, 0);
    assert.equal(job.since, Math.floor(now / 1000) - 12 * 3600);
    assert.equal(enqueueRule(rule, jobs, now), null, 'второй запуск не ставится, пока первый в очереди');
    rule.lastMessageId = 500;
    jobs.length = 0;
    const next = enqueueRule(rule, jobs, now);
    assert.equal(next.afterId, 500);
    assert.equal(next.since, 0);
    assert.throws(() => validateRule({
        name: 'x',
        prompt: 'y',
        groupId: 'чужая',
        intervalMinutes: 30
    }, ['g1']), /разрешённую/);
    const moved = validateRule({groupId: 'g2'}, ['g1', 'g2'], rule);
    assert.equal(moved.lastMessageId, 0, 'смена группы сбрасывает курсор');
    assert.equal(moved.id, rule.id);
});

test('Разовый разбор не привязан к правилу', () => {
    const job = adHocJob({prompt: 'p', groupId: 'g1', hours: 48, worker: 'ollama'}, ['g1']);
    assert.equal(job.ruleId, null);
    assert.equal(job.worker, 'ollama');
    assert.equal(job.status, 'pending');
});

test('Параметры истории: по умолчанию сутки, ограничения проверяются', () => {
    const p = historyParams({});
    assert.ok(Math.abs(p.since - (Math.floor(Date.now() / 1000) - 86400)) < 5);
    assert.equal(historyParams({afterId: '10'}).since, 0);
    assert.throws(() => historyParams({max: '99999'}), /INVALID_MAX/);
});

test('Ссылка на сообщение в топике ведёт в топик', () => {
    const group = {id: -100123n, title: 'G', entity: {forum: true, className: 'Channel', id: 123n}};
    const m = {
        id: 50,
        date: 1,
        message: 't',
        replyTo: {forumTopic: true, replyToMsgId: 7},
        sender: {firstName: 'Иван', lastName: 'П'}
    };
    const r = messageRecord(m, group, new Map([[7, 'Заказы']]));
    assert.equal(r.topicTitle, 'Заказы');
    assert.equal(r.link, 'https://t.me/c/123/7/50');
    assert.equal(r.senderName, 'Иван П');
});

test('Настройки модели: ключ не уходит в браузер, адрес проверяется', () => {
    const llm = validateLlm({api: {apiKey: 'sk-1'}, defaultWorker: 'api'}, mergeLlm());
    assert.equal(publicLlm(llm).api.apiKey, undefined);
    assert.equal(validateLlm({api: {apiKey: ''}}, llm).api.apiKey, 'sk-1', 'пустое поле не стирает ключ');
    assert.throws(() => validateLlm({ollama: {baseUrl: 'ftp://x'}}, llm), /Адрес/);
});

test('Включение правила начинает новую границу для первых контактов', () => {
    const action = {mode: 'dm', text: 'Здравствуйте'};
    const off = validateRule({
        name: 'Тест',
        prompt: 'ищи',
        groupId: 'g1',
        intervalMinutes: 30,
        enabled: false,
        action
    }, ['g1']);
    off.action.enabledAt = 1;
    assert.ok(validateRule({enabled: true}, ['g1'], off).action.enabledAt > 1);
    const on = {...off, enabled: true};
    assert.equal(validateRule({name: 'Новое'}, ['g1'], on).action.enabledAt, 1);
});

test('Агенту фото и картинка-файл отдаются целиком, остальное — превью', () => {
    assert.deepEqual(mediaPhoto({className: 'MessageMediaPhoto', photo: {sizes: [{type: 'x'}]}}), {full: true});
    const doc = (mimeType, size, thumbs = []) => ({className: 'MessageMediaDocument', document: {mimeType, size, thumbs}});
    assert.deepEqual(mediaPhoto(doc('image/png', 1000)), {full: true});
    assert.equal(mediaPhoto(doc('image/png', 30 * 1048576)), null, 'большую картинку без превью не качаем');
    assert.deepEqual(mediaPhoto(doc('video/mp4', 1e8, [{type: 'm'}])), {thumb: 'm'});
    assert.equal(mediaPhoto(doc('application/pdf', 1000)), null);
    assert.equal(mediaPhoto(null), null);
    assert.equal(imageType(Buffer.from('\x89PNG\r\n', 'latin1')), 'image/png');
    assert.equal(imageType(Buffer.from('RIFF\0\0\0\0WEBP')), 'image/webp');
    assert.equal(imageType(Buffer.from([0xff, 0xd8, 0xff])), 'image/jpeg');
});

test('Вложения описываются по метаданным, превью — только уменьшенная копия', () => {
    const photo = {
        className: 'MessageMediaPhoto',
        photo: {sizes: [{type: 'i'}, {type: 'm'}, {type: 'x'}, {type: 'y'}]}
    };
    assert.deepEqual(mediaInfo(photo), {kind: 'photo', label: 'фото', thumb: true});
    assert.equal(mediaThumb(photo), 'x');
    const pdf = {
        className: 'MessageMediaDocument',
        document: {
            mimeType: 'application/pdf',
            size: 2202010,
            thumbs: [],
            attributes: [{className: 'DocumentAttributeFilename', fileName: 'ТЗ.pdf'}]
        }
    };
    assert.equal(mediaInfo(pdf).label, 'файл: ТЗ.pdf, 2,1 МБ');
    assert.equal(mediaThumb(pdf), null, 'без превью документ не скачивается');
    const voice = {
        className: 'MessageMediaDocument',
        document: {attributes: [{className: 'DocumentAttributeAudio', voice: true, duration: 75}]}
    };
    assert.equal(mediaInfo(voice).label, 'голосовое, 1:15');
    const poll = {
        className: 'MessageMediaPoll',
        poll: {question: {text: 'Когда созвон?'}, answers: [{text: {text: 'Утром'}}, {text: 'Вечером'}]}
    };
    assert.equal(mediaInfo(poll).label, 'опрос: Когда созвон? — Утром / Вечером');
    assert.equal(mediaInfo({className: 'MessageMediaWebPage', webpage: {className: 'WebPagePending'}}), null);
    assert.equal(mediaInfo(null), null);
});

test('Модель видит описание вложения вместе с подписью', () => {
    const media = {kind: 'file', label: 'файл: ТЗ.pdf, 2,1 МБ', thumb: false};
    assert.match(formatMessage(msg(8, '', {hasMedia: true, media})), /\n\[файл: ТЗ\.pdf, 2,1 МБ\]$/);
    assert.match(formatMessage(msg(9, 'Смотрите ТЗ', {
        hasMedia: true,
        media
    })), /\[файл: ТЗ\.pdf, 2,1 МБ\]\nСмотрите ТЗ$/);
    assert.match(formatMessage(msg(10, '', {hasMedia: true})), /\[вложение без подписи\]/);
});

test('Telegram null-превью не ломают описание голосового и других вложений', () => {
    const voice = {className: 'MessageMediaDocument', document: {thumbs: null,
        attributes: [{className: 'DocumentAttributeAudio', voice: true, duration: 75}]}};
    assert.deepEqual(mediaInfo(voice), {kind: 'voice', label: 'голосовое, 1:15', thumb: false});
    assert.equal(messageRecord({id: 1, media: voice}, {id: '123', title: 'Чат'}).media.kind, 'voice');
    for (const media of [
        {className: 'MessageMediaPhoto', photo: {sizes: null}},
        {className: 'MessageMediaDocument', document: {thumbs: null}},
        {className: 'MessageMediaWebPage', webpage: {document: {thumbs: null}}},
        {className: 'MessageMediaWebPage', webpage: {photo: {sizes: null}}}
    ]) {
        assert.equal(mediaThumb(media), null);
        assert.equal(mediaPhoto(media), null);
    }
});
