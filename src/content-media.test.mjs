import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createContentMedia} from './content-media.mjs';
import {readPublicUrl} from './content-sources.mjs';

test('Картинки контента: проверка формата, независимая копия и запрет ссылок на чужие файлы', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'content-media-test-'));
    try {
        const media = createContentMedia(directory),
            png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');
        assert.throws(() => media.upload(Buffer.from('not image').toString('base64')), /PNG/);
        assert.throws(() => media.read('../credentials.json'), /ID/);
        const id = media.upload(png.toString('base64')), snapshot = media.snapshot(id);
        assert.notEqual(snapshot, id);
        assert.deepEqual(media.read(id), media.read(snapshot));
        writeFileSync(media.path(id), 'changed');
        assert.deepEqual(media.read(snapshot), png);
        const symbolic = '00000000-0000-0000-0000-000000000000.png';
        symlinkSync(media.path(snapshot), media.path(symbolic));
        assert.throws(() => media.read(symbolic), /обычным файлом/);
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
});
test('Загрузчик материалов отклоняет локальные адреса до HTTP-запроса', async () => {
    for (const url of ['http://127.0.0.1', 'http://2130706433', 'http://[::1]', 'http://[::ffff:127.0.0.1]', 'http://10.0.0.1']) await assert.rejects(readPublicUrl(url), /публичным сайтом/);
    for (const url of ['file:///etc/passwd', 'http://example.com:1234', 'https://user:password@example.com']) await assert.rejects(readPublicUrl(url), /публичный HTTP/);
});

test('Protected media stays encrypted on disk and snapshots decrypt without plaintext files', async () => {
    const {createStore} = await import('./storage.mjs');
    const {readFileSync} = await import('node:fs');
    const directory = mkdtempSync(path.join(tmpdir(), 'protected-media-'));
    try {
        const store = createStore({directory, mode: 'protected', keyProvider: () => Buffer.alloc(32, 7)});
        const media = createContentMedia(path.join(directory, 'media'), {store});
        const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 42]);
        const id = media.store(png), copy = media.snapshot(id);
        assert.notDeepEqual(readFileSync(media.path(id)), png);
        assert.deepEqual(media.read(copy), png);
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
});
