import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {checkMeta, createYoutube, publicVideoUrl, videoResource} from './service.mjs';
import {parseMoov, probeMp4, shortsProblem} from './mp4.mjs';
import {YoutubeError} from './api.mjs';
import {youtubeOperation} from './routes.mjs';
import {operationFor} from '../security/agent-routes.mjs';

const CLIENT = {clientId: '123-test.apps.googleusercontent.com', clientSecret: 'GOCSPX-test-secret'};
const VIDEO_ID = 'abcDEF12345';

// ---- Синтетический MP4: ftyp + moov(mvhd, trak(tkhd, mdia(hdlr))) ----
const box = (type, ...parts) => {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length + 8);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
};

function mp4({seconds = 30, width = 1080, height = 1920, rotate = false, moovLast = false} = {}) {
    const mvhd = Buffer.alloc(100);
    mvhd.writeUInt32BE(1000, 12);
    mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
    const tkhd = Buffer.alloc(84);
    // Матрица: без поворота a=1, d=1; поворот на 90°: b=1, c=-1.
    const m = 40;
    if (rotate) {
        tkhd.writeInt32BE(65536, m + 4);
        tkhd.writeInt32BE(-65536, m + 12);
    } else {
        tkhd.writeInt32BE(65536, m);
        tkhd.writeInt32BE(65536, m + 16);
    }
    tkhd.writeUInt32BE(width * 65536, 76);
    tkhd.writeUInt32BE(height * 65536, 80);
    const hdlr = Buffer.alloc(24);
    hdlr.write('vide', 8, 'latin1');
    const moov = box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd), box('mdia', box('hdlr', hdlr))));
    const ftyp = box('ftyp', Buffer.from('mp42\0\0\0\0mp42'));
    const mdat = box('mdat', Buffer.alloc(256, 7));
    return Buffer.concat(moovLast ? [ftyp, mdat, moov] : [ftyp, moov, mdat]);
}

