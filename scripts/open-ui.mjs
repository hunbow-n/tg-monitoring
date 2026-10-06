import {chmodSync, mkdirSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {issuePairing} from '../src/security/pairing.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
    process.loadEnvFile(path.join(root, '.env'));
} catch (e) {
    if (e.code !== 'ENOENT') throw e;
}
if (process.env.MONITOR_STORAGE_MODE === 'protected') throw new Error('Для защищённого запуска используйте приложение Monitor.');
const directory = process.env.MONITOR_PRIVATE_DIR || path.join(root, 'private');
mkdirSync(directory, {recursive: true, mode: 0o700});
chmodSync(directory, 0o700);
const {code} = issuePairing(directory);
const url = `http://127.0.0.1:${Number(process.env.PORT || 7373)}/#pair=${code}`;
const executable = process.platform === 'darwin' ? '/usr/bin/open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
const child = spawn(executable, [url], {stdio: 'ignore'});
child.on('error', () => {
    console.error('Не удалось открыть браузер. Запустите его через доверенный launcher.');
    process.exitCode = 1;
});
