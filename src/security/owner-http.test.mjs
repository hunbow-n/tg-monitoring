import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {issuePairing} from './pairing.mjs';

test('Native localhost client cannot bootstrap owner authority or read private API', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'monitor-owner-'));
    const child = spawn(process.execPath, ['src/server.mjs'], {
        env: {
            ...process.env,
            PORT: '17374',
            MONITOR_PRIVATE_DIR: directory,
            TELEGRAM_API_ID: '',
            TELEGRAM_API_HASH: ''
        }, stdio: ['ignore', 'pipe', 'pipe']
    });
    try {
        await Promise.race([once(child.stdout, 'data'), new Promise((_, reject) => setTimeout(() => reject(new Error('Startup timeout')), 5000).unref())]);
        for (const method of ['GET', 'HEAD']) for (const route of ['status', 'outbox', 'findings', 'content', 'content/posts', 'content/tasks']) {
            const response = await fetch('http://127.0.0.1:17374/api/' + route, {method});
            assert.equal(response.status, 401, method + ' ' + route);
            assert.ok(!(await response.text()).includes('token'));
        }
        assert.equal((await fetch('http://127.0.0.1:17374/api/messages/send', {method: 'POST'})).status, 401);
        const base = 'http://127.0.0.1:17374';
        const {code} = issuePairing(directory);
        const login = await fetch(base + '/api/auth/pair', {
            method: 'POST',
            headers: {Origin: base, 'Content-Type': 'application/json'},
            body: JSON.stringify({code})
        });
        const cookie = login.headers.get('set-cookie').split(';')[0], {csrf} = await login.json();
        const issued = await fetch(base + '/api/agents', {
            method: 'POST',
            headers: {Cookie: cookie, 'X-Monitor-Token': csrf, 'Content-Type': 'application/json'},
            body: JSON.stringify({
                name: 'Draft only',
                permissions: ['content.prepare'],
                groupIds: [],
                expiresAt: Date.now() + 86400000
            })
        });
        assert.equal(issued.status, 200);
        const {key} = await issued.json();
        const headers = {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'};
        assert.equal((await fetch(base + '/v1/content/posts', {headers})).status, 200);
        assert.equal((await fetch(base + '/api/status', {headers})).status, 401);
        assert.equal((await fetch(base + '/v1/messages/send', {method: 'POST', headers, body: '{}'})).status, 403);
        assert.equal((await fetch(base + '/api/agent-key/reveal', {
            method: 'POST',
            headers: {Cookie: cookie, 'X-Monitor-Token': csrf}
        })).status, 404);
    } finally {
        child.kill();
        if (child.exitCode === null) await once(child, 'exit');
        rmSync(directory, {recursive: true, force: true});
    }
});