test('MP4: длительность, размер кадра, поворот и правило Shorts', async t => {
    assert.deepEqual(parseMoov(mp4()), {duration: 30, width: 1080, height: 1920, rotated: false});
    const turned = parseMoov(mp4({width: 1920, height: 1080, rotate: true}));
    assert.deepEqual({w: turned.width, h: turned.height, r: turned.rotated}, {w: 1080, h: 1920, r: true}, 'кадр «лёжа» с поворотом — вертикальный');
    assert.equal(shortsProblem({duration: 179.9, width: 1080, height: 1920}), null);
    assert.equal(shortsProblem({duration: 60, width: 1080, height: 1080}), null, 'квадрат подходит');
    assert.match(shortsProblem({duration: 200, width: 1080, height: 1920}), /200 с/);
    assert.match(shortsProblem({duration: 30, width: 1920, height: 1080}), /горизонтальный/);
    assert.equal(shortsProblem(null), null, 'неизвестное не блокирует');

    const dir = await mkdtemp(path.join(tmpdir(), 'yt-mp4-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const file = path.join(dir, 'v.mp4');
    await writeFile(file, mp4({seconds: 61.5, moovLast: true}));
    assert.deepEqual(await probeMp4(file), {duration: 61.5, width: 1080, height: 1920, rotated: false}, 'moov в конце файла тоже находится');
});

test('Метаданные: название из описания, без < >, лимиты и отложенный выход', () => {
    const meta = checkMeta({description: '\nКонтент-завод <за 5 минут>\n#shorts #ai'});
    assert.equal(meta.title, 'Контент-завод за 5 минут');
    assert.equal(meta.description, '\nКонтент-завод за 5 минут\n#shorts #ai');
    assert.deepEqual({p: meta.privacyStatus, k: meta.madeForKids, s: meta.shorts, c: meta.categoryId}, {p: 'public', k: false, s: true, c: '22'});
    assert.equal(checkMeta({description: 'я'.repeat(150)}).title.length, 100);
    assert.throws(() => checkMeta({}), /title/);
    assert.throws(() => checkMeta({title: 'x', privacyStatus: 'hidden'}), /privacyStatus/);
    assert.throws(() => checkMeta({title: 'x', tags: ['a,b']}), /tags/);
    assert.throws(() => checkMeta({title: 'x', tags: Array(60).fill('десятьбукв')}), /tags/);
    assert.throws(() => checkMeta({title: 'x', madeForKids: 'нет'}), /madeForKids/);

    const at = Date.parse('2026-12-31T10:00:00Z');
    const body = videoResource(checkMeta({title: 'T', tags: ['ai'], containsSyntheticMedia: true}), at);
    assert.deepEqual(body.status, {privacyStatus: 'private', publishAt: '2026-12-31T10:00:00.000Z', selfDeclaredMadeForKids: false, containsSyntheticMedia: true});
    assert.deepEqual(body.snippet, {title: 'T', description: '', categoryId: '22', tags: ['ai']});
});

function fakeYt({failFirstUpload, unauthorizedOnce, offset = 100} = {}) {
    const calls = [];
    let uploads = 0, unauthorized = unauthorizedOnce;
    return {
        calls,
        authUrl: params => `https://accounts.google.com/auth?${new URLSearchParams(params)}`,
        exchangeCode: async params => (calls.push({op: 'exchange', ...params}), {
            access_token: 'ya29.first', refresh_token: '1//refresh', expires_in: 3599,
            scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly'
        }),
        refresh: async params => (calls.push({op: 'refresh', ...params}), {access_token: 'ya29.fresh' + calls.length, expires_in: 3599}),
        get: async (p, params, {token}) => {
            calls.push({op: 'get', path: p, params, token});
            if (p === 'channels') return {items: [{id: 'UC123', snippet: {title: 'Тестовый канал', customUrl: '@test'}}]};
            if (p === 'videos') return {items: [{id: params.id, snippet: {title: 'T'}, status: {privacyStatus: 'public', uploadStatus: 'processed'}, processingDetails: {processingStatus: 'succeeded'}}]};
            return {};
        },
        startUpload: async ({token, metadata, size}) => {
            calls.push({op: 'start', token, metadata, size});
            if (unauthorized) {
                unauthorized = false;
                throw new YoutubeError(401, 'authError', 'Invalid Credentials', 'upload');
            }
            return 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=S1';
        },
        uploadOffset: async (url, size) => (calls.push({op: 'offset', size}), {offset}),
        uploadBytes: async (url, blob, from) => {
            calls.push({op: 'bytes', from, size: blob.size, bytes: Buffer.from(await blob.slice(from).arrayBuffer())});
            if (failFirstUpload && uploads++ === 0) throw new TypeError('fetch failed');
            return {id: VIDEO_ID, status: {privacyStatus: 'public'}};
        }
    };
}

async function setup({yt = fakeYt(), probe, connect = true} = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'yt-test-'));
    const state = {}, logs = [];
    let handler = null, closed = 0;
    const service = createYoutube({
        state, persist() {}, yt, uploadsDir: dir, envClient: () => CLIENT, log: (...a) => logs.push(a),
        now: () => Date.parse('2026-12-25T00:00:00Z'), sleep: async () => {}, probe: probe || (async () => ({duration: 30, width: 1080, height: 1920})),
        listen: async h => (handler = h, {server: {close: () => closed++}, port: 49152})
    });
    const ctx = {service, state, yt, dir, logs, callback: url => handler(new URL(url)), closed: () => closed, cleanup: () => rm(dir, {recursive: true, force: true})};
    if (connect) {
        const {authUrl} = await service.connect();
        const stateToken = new URL(authUrl).searchParams.get('state');
        const r = await ctx.callback(`http://127.0.0.1:49152/?state=${stateToken}&code=4/abc`);
        assert.equal(r.ok, true, r.text);
    }
    return ctx;
}

