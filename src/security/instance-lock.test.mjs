import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {acquireInstance, assertStopped} from './instance-lock.mjs';

test('Stale, corrupt or own-PID lock does not block start; a live holder does', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'instance-lock-'));
    const file = path.join(dir, 'instance.lock');
    try {
        const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
        for (const content of [JSON.stringify({pid: deadPid}), '', JSON.stringify({pid: process.pid})]) {
            writeFileSync(file, content);
            assertStopped(dir);
            const release = acquireInstance(dir);
            release();
            assert.equal(existsSync(file), false);
        }
        writeFileSync(file, JSON.stringify({pid: process.ppid}));
        assert.throws(() => acquireInstance(dir), /уже запущен/);
        assert.throws(() => assertStopped(dir), /работает/);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
