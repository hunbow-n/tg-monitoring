import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

test('Read-only MCP communicates with Monitor over stdio', {skip: process.platform === 'win32'}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'monitor-mcp-test-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const keyFile = join(dir, 'key');
    const key = 'a'.repeat(64);
    let acceptedKey = key;
    const history = {messages: [{id: 17, text: 'Тестовое сообщение'}], lastMessageId: 17};
    const routes = new Map([
        ['/v1/status', {telegramConnected: false}],
        ['/v1/groups', {groups: [{id: '-100123'}]}],
        ['/v1/groups/-100123/history?hours=24&max=100', history],
        ['/v1/jobs?status=all', {jobs: [{id: 'assigned-job'}]}]
    ]);
    const api = createServer((req, res) => {
        const data = routes.get(req.url);
        if (req.headers.authorization !== `Bearer ${acceptedKey}`) res.writeHead(401).end();
        else if (data === undefined) res.writeHead(403).end();
        else res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(data));
    }).listen(0, '127.0.0.1');
    t.after(() => api.close());
    await once(api, 'listening');
    const client = new Client({name: 'monitor-test', version: '0.1.0'});
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dirname, 'mcp.mjs')],
        env: {MONITOR_MCP_KEY_FILE: keyFile, MONITOR_MCP_PORT: String(api.address().port)}
    }));
    const {tools} = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(),
        ['delivery_status', 'edit_message', 'instagram_comments', 'instagram_conversations', 'instagram_insights', 'instagram_media',
            'instagram_moderate', 'instagram_private_reply', 'instagram_publication', 'instagram_publication_action', 'instagram_publish',
            'instagram_reply_comment', 'instagram_send_message', 'instagram_status', 'list_chats', 'list_jobs', 'monitor_status',
            'read_history', 'resolve_chat', 'send_message', 'youtube_publication', 'youtube_publication_action', 'youtube_publish', 'youtube_status']);
    const call = async (name, args, isError = false) => {
        const result = await client.callTool({name, arguments: args});
        assert.equal(result.isError, isError);
        return JSON.parse(result.content[0].text);
    };
    assert.deepEqual(await call('monitor_status', {}, true), {status: 'key_file_invalid'});
    await writeFile(keyFile, key, {mode: 0o600});
    assert.deepEqual(await call('monitor_status', {}), {status: 'telegram_disconnected'});
    routes.set('/v1/status', {telegramConnected: true});
    assert.deepEqual(await call('monitor_status', {}), {status: 'ok'});
    assert.deepEqual(await call('list_chats', {}), {groups: [{id: '-100123'}]});
    assert.deepEqual(await call('list_jobs', {}), {jobs: [{id: 'assigned-job'}]});
    assert.deepEqual(await call('read_history', {chatId: '-100123'}), history);
    assert.deepEqual(await call('read_history', {chatId: '-100999'}, true), {status: 'access_denied'});
    acceptedKey = 'b'.repeat(64);
    assert.deepEqual(await call('list_jobs', {}, true), {status: 'key_rejected'});
    await writeFile(keyFile, acceptedKey);
    assert.deepEqual(await call('monitor_status', {}), {status: 'ok'});
    await chmod(keyFile, 0o644);
    assert.deepEqual(await call('monitor_status', {}, true), {status: 'key_file_invalid'});
    await chmod(keyFile, 0o600);
    api.closeAllConnections();
    await new Promise(resolve => api.close(resolve));
    assert.deepEqual(await call('monitor_status', {}, true), {status: 'api_unavailable'});
});

