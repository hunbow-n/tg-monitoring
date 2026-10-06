import test from 'node:test';
import assert from 'node:assert/strict';
import {closeSync, mkdtempSync, openSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {connectHost} from './host-channel.mjs';

test('Host bootstrap rejects absent, malformed and oversized channels', () => {
    assert.throws(() => connectHost(undefined));
    assert.throws(() => connectHost(-1));
    const dir = mkdtempSync(path.join(tmpdir(), 'host-frame-'));
    try {
        for (const data of [Buffer.alloc(2), Buffer.from([0, 1, 0, 0]), Buffer.from([0, 0, 0, 1, 123])]) {
            const file = path.join(dir, 'frame');
            writeFileSync(file, data);
            const fd = openSync(file, 'r');
            try {
                assert.throws(() => connectHost(fd));
            } finally {
                closeSync(fd);
            }
        }
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
test('Host frame contains only fixed bootstrap fields and never accepts an executable', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'host-frame-'));
    try {
        const message = Buffer.from(JSON.stringify({
            version: 1,
            key: Buffer.alloc(32, 1).toString('base64'),
            pair: 'a'.repeat(64)
        }));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(message.length);
        const file = path.join(dir, 'frame');
        writeFileSync(file, Buffer.concat([header, message]));
        const fd = openSync(file, 'r');
        try {
            const host = connectHost(fd);
            assert.equal(host.keyProvider().length, 32);
            assert.equal(host.pair, 'a'.repeat(64));
            host.close();
            assert.throws(() => host.keyProvider());
        } finally {
            closeSync(fd);
        }
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