test('Подключение: PKCE, loopback, проверка state, канал и ключ канала', async () => {
    const ctx = await setup({connect: false});
    assert.throws(() => ctx.service.publish({videoUrl: 'https://a/v.mp4', title: 'x'}), /не подключён/);
    const {authUrl} = await ctx.service.connect();
    const q = new URL(authUrl).searchParams;
    assert.equal(q.get('redirectUri'), 'http://127.0.0.1:49152');
    assert.match(q.get('challenge'), /^[\w-]{43}$/);
    assert.equal(ctx.service.status().connecting, true);
    const wrong = await ctx.callback('http://127.0.0.1:49152/?state=чужой&code=4/x');
    assert.equal(wrong.ok, false, 'чужой state не принимается');
    const r = await ctx.callback(`http://127.0.0.1:49152/?state=${q.get('state')}&code=4/abc`);
    assert.equal(r.ok, true, r.text);
    const exchange = ctx.yt.calls.find(c => c.op === 'exchange');
    assert.equal(exchange.redirectUri, 'http://127.0.0.1:49152');
    assert.match(exchange.verifier, /^[\w-]{64}$/);
    const s = ctx.service.status();
    assert.deepEqual({c: s.connected, id: s.channel.id, src: s.clientSource, w: s.connecting}, {c: true, id: 'UC123', src: 'env', w: false});
    assert.equal(ctx.state.refreshToken, '1//refresh');
    assert.equal(ctx.closed(), 1, 'временный адрес закрыт');
    ctx.service.disconnect();
    assert.equal(ctx.service.status().connected, false);
    await ctx.cleanup();
});

test('Отказ в окне Google и ввод ключей в интерфейсе при ключах из .env', async () => {
    const ctx = await setup({connect: false});
    const {authUrl} = await ctx.service.connect();
    const r = await ctx.callback(`http://127.0.0.1:49152/?state=${new URL(authUrl).searchParams.get('state')}&error=access_denied`);
    assert.equal(r.ok, false);
    assert.match(ctx.service.status().connectError, /отменён/);
    await assert.rejects(ctx.service.connect({clientId: CLIENT.clientId, clientSecret: CLIENT.clientSecret}), /\.env/);
    await ctx.cleanup();
});

test('Shorts с диска: проверка, загрузка, ссылка на Shorts, удаление файла и повтор по ключу', async () => {
    const ctx = await setup();
    const bytes = mp4();
    const upload = await ctx.service.saveUpload(Readable.from([bytes]), {by: 'agent-1', size: bytes.length});
    assert.equal(upload.file, undefined, 'путь к файлу наружу не отдаётся');
    const p = ctx.service.publish({uploadId: upload.id, description: 'Рилс про ИИ\n#shorts', containsSyntheticMedia: true, idempotencyKey: 'y1'}, 'agent-1');
    assert.equal(p.status, 'queued');
    await ctx.service.idle();
    const done = ctx.service.publication(p.id);
    assert.equal(done.status, 'published', done.error);
    assert.equal(done.url, `https://www.youtube.com/shorts/${VIDEO_ID}`);
    assert.equal(done.uploadUrl, undefined, 'адрес сессии загрузки наружу не отдаётся');
    const start = ctx.yt.calls.find(c => c.op === 'start');
    assert.equal(start.metadata.snippet.title, 'Рилс про ИИ');
    assert.equal(start.metadata.status.containsSyntheticMedia, true);
    assert.deepEqual(ctx.yt.calls.find(c => c.op === 'bytes').bytes, bytes);
    assert.deepEqual(await readdir(ctx.dir), []);
    assert.equal(ctx.service.publish({uploadId: 'x', title: 'x', idempotencyKey: 'y1'}, 'agent-1').id, p.id, 'повтор по ключу не создаёт вторую');
    assert.equal(ctx.service.publications({by: 'agent-2'}).length, 0, 'чужие загрузки не видны');
    assert.throws(() => ctx.service.publication(p.id, {by: 'agent-2'}), /не найдена/);
    await ctx.cleanup();
});

