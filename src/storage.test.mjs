import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

test('Encrypted storage binds ciphertext to its record and never treats corruption as missing', async () => {
    const {createStore} = await import('./storage.mjs');
    const dir = mkdtempSync(path.join(tmpdir(), 'store-test-'));
    const key = Buffer.alloc(32, 7);
    try {
        const store = createStore({directory: dir, keyProvider: () => key, mode: 'protected'});
        store.write('session.json', 'sensitive-fixture');
        const first = readFileSync(path.join(dir, 'session.json'));
        assert.ok(!first.includes(Buffer.from('sensitive-fixture')));
        assert.equal(store.read('session.json', ''), 'sensitive-fixture');
        store.write('session.json', 'sensitive-fixture');
        assert.ok(!readFileSync(path.join(dir, 'session.json')).equals(first));
        writeFileSync(path.join(dir, 'other.json'), first);
        assert.throws(() => store.read('other.json', {}));
        first[first.length - 1] ^= 1;
        writeFileSync(path.join(dir, 'session.json'), first);
        assert.throws(() => store.read('session.json', ''));
        assert.deepEqual(store.read('missing.json', []), []);
        assert.throws(() => createStore({directory: dir, mode: 'protected'}));
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
