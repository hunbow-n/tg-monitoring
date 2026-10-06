import {randomUUID} from 'node:crypto';
import {lstatSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';

export function imageExtension(bytes) {
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
    if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpg';
    if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
    throw new Error('Нужна картинка PNG, JPEG или WebP.');
}

export function createContentMedia(directory, {store: storage} = {}) {
    const record = id => path.relative(storage.directory, mediaPath(id)).split(path.sep).join("/");
    const mediaPath = id => {
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}\.(png|jpg|webp)$/.test(id)) throw new Error('Некорректный ID картинки.');
        return path.join(directory, id);
    };

    function store(bytes) {
        if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error('Картинка: от 1 байта до 20 МБ.');
        const id = randomUUID() + '.' + imageExtension(bytes);
        if (storage) storage.writeBytes(record(id), bytes); else writeFileSync(mediaPath(id), bytes, {
            mode: 0o600,
            flag: 'wx'
        });
        return id;
    }

    function read(id) {
        const file = mediaPath(id), stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 20 * 1024 * 1024 + 64) throw new Error('Картинка должна быть обычным файлом до 20 МБ.');
        const bytes = storage ? storage.readBytes(record(id)) : readFileSync(file);
        if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error("Размер картинки превышен.");
        return bytes;
    }

    return {
        path: mediaPath, store, read,
        verify(id) {
            if (id) imageExtension(read(id));
        },
        upload(base64) {
            if (typeof base64 !== 'string' || base64.length > 28 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('Некорректная картинка base64.');
            return store(Buffer.from(base64, 'base64'));
        },
        snapshot: id => store(read(id))
    };
}
