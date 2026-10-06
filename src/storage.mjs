import {chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import path from 'node:path';
import {seal, unseal} from './security/envelope.mjs';

export function createStore({directory, keyProvider, mode = 'development'}) {
    if (!['protected', 'development'].includes(mode)) throw new Error('Неизвестный режим хранилища.');
    if (mode === 'protected' && typeof keyProvider !== 'function') throw new Error('Защищённое хранилище требует доверенный host.');
    mkdirSync(directory, {recursive: true, mode: 0o700});
    if (lstatSync(directory).isSymbolicLink()) throw new Error('Symlink корня хранилища запрещён.');
    chmodSync(directory, 0o700);
    const file = name => {
        if (typeof name !== 'string' || !name || name.split(/[\\/]/).some(p => !p || p === '.' || p === '..') || path.isAbsolute(name)) throw new Error('Некорректная запись хранилища.');
        let current = directory;
        for (const part of name.split('/')) {
            current = path.join(current, part);
            try {
                if (lstatSync(current).isSymbolicLink()) throw new Error('Symlink в хранилище запрещён.');
            } catch (e) {
                if (e.code !== 'ENOENT') throw e;
            }
        }
        return path.join(directory, name);
    };

    function withKey(action) {
        const key = Buffer.from(keyProvider());
        try {
            return action(key);
        } finally {
            key.fill(0);
        }
    }

    function readBytes(name) {
        const bytes = readFileSync(file(name));
        return mode === 'protected' ? withKey(key => unseal(bytes, key, {type: name})) : bytes;
    }

    function writeBytes(name, value) {
        const destination = file(name);
        mkdirSync(path.dirname(destination), {recursive: true, mode: 0o700});
        const bytes = mode === 'protected' ? withKey(key => seal(value, key, {type: name})) : value;
        const temp = destination + '.' + randomBytes(8).toString('hex') + '.tmp';
        writeFileSync(temp, bytes, {mode: 0o600, flag: 'wx'});
        renameSync(temp, destination);
        chmodSync(destination, 0o600);
    }

    return {
        mode, directory, readBytes, writeBytes,
        read(name, fallback) {
            try {
                return JSON.parse(readBytes(name).toString('utf8'));
            } catch (e) {
                if (e.code === 'ENOENT') return fallback;
                throw e;
            }
        },
        write(name, value) {
            writeBytes(name, Buffer.from(JSON.stringify(value)));
        },
    };
}