test('Обрыв загрузки: Monitor спрашивает смещение и докачивает остаток', async () => {
    const ctx = await setup({yt: fakeYt({failFirstUpload: true, offset: 100})});
    const bytes = mp4();
    const upload = await ctx.service.saveUpload(Readable.from([bytes]), {by: 'owner'});
    const p = ctx.service.publish({uploadId: upload.id, title: 'Докачка'});
    await ctx.service.idle();
    assert.equal(ctx.service.publication(p.id).status, 'published', ctx.service.publication(p.id).error);
    const parts = ctx.yt.calls.filter(c => c.op === 'bytes');
    assert.deepEqual(parts.map(c => c.from), [0, 100]);
    assert.deepEqual(parts[1].bytes, bytes.subarray(100));
    assert.equal(ctx.yt.calls.filter(c => c.op === 'start').length, 1, 'новая сессия не создаётся');
    await ctx.cleanup();
});

test('Истёкший ключ доступа обновляется, а видео не для Shorts не загружается', async () => {
    const ctx = await setup({yt: fakeYt({unauthorizedOnce: true}), probe: async () => ({duration: 30, width: 1920, height: 1080})});
    const bytes = mp4();
    const a = await ctx.service.saveUpload(Readable.from([bytes]), {by: 'owner'});
    const landscape = ctx.service.publish({uploadId: a.id, title: 'Горизонтальное'});
    await ctx.service.idle();
    const failed = ctx.service.publication(landscape.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /Не Shorts: кадр горизонтальный.*shorts: false/);
    assert.equal(ctx.yt.calls.filter(c => c.op === 'start').length, 0, 'в YouTube ничего не ушло');

    const b = await ctx.service.saveUpload(Readable.from([bytes]), {by: 'owner'});
    const regular = ctx.service.publish({uploadId: b.id, title: 'Обычное', shorts: false});
    await ctx.service.idle();
    const done = ctx.service.publication(regular.id);
    assert.equal(done.status, 'published', done.error);
    assert.equal(done.url, `https://www.youtube.com/watch?v=${VIDEO_ID}`);
    assert.equal(ctx.yt.calls.filter(c => c.op === 'refresh').length, 1, 'ключ обновлён после 401');
    const starts = ctx.yt.calls.filter(c => c.op === 'start');
    assert.deepEqual(starts.map(c => c.token), ['ya29.first', starts[1].token]);
    assert.notEqual(starts[1].token, 'ya29.first');

    assert.throws(() => ctx.service.cancel(regular.id), /упавшую/);
    assert.equal(ctx.service.cancel(landscape.id).status, 'cancelled');
    await ctx.cleanup();
});

test('Загрузка: только видео, чужой uploadId недоступен, нужен источник', async () => {
    const ctx = await setup();
    await assert.rejects(ctx.service.saveUpload(Readable.from([Buffer.from('\x89PNG\r\n\x1a\n0000')])), /MP4 или MOV/);
    const upload = await ctx.service.saveUpload(Readable.from([mp4()]), {by: 'agent-1'});
    assert.throws(() => ctx.service.publish({uploadId: upload.id, title: 'x'}, 'agent-2'), /другим агентом/);
    assert.throws(() => ctx.service.publish({title: 'x'}), /uploadId/);
    assert.throws(() => ctx.service.publish({videoUrl: 'http://a/v.mp4', title: 'x'}), /https/);
    assert.equal((await ctx.service.video(VIDEO_ID)).processing, 'succeeded');
    await assert.rejects(ctx.service.video('короткий'), /11 символов/);
    await ctx.cleanup();
});

test('Права агента на /v1/youtube: чтение и загрузка раздельно, подключение только владельцу', () => {
    assert.equal(youtubeOperation('/v1/youtube', 'GET'), 'youtube.read');
    assert.equal(youtubeOperation('/v1/youtube/publications/abc-1', 'GET'), 'youtube.read');
    assert.equal(youtubeOperation(`/v1/youtube/videos/${VIDEO_ID}`, 'GET'), 'youtube.read');
    assert.equal(youtubeOperation('/v1/youtube/uploads', 'POST'), 'youtube.publish');
    assert.equal(youtubeOperation('/v1/youtube/publications/abc-1/retry', 'POST'), 'youtube.publish');
    assert.equal(youtubeOperation('/v1/youtube/connect', 'POST'), undefined);
    assert.equal(youtubeOperation('/v1/instagram', 'GET'), null);
    assert.equal(operationFor({path: '/v1/youtube/publications', method: 'POST'}), 'youtube.publish');
    assert.throws(() => operationFor({path: '/v1/youtube/disconnect', method: 'POST'}), e => e.httpStatus === 404);
});

