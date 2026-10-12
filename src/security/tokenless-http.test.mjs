import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {issuePairing} from './pairing.mjs';

test('Owner enables tokenless API; chat boundaries, browser protections and keyed scopes remain enforced', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'monitor-tokenless-'));
    const base = 'http://127.0.0.1:17389';
    writeFileSync(path.join(directory, 'selection.json'), JSON.stringify(['-100123']));
    let child;
    async function start() {
        child = spawn(process.execPath, ['src/server.mjs'], {env: {...process.env,
            PORT: '17389', MONITOR_PRIVATE_DIR: directory, MONITOR_MEDIA_DIR: path.join(directory, 'media'),
            MONITOR_STORAGE_MODE: 'development', TELEGRAM_API_ID: '', TELEGRAM_API_HASH: ''},
            stdio: ['ignore', 'pipe', 'pipe']});
        let error = '';
        child.stderr.on('data', b => error += b);
        await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => {throw new Error(error);}),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Startup timeout')), 5000).unref())]);
    }
    async function stop() {
        child.kill();
        if (child.exitCode === null) await once(child, 'exit');
    }
    try {
        await start();
        assert.equal((await fetch(base + '/v1/outbox')).status, 401);
        assert.equal((await fetch(base + '/api/security/tokenless', {method: 'POST'})).status, 401);
        const {code} = issuePairing(directory);
        const login = await fetch(base + '/api/auth/pair', {method: 'POST',
            headers: {Origin: base, 'Content-Type': 'application/json'}, body: JSON.stringify({code})});
        const cookie = login.headers.get('set-cookie').split(';')[0], {csrf} = await login.json();
        const owner = (route, body) => fetch(base + '/api/' + route, {method: body === undefined ? 'GET' : 'POST',
            headers: {Cookie: cookie, 'X-Monitor-Token': csrf, 'Content-Type': 'application/json'},
            ...(body === undefined ? {} : {body: JSON.stringify(body)})});
        assert.equal((await (await owner('security')).json()).tokenlessAccess, false);
        assert.equal((await fetch(base + '/api/security/tokenless', {method: 'POST',
            headers: {Cookie: cookie, 'Content-Type': 'application/json'}, body: '{"enabled":true}'})).status, 403);
        assert.equal((await owner('security/tokenless', {enabled: 'true'})).status, 400);
        assert.equal((await owner('security/tokenless', {enabled: true})).status, 200);
        assert.equal((await fetch(base + '/v1/outbox')).status, 200);
        assert.equal((await fetch(base + '/api/status')).status, 401);
        assert.equal((await fetch(base + '/v1/outbox', {headers: {Origin: 'https://evil.example'}})).status, 403);
        assert.equal((await fetch(base + '/v1/outbox', {headers: {Authorization: 'Bearer invalid'}})).status, 401);
        const post = body => fetch(base + '/v1/messages/delete', {method: 'POST',
            headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
        assert.equal((await post({chatId: '-100999', messageIds: [1]})).status, 403);
        assert.equal((await post({chatId: '-100123', messageIds: [1]})).status, 400); // Authorized; Telegram is offline.
        assert.equal((await fetch(base + '/v1/groups/-100999/topics', {method: 'POST',
            headers: {'Content-Type': 'application/json'}, body: '{"title":"Topic"}'})).status, 403);
        const issued = await (await owner('agents', {name: 'Reader', permissions: ['history.read'],
            groupIds: ['-100123'], expiresAt: Date.now() + 86400000})).json();
        assert.equal((await fetch(base + '/v1/outbox', {headers: {Authorization: 'Bearer ' + issued.key}})).status, 403);
        await stop();
        await start();
        assert.equal((await fetch(base + '/v1/outbox')).status, 200);
        assert.equal((await owner('selection', {ids: []})).status, 200);
        assert.equal((await post({chatId: '-100123', messageIds: [1]})).status, 403);
        assert.equal((await owner('security/tokenless', {enabled: false})).status, 200);
        assert.equal((await fetch(base + '/v1/outbox')).status, 401);
        const audit = await (await owner('security/audit')).json();
        assert.ok(audit.events.some(e => e.type === 'agent.tokenless' && e.result === 'enabled'));
    } finally {
        if (child?.exitCode === null) await stop();
        rmSync(directory, {recursive: true, force: true});
    }
});