test('MCP takes the key from MONITOR_MCP_KEY and sends, edits and resolves through the API', {skip: process.platform === 'win32'}, async t => {
    const key = 'b'.repeat(64);
    const seen = [];
    const api = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        if (req.headers.authorization !== `Bearer ${key}`) return res.writeHead(401).end();
        seen.push({method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null});
        const json = data => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(data));
        if (req.url === '/v1/resolve?q=%40someone') return json({results: [{input: '@someone', chatId: '42', canSend: true}]});
        if (req.url === '/v1/messages/send') return json({id: 'out-1', status: 'pending'});
        if (req.url === '/v1/messages/edit') return json({ok: true, chatId: '42', messageId: 7});
        if (req.url === '/v1/outbox/out-1') return json({id: 'out-1', status: 'sent', messageId: 7});
        res.writeHead(404, {'Content-Type': 'application/json'}).end(JSON.stringify({error: 'нет'}));
    }).listen(0, '127.0.0.1');
    t.after(() => api.close());
    await once(api, 'listening');
    const client = new Client({name: 'monitor-test', version: '0.1.0'});
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dirname, 'mcp.mjs')],
        env: {MONITOR_MCP_KEY: key, MONITOR_MCP_PORT: String(api.address().port)}
    }));
    const call = async (name, args) => JSON.parse((await client.callTool({name, arguments: args})).content[0].text);

    assert.equal((await call('resolve_chat', {query: '@someone'})).results[0].chatId, '42');
    assert.equal((await call('send_message', {recipient: '@someone', text: 'Привет', idempotencyKey: 'k1'})).id, 'out-1');
    assert.deepEqual(seen.find(r => r.url === '/v1/messages/send').body, {recipient: '@someone', text: 'Привет', idempotencyKey: 'k1', replyToMessageId: 0});
    assert.equal((await call('delivery_status', {id: 'out-1'})).status, 'sent');
    await call('edit_message', {chatId: '@someone', messageId: 7, replace: [{find: 'Привет', with: 'Привет!'}]});
    assert.deepEqual(seen.find(r => r.url === '/v1/messages/edit').body, {chatId: '@someone', messageId: 7, replace: [{find: 'Привет', with: 'Привет!'}]});
    const bad = await client.callTool({name: 'edit_message', arguments: {chatId: '@someone', messageId: 7}});
    assert.equal(bad.isError, true);
});

test('MCP publishes a reel: reads the local video, uploads raw bytes, then creates the publication', {skip: process.platform === 'win32'}, async t => {
    const key = 'c'.repeat(64);
    const seen = [];
    const dir = await mkdtemp(join(tmpdir(), 'mcp-ig-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const video = join(dir, 'reel.mp4'), bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(64, 7)]);
    await writeFile(video, bytes);
    const api = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks);
        seen.push({url: req.url, type: req.headers['content-type'], raw});
        const json = data => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(data));
        if (req.url === '/v1/instagram/uploads') return json({id: 'up-1', size: raw.length});
        if (req.url === '/v1/instagram/publications') return json({id: 'pub-1', status: 'queued', ...JSON.parse(raw)});
        res.writeHead(404, {'Content-Type': 'application/json'}).end(JSON.stringify({error: 'нет'}));
    }).listen(0, '127.0.0.1');
    t.after(() => api.close());
    await once(api, 'listening');
    const client = new Client({name: 'monitor-test', version: '0.1.0'});
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dirname, 'mcp.mjs')],
        env: {MONITOR_MCP_KEY: key, MONITOR_MCP_PORT: String(api.address().port)}
    }));
    const call = async args => client.callTool({name: 'instagram_publish', arguments: args});

    const ok = await call({type: 'reel', caption: 'Новый рилс', media: [{path: video}], idempotencyKey: 'reel-1'});
    assert.equal(ok.isError, false);
    assert.equal(JSON.parse(ok.content[0].text).id, 'pub-1');
    assert.equal(seen[0].type, 'video/mp4');
    assert.deepEqual(seen[0].raw, bytes);
    assert.deepEqual(JSON.parse(seen[1].raw), {type: 'reel', caption: 'Новый рилс', idempotencyKey: 'reel-1', media: [{uploadId: 'up-1'}]});
    const notVideo = await call({type: 'reel', media: [{path: join(dir, 'notes.txt')}], idempotencyKey: 'reel-2'});
    assert.equal(notVideo.isError, true);
    assert.match(JSON.parse(notVideo.content[0].text).error, /mp4 или \.mov/);
    assert.equal(seen.length, 2, 'чужие файлы не отправляются');
});

