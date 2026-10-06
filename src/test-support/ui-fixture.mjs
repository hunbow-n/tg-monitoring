import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const directory = mkdtempSync(path.join(tmpdir(), 'monitor-ui-fixture-'));
// Public disposable fixture code; no user session, API keys, chats or outbound connectivity.
writeFileSync(path.join(directory, 'pairing.json'), JSON.stringify({
    code: 'a'.repeat(64),
    expiresAt: Date.now() + 300000
}), {mode: 0o600});
const child = spawn(process.execPath, ['src/server.mjs'], {
    env: {
        ...process.env,
        PORT: '17375',
        MONITOR_PRIVATE_DIR: directory,
        MONITOR_STORAGE_MODE: 'development',
        MONITOR_HOST_FD: '',
        MONITOR_MEDIA_DIR: path.join(directory, 'media'),
        TELEGRAM_API_ID: '',
        TELEGRAM_API_HASH: ''
    }, stdio: ['ignore', 'pipe', 'pipe']
});
child.stdout.on('data', () => console.log('Disposable UI fixture ready on port 17375'));
child.stderr.on('data', data => process.stderr.write(data));
child.on('exit', () => {
    rmSync(directory, {recursive: true, force: true});
    process.exit(0);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill('SIGTERM'));
