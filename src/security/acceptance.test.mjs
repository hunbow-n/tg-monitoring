import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {createStore} from '../storage.mjs';

const base = 'http://127.0.0.1:17377', key = Buffer.alloc(32, 3);
const frame = value => {
    const body = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    return Buffer.concat([header, body]);
};
const pair = code => fetch(base + '/api/auth/pair', {
    method: 'POST',
    headers: {Origin: base, 'Content-Type': 'application/json'},
    body: JSON.stringify({code})
});

async function withProtectedServer(run) {
    const directory = mkdtempSync(path.join(tmpdir(), 'protected-acceptance-'));
    const store = createStore({directory, mode: 'protected', keyProvider: () => key});
    store.write('selection.json', []);
    const child = spawn(process.execPath, ['src/server.mjs'], {
        env: {
            ...process.env,
            PORT: '17377',
            MONITOR_PRIVATE_DIR: directory,
            MONITOR_MEDIA_DIR: path.join(directory, 'media'),
            MONITOR_STORAGE_MODE: 'protected',
            MONITOR_HOST_FD: '0',
            TELEGRAM_API_ID: '',
            TELEGRAM_API_HASH: ''
        }, stdio: ['pipe', 'pipe', 'pipe']
    });
    child.stdin.write(frame({version: 1, key: key.toString('base64'), pair: 'b'.repeat(64)}));
    try {
        let error = '';
        child.stderr.on('data', data => error += data);
        await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => {
            throw new Error(error)
        }), new Promise((_, reject) => setTimeout(() => reject(new Error('Startup timeout')), 5000).unref())]);
        await run({child, directory, store});
    } finally {
        if (child.exitCode === null) {
            child.kill();
            await once(child, 'exit');
        }
        rmSync(directory, {recursive: true, force: true});
    }
}

test('Protected fixture starts via inherited channel, persists encrypted owner state and stops on host loss', () => withProtectedServer(async ({child, directory, store}) => {
    const paired = await pair('b'.repeat(64));
    assert.equal(paired.status, 200);
    const cookie = paired.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(base + '/api/status', {headers: {Cookie: cookie}})).status, 200);
    for (const file of readdirSync(directory).filter(f => f.endsWith('.json'))) assert.equal(readFileSync(path.join(directory, file)).subarray(0, 4).toString(), 'MNT1', file);
    child.stdin.end();
    await once(child, 'exit');
    assert.notEqual(child.exitCode, 0);
    assert.equal(store.read('owner-sessions.json').sessions.length, 1);
}));

test('Reopened host issues a fresh login code; the used code stays dead and a malformed frame stops the server', () => withProtectedServer(async ({child}) => {
    assert.equal((await pair('b'.repeat(64))).status, 200);
    assert.equal((await pair('b'.repeat(64))).status, 401);
    child.stdin.write(frame({version: 1, pair: 'c'.repeat(64)}));
    await sleep(200);
    assert.equal((await pair('c'.repeat(64))).status, 200);
    assert.equal((await pair('c'.repeat(64))).status, 401);
    child.stdin.write(frame({version: 1, pair: 'd'.repeat(64), key: key.toString('base64')}));
    await once(child, 'exit');
    assert.notEqual(child.exitCode, 0);
}));
