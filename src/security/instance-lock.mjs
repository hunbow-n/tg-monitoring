import {lstatSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const lockFile = directory => path.join(directory, 'instance.lock');

// PID of a live process holding the lock; null for a missing, corrupt or stale lock.
function holder(file) {
    let pid;
    try {
        if (lstatSync(file).isSymbolicLink()) throw new Error('Symlink lock запрещён.');
        pid = Number(JSON.parse(readFileSync(file)).pid);
    } catch (e) {
        if (e.code === 'ENOENT' || e instanceof SyntaxError) return null;
        throw e;
    }
    // After a reboot the OS may hand our own PID out again.
    if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) return null;
    try {
        process.kill(pid, 0);
    } catch (e) {
        if (e.code === 'ESRCH') return null;
    }
    return pid;
}

export function assertStopped(directory) {
    if (holder(lockFile(directory))) throw new Error('Другой экземпляр работает; остановите его до миграции.');
}

export function acquireInstance(directory) {
    const file = lockFile(directory);
    if (holder(file)) throw new Error('Другой экземпляр Monitor уже запущен.');
    // Stale lock from a crash or SIGKILL. The exclusive create below still rejects a concurrent start.
    rmSync(file, {force: true});
    writeFileSync(file, JSON.stringify({pid: process.pid}), {mode: 0o600, flag: 'wx'});
    return () => {
        try {
            if (JSON.parse(readFileSync(file)).pid === process.pid) unlinkSync(file);
        } catch {
        }
    };
}
