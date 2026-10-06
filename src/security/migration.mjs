import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {createStore} from '../storage.mjs';
import {acquireInstance, assertStopped} from './instance-lock.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const schemas = {
    'credentials.json': 'object',
    'session.json': 'string',
    'selection.json': 'array',
    'rules.json': 'array',
    'jobs.json': 'array',
    'findings.json': 'array',
    'llm.json': 'object',
    'agents.json': 'object',
    'policy.json': 'object',
    'owner-sessions.json': 'object',
    'outbox.json': 'array',
    'content.json': 'object',
    'audit.json': 'array',
    'retention.json': 'object'
};

export function planMigration({source}) {
    if (lstatSync(source).isSymbolicLink()) throw new Error('Symlink source запрещён.');
    assertStopped(source);
    const files = [], warnings = [];

    function scan(dir, prefix = '') {
        for (const name of readdirSync(dir)) {
            const file = path.join(dir, name), relative = prefix + name, stat = lstatSync(file);
            if (stat.isSymbolicLink()) throw new Error('Symlink в данных запрещён.');
            if (stat.isDirectory()) {
                if (relative === 'media') scan(file, 'media/');
                continue;
            }
            if (!stat.isFile()) throw new Error('Необычный файл данных.');
            if (relative === 'instance.lock' || relative === 'storage-manifest.json') continue;
            const bytes = readFileSync(file);
            if (schemas[relative]) {
                const value = JSON.parse(bytes), type = Array.isArray(value) ? 'array' : typeof value;
                if (type !== schemas[relative] || value === null) throw new Error('Неизвестная схема ' + relative);
            } else if (!/^media\/[a-f0-9-]{36}\.(png|jpg|webp)$/.test(relative)) {
                warnings.push(relative);
                continue;
            }
            files.push({name: relative, bytes: bytes.length, digest: hash(bytes)});
        }
    }

    scan(source);
    return {
        source: path.resolve(source),
        files,
        counts: {
            records: files.filter(f => !f.name.startsWith('media/')).length,
            media: files.filter(f => f.name.startsWith('media/')).length
        },
        bytes: files.reduce((n, f) => n + f.bytes, 0),
        warnings: [...warnings, '.env and backups remain outside this dataset']
    };
}

function unchanged(plan) {
    assertStopped(plan.source);
    for (const f of plan.files) if (hash(readFileSync(path.join(plan.source, f.name))) !== f.digest) throw new Error('Исходные данные изменились.');
}

export function stageMigration(plan, {keyProvider}) {
    unchanged(plan);
    if (existsSync(path.join(plan.source, 'storage-manifest.json'))) throw new Error('Хранилище уже активировано.');
    const release = acquireInstance(plan.source);
    try {
        const id = randomUUID(), directory = path.join(plan.source, 'datasets', id);
        mkdirSync(directory, {recursive: true, mode: 0o700});
        const store = createStore({directory, keyProvider, mode: 'protected'});
        const digests = {};
        for (const f of plan.files) {
            let bytes = readFileSync(path.join(plan.source, f.name));
            if (f.name === 'outbox.json') {
                const records = JSON.parse(bytes);
                for (const row of records) if (row.photoPath) {
                    const relative = path.relative(path.join(plan.source, 'media'), row.photoPath);
                    if (relative.startsWith('..') || path.isAbsolute(relative) || !plan.files.some(f => f.name === 'media/' + relative)) throw new Error('Фото очереди не входит в проверенный dataset.');
                    row.photoPath = path.join(directory, 'media', relative);
                }
                bytes = Buffer.from(JSON.stringify(records));
            }
            digests[f.name] = hash(bytes);
            store.writeBytes(f.name, bytes);
            if (hash(store.readBytes(f.name)) !== digests[f.name]) throw new Error('Readback verification failed.');
        }
        return {id, directory, plan, digests};
    } finally {
        release();
    }
}

export function activateMigration(stage, {keyProvider}) {
    unchanged(stage.plan);
    const release = acquireInstance(stage.plan.source);
    try {
        const store = createStore({directory: stage.directory, keyProvider, mode: 'protected'});
        for (const f of stage.plan.files) if (hash(store.readBytes(f.name)) !== stage.digests[f.name]) throw new Error('Stage verification failed.');
        const manifest = {
            version: 1,
            mode: 'protected',
            dataset: stage.id,
            legacy: stage.plan.files.map(f => ({name: f.name, digest: f.digest}))
        };
        const temp = path.join(stage.plan.source, 'manifest-' + randomUUID() + '.tmp');
        writeFileSync(temp, JSON.stringify(manifest), {mode: 0o600, flag: 'wx'});
        if (existsSync(path.join(stage.plan.source, 'storage-manifest.json'))) throw new Error('Хранилище уже активировано.');
        renameSync(temp, path.join(stage.plan.source, 'storage-manifest.json'));
        return {directory: stage.directory, manifest};
    } finally {
        release();
    }
}

export function activeDataset(source) {
    const file = path.join(source, 'storage-manifest.json');
    if (!existsSync(file)) return source;
    if (lstatSync(file).isSymbolicLink()) throw new Error('Symlink manifest запрещён.');
    const m = JSON.parse(readFileSync(file));
    if (m.version !== 1 || m.mode !== 'protected' || !/^[a-f0-9-]{36}$/.test(m.dataset)) throw new Error('Некорректный manifest.');
    return path.join(source, 'datasets', m.dataset);
}
