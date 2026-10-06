import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {activateMigration, planMigration, stageMigration} from './migration.mjs';
import {createStore} from '../storage.mjs';

test('Migration validates, stages encrypted bytes, verifies unchanged input and preserves plaintext', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'migration-'));
    try {
        writeFileSync(path.join(dir, 'session.json'), JSON.stringify('fixture-session'));
        const plan = planMigration({source: dir}), key = Buffer.alloc(32, 9),
            stage = stageMigration(plan, {keyProvider: () => key});
        assert.equal(readFileSync(path.join(dir, 'session.json'), 'utf8'), '"fixture-session"');
        assert.ok(!readFileSync(path.join(stage.directory, 'session.json')).includes('fixture-session'));
        const result = activateMigration(stage, {keyProvider: () => key});
        assert.equal(createStore({
            directory: result.directory,
            keyProvider: () => key,
            mode: 'protected'
        }).read('session.json'), 'fixture-session');
        assert.throws(() => stageMigration(plan, {keyProvider: () => key}), /активировано/);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
test('Changed input, corrupt stage and symlinks never activate', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'migration-'));
    try {
        writeFileSync(path.join(dir, 'session.json'), '"one"');
        const plan = planMigration({source: dir});
        const key = () => Buffer.alloc(32, 9), stage = stageMigration(plan, {keyProvider: key});
        writeFileSync(path.join(stage.directory, 'session.json'), 'tampered');
        assert.throws(() => activateMigration(stage, {keyProvider: key}));
        writeFileSync(path.join(dir, 'session.json'), '"changed"');
        assert.throws(() => stageMigration(plan, {keyProvider: key}), /измени/);
        symlinkSync(path.join(dir, 'session.json'), path.join(dir, 'credentials.json'));
        assert.throws(() => planMigration({source: dir}), /Symlink/);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