test('Ошибки YouTube: лимит, отозванный доступ, сбой сервера', () => {
    assert.equal(new YoutubeError(403, 'quotaExceeded', 'quota', 'upload').httpStatus, 429);
    assert.equal(new YoutubeError(403, 'forbidden', 'no', 'upload').httpStatus, 403);
    const revoked = new YoutubeError(401, 'invalid_grant', 'x', 'OAuth');
    assert.deepEqual({s: revoked.httpStatus, u: revoked.unauthorized}, {s: 403, u: true});
    assert.deepEqual({s: new YoutubeError(503, '', 'x', 'u').httpStatus, t: new YoutubeError(503, '', 'x', 'u').transient}, {s: 502, t: true});
});

test('Ссылка на видео: только публичный https, без адресов компьютера и локальной сети', () => {
    assert.equal(publicVideoUrl('https://cdn.example.com/v.mp4?x=1'), 'https://cdn.example.com/v.mp4?x=1');
    for (const bad of ['http://cdn.example.com/v.mp4', 'https://localhost/v.mp4', 'https://127.0.0.1/v.mp4', 'https://10.0.0.5/v.mp4',
        'https://192.168.1.10/v.mp4', 'https://172.20.0.1/v.mp4', 'https://169.254.169.254/latest', 'https://[::1]/v.mp4',
        'https://[fd00::1]/v.mp4', 'https://router.local/v.mp4', 'https://2130706433/v.mp4', 'https://user:pw@cdn.example.com/v.mp4', 'не ссылка'])
        assert.throws(() => publicVideoUrl(bad), /videoUrl/, bad);
});

test('Видео по ссылке: скачивается, а переадресация в локальную сеть отклоняется', async () => {
    const bytes = mp4();
    const routes = {
        'https://cdn.example.com/ok.mp4': () => new Response(bytes, {status: 200, headers: {'content-length': String(bytes.length)}}),
        'https://cdn.example.com/hop.mp4': () => new Response(null, {status: 302, headers: {location: 'https://cdn.example.com/ok.mp4'}}),
        'https://cdn.example.com/evil.mp4': () => new Response(null, {status: 302, headers: {location: 'http://192.168.1.1/admin'}})
    };
    const fetched = [];
    const yt = fakeYt();
    const dir = await mkdtemp(path.join(tmpdir(), 'yt-url-'));
    let handler;
    const service = createYoutube({
        state: {}, persist() {}, yt, uploadsDir: dir, envClient: () => CLIENT, sleep: async () => {},
        probe: async () => ({duration: 20, width: 720, height: 1280}),
        fetchImpl: async url => (fetched.push(url), routes[url]()),
        listen: async h => (handler = h, {server: {close() {}}, port: 1})
    });
    const {authUrl} = await service.connect();
    await handler(new URL(`http://127.0.0.1:1/?state=${new URL(authUrl).searchParams.get('state')}&code=c`));
    const ok = service.publish({videoUrl: 'https://cdn.example.com/hop.mp4', title: 'По ссылке'});
    const evil = service.publish({videoUrl: 'https://cdn.example.com/evil.mp4', title: 'Плохая'});
    await service.idle();
    assert.equal(service.publication(ok.id).status, 'published', service.publication(ok.id).error);
    assert.deepEqual(yt.calls.find(c => c.op === 'bytes').bytes, bytes);
    assert.equal(service.publication(evil.id).status, 'failed');
    assert.match(service.publication(evil.id).error, /локальной сети/);
    assert.ok(!fetched.includes('http://192.168.1.1/admin'), 'в локальную сеть запрос не ушёл');
    await rm(dir, {recursive: true, force: true});
});
