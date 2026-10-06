import {randomBytes, timingSafeEqual} from 'node:crypto';
import {chmodSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';

export function issuePairing(directory, {now = Date.now} = {}) {
    const value = {code: randomBytes(32).toString('hex'), expiresAt: now() + 300000};
    const file = path.join(directory, 'pairing.json'), temp = file + '.' + randomBytes(8).toString('hex');
    writeFileSync(temp, JSON.stringify(value), {mode: 0o600, flag: 'wx'});
    renameSync(temp, file);
    chmodSync(file, 0o600);
    return value;
}

export function consumePairing(directory, code, {now = Date.now} = {}) {
    if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) return false;
    const file = path.join(directory, 'pairing.json');
    try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024) return false;
        const value = JSON.parse(readFileSync(file, 'utf8'));
        if (value.expiresAt <= now() || typeof value.code !== 'string' || value.code.length !== code.length || !timingSafeEqual(Buffer.from(code), Buffer.from(value.code))) return false;
        // No async gap between validation and rename: only one server process owns state.
        const claimed = file + '.consumed';
        renameSync(file, claimed);
        unlinkSync(claimed);
        return true;
    } catch (e) {
        if (e.code === 'ENOENT') return false;
        throw e;
    }
}