test('MCP cross-posts a reel to YouTube Shorts: the same file goes to both, YouTube gets the caption', {skip: process.platform === 'win32'}, async t => {
    const key = 'd'.repeat(64);
    const seen = [];
    const dir = await mkdtemp(join(tmpdir(), 'mcp-yt-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const video = join(dir, 'reel.mp4'), bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(64, 9)]);
    await writeFile(video, bytes);
    let youtubeDown = false;
    const api = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks);
        seen.push({url: req.url, raw});
        const json = (data, code = 200) => res.writeHead(code, {'Content-Type': 'application/json'}).end(JSON.stringify(data));
        if (req.url === '/v1/instagram/uploads') return json({id: 'ig-up'});
        if (req.url === '/v1/instagram/publications') return json({id: 'ig-pub', status: 'queued'});
        if (req.url === '/v1/youtube/uploads') return youtubeDown ? json({error: 'YouTube не подключён'}, 409) : json({id: 'yt-up'});
        if (req.url === '/v1/youtube/publications') return json({id: 'yt-pub', status: 'queued', ...JSON.parse(raw)});
        json({error: 'нет'}, 404);
    }).listen(0, '127.0.0.1');
    t.after(() => api.close());
    await once(api, 'listening');
    const client = new Client({name: 'monitor-test', version: '0.1.0'});
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dirname, 'mcp.mjs')],
        env: {MONITOR_MCP_KEY: key, MONITOR_MCP_PORT: String(api.address().port)}
    }));
    const call = async (name, args) => {
        const r = await client.callTool({name, arguments: args});
        return {error: r.isError, data: JSON.parse(r.content[0].text)};
    };

    const both = await call('instagram_publish', {type: 'reel', caption: 'Рилс\n#ai', media: [{path: video}], idempotencyKey: 'r1', youtube: {containsSyntheticMedia: true}});
    assert.equal(both.error, false);
    assert.deepEqual({ig: both.data.instagram.id, yt: both.data.youtube.id}, {ig: 'ig-pub', yt: 'yt-pub'});
    assert.deepEqual(seen.map(s => s.url), ['/v1/instagram/uploads', '/v1/instagram/publications', '/v1/youtube/uploads', '/v1/youtube/publications']);
    assert.deepEqual(seen[2].raw, bytes, 'в YouTube уходит тот же файл');
    assert.deepEqual(JSON.parse(seen[3].raw), {description: 'Рилс\n#ai', containsSyntheticMedia: true, idempotencyKey: 'r1:youtube', uploadId: 'yt-up'});

    youtubeDown = true;
    const partial = await call('instagram_publish', {type: 'reel', media: [{path: video}], idempotencyKey: 'r2', youtube: {title: 'T'}});
    assert.equal(partial.error, true);
    assert.equal(partial.data.instagram.id, 'ig-pub', 'результат Instagram не теряется');
    assert.match(partial.data.youtubeError.error, /не подключён/);

    const photo = await call('instagram_publish', {type: 'image', media: [{imageUrl: 'https://a/1.jpg'}], idempotencyKey: 'p1', youtube: {}});
    assert.equal(photo.error, true);
    assert.match(photo.data.error, /только для рилса/);

    const direct = await call('youtube_publish', {videoUrl: 'https://cdn.example/v.mp4', title: 'Shorts', idempotencyKey: 'y1'});
    assert.equal(direct.error, false);
    assert.equal(direct.data.videoUrl, 'https://cdn.example/v.mp4');
    assert.equal((await call('youtube_publish', {title: 'x', idempotencyKey: 'y2'})).error, true, 'без видео не публикуется');
});