test('Owner login survives restart; agents cannot read owner drafts or another agent media', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'monitor-boundaries-')), base = 'http://127.0.0.1:17376';
    let child;

    async function start() {
        child = spawn(process.execPath, ['src/server.mjs'], {
            env: {
                ...process.env,
                PORT: '17376',
                MONITOR_PRIVATE_DIR: directory,
                MONITOR_MEDIA_DIR: path.join(directory, 'media'),
                MONITOR_STORAGE_MODE: 'development',
                TELEGRAM_API_ID: '',
                TELEGRAM_API_HASH: ''
            }, stdio: ['ignore', 'pipe', 'pipe']
        });
        let error = '';
        child.stderr.on('data', b => error += b);
        await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => {
            throw new Error(error)
        }), new Promise((_, reject) => setTimeout(() => reject(new Error('Startup timeout')), 5000).unref())]);
    }

    async function stop() {
        child.kill();
        if (child.exitCode === null) await once(child, 'exit');
    }

    try {
        await start();
        for (const url of ['/API/status', '/V1/groups', '/%61pi/status', '//api/status', '/api/status/']) assert.notEqual((await fetch(base + url)).status, 200, url);
        const {code} = issuePairing(directory);
        const paired = await fetch(base + '/api/auth/pair', {
            method: 'POST',
            headers: {Origin: base, 'Content-Type': 'application/json'},
            body: JSON.stringify({code})
        });
        const cookie = paired.headers.get('set-cookie').split(';')[0], {csrf} = await paired.json();
        const owner = (url, input) => fetch(base + '/api/' + url, {
            method: input === undefined ? 'GET' : 'POST',
            headers: {
                Cookie: cookie,
                'X-Monitor-Token': csrf,
                'Content-Type': 'application/json'
            }, ...(input === undefined ? {} : {body: JSON.stringify(input)})
        });
        assert.equal((await fetch(base + '/api/agents', {
            method: 'POST',
            headers: {Cookie: cookie, 'Content-Type': 'application/json'},
            body: '{}'
        })).status, 403);
        const issue = name => owner('agents', {
            name,
            permissions: ['content.prepare'],
            groupIds: [],
            expiresAt: Date.now() + 86400000
        }).then(r => r.json());
        const a = await issue('A'), b = await issue('B');
        const call = (key, url, input) => fetch(base + '/v1/content/' + url, {
            method: input === undefined ? 'GET' : 'POST',
            headers: {
                Authorization: 'Bearer ' + key,
                'Content-Type': 'application/json'
            }, ...(input === undefined ? {} : {body: JSON.stringify(input)})
        });
        const post = await (await owner('content/posts', {
            title: 'Private owner draft',
            text: 'Owner-only fixture',
            recipient: 'me'
        })).json();
        await owner('content/posts/' + post.id + '/assign', {version: 1, agentId: a.agent.id});
        assert.equal((await call(a.key, 'posts/' + post.id)).status, 403);
        assert.deepEqual((await (await call(a.key, 'posts')).json()).posts, []);
        await owner('content/posts/' + post.id + '/confirm-origin', {version: 1, groupIds: []});
        await owner('security/grants', {kind: 'agent', groupId: 'manual', recipient: a.agent.id});
        assert.equal((await call(a.key, 'posts/' + post.id)).status, 200);
        assert.equal((await call(b.key, 'posts/' + post.id)).status, 403);
        const media = await (await call(a.key, 'media', {base64: 'iVBORw0KGgo='})).json();
        assert.equal((await call(b.key, 'media/' + media.imageId)).status, 403);
        assert.equal((await call(b.key, 'posts', {
            title: 'Leak',
            text: 'x',
            recipient: 'me',
            imageId: media.imageId
        })).status, 403);
        await stop();
        await start();
        assert.equal((await owner('status')).status, 200);
        assert.equal((await owner('auth/csrf')).status, 200);
        await owner('auth/logout', {});
        assert.equal((await owner('status')).status, 401);
    } finally {
        if (child?.exitCode === null) await stop();
        rmSync(directory, {recursive: true, force: true});
    }
});

test('Owner sets a password on first run, logs in with it and resets a forgotten one via pairing', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'monitor-password-')), base = 'http://127.0.0.1:17378';
    const child = spawn(process.execPath, ['src/server.mjs'], {
        env: {...process.env, PORT: '17378', MONITOR_PRIVATE_DIR: directory, TELEGRAM_API_ID: '', TELEGRAM_API_HASH: ''},
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const post = (route, body, extra = {}) => fetch(base + '/api/auth/' + route, {
        method: 'POST', headers: {Origin: base, 'Content-Type': 'application/json', ...extra}, body: JSON.stringify(body)
    });
    const session = async response => {
        const cookie = response.headers.get('set-cookie').split(';')[0], {csrf} = await response.json();
        return {Cookie: cookie, 'X-Monitor-Token': csrf};
    };
    try {
        await Promise.race([once(child.stdout, 'data'), new Promise((_, reject) => setTimeout(() => reject(new Error('Startup timeout')), 5000).unref())]);
        assert.deepEqual(await (await fetch(base + '/api/auth/status')).json(), {authenticated: false, passwordSet: false, passwordSetup: true});
        assert.equal((await post('login', {password: 'first password'})).status, 401);
        assert.equal((await fetch(base + '/api/auth/setup', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{"password":"first password"}'})).status, 403);
        assert.equal((await post('setup', {password: 'short'})).status, 400);
        const created = await post('setup', {password: 'first password'});
        assert.equal(created.status, 200);
        assert.equal((await fetch(base + '/api/status', {headers: await session(created)})).status, 200);
        assert.equal((await post('setup', {password: 'hijack password'})).status, 409);
        const login = await post('login', {password: 'first password'});
        assert.equal(login.status, 200);
        const owner = await session(login);
        assert.equal((await post('password', {password: 'second password'}, owner)).status, 403);
        assert.equal((await post('password', {current: 'first password', password: 'second password'}, owner)).status, 200);
        assert.equal((await post('login', {password: 'first password'})).status, 401);
        // Forgotten password: a pairing session from npm run open may set a new one without the current.
        const paired = await post('pair', {code: issuePairing(directory).code});
        assert.equal((await post('password', {password: 'third password'}, await session(paired))).status, 200);
        assert.equal((await post('login', {password: 'third password'})).status, 200);
    } finally {
        child.kill();
        if (child.exitCode === null) await once(child, 'exit');
        rmSync(directory, {recursive: true, force: true});
    }
});
