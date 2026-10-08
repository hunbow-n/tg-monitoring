import test from 'node:test';
import assert from 'node:assert/strict';
import {applyRetention, retentionPreview, storageUsage} from './retention.mjs';

const day = 86400000, now = 100 * day;
const noop = {persist: () => {}, removeMedia: () => {}};

test('Retention protects in-flight jobs and outbox records and rejects stale previews', () => {
    const state = {
        jobs: [{id: 'active', status: 'running', completedAt: 1}, {id: 'old', status: 'completed', completedAt: 1}],
        findings: [{id: 'f', jobId: 'active'}, {id: 'g', jobId: 'old'}],
        outbox: [{id: 'unknown', status: 'unknown', completedAt: 1}, {id: 'sent', status: 'sent', completedAt: 1}],
        content: {posts: [], tasks: []}
    };
    const jobs = retentionPreview(state, {journal: 'jobs', to: day}, now);
    assert.deepEqual(jobs.candidates, {jobs: ['old'], findings: ['g']});
    state.jobs.push({id: 'late', status: 'completed', completedAt: 2});
    assert.throws(() => applyRetention(state, {journal: 'jobs', to: day}, jobs.version, noop, now), /измени/);
    const fresh = retentionPreview(state, {journal: 'jobs', to: day}, now);
    let persisted;
    applyRetention(state, {journal: 'jobs', to: day}, fresh.version, {...noop, persist: j => persisted = j}, now);
    assert.equal(persisted, 'jobs');
    assert.deepEqual(state.jobs.map(j => j.id), ['active']);
    assert.deepEqual(state.findings.map(f => f.id), ['f']);
    assert.deepEqual(retentionPreview(state, {journal: 'outbox', to: day}, now).candidates.outbox, ['sent']);
    assert.throws(() => retentionPreview(state, {journal: 'outbox', from: 5, to: 5}), /период/);
});

test('Retention keeps rule contacts until their per-sender cooldown ends', () => {
    const contact = (id, ageDays, cooldownHours) => ({
        id, source: 'rule', status: 'sent', action: {mode: 'dm', cooldownHours},
        createdAt: now - ageDays * day, completedAt: now - ageDays * day
    });
    const state = {outbox: [contact('cooling', 10, 720), contact('expired', 40, 720), contact('short', 10, 24)]};
    assert.deepEqual(retentionPreview(state, {journal: 'outbox', to: now - 7 * day}, now).candidates.outbox, ['expired', 'short']);
});

test('Content cleanup by period keeps busy and scheduled posts and their deliveries', () => {
    const post = (id, at, extra = {}) => ({id, createdAt: at, versions: [{imageId: id + '.png', createdAt: at}], ...extra});
    const state = {
        outbox: [{id: 'd1', status: 'sent', contentPostId: 'published', completedAt: day}, {id: 'd2', status: 'pending', contentPostId: 'scheduled'}],
        content: {
            posts: [post('published', day, {deliveryId: 'd1'}), post('scheduled', day, {deliveryId: 'd2'}), post('busy', day), post('recent', 50 * day)],
            tasks: [{id: 't1', postId: 'published', status: 'done'}, {id: 't2', postId: 'busy', status: 'pending'}]
        },
        media: [{id: 'published.png', mtime: day}, {id: 'orphan.png', mtime: day}, {id: 'fresh.png', mtime: now - 1000}]
    };
    const range = {journal: 'content', from: 0, to: 10 * day};
    assert.deepEqual(retentionPreview(state, {journal: 'outbox', to: now}, now).candidates.outbox, []);
    assert.deepEqual(retentionPreview(state, {journal: 'media', to: now}, now).candidates.media, ['orphan.png']);
    applyRetention(state, range, retentionPreview(state, range, now).version, noop, now);
    assert.deepEqual(state.content.posts.map(p => p.id), ['scheduled', 'busy', 'recent']);
    assert.deepEqual(state.content.tasks.map(t => t.id), ['t2']);
    // Удалённый пост освобождает свою отправку и картинку.
    assert.deepEqual(retentionPreview(state, {journal: 'outbox', to: now}, now).candidates.outbox, ['d1']);
    const removed = [];
    const media = {journal: 'media', to: now};
    applyRetention(state, media, retentionPreview(state, media, now).version, {...noop, removeMedia: id => removed.push(id)}, now);
    assert.deepEqual(removed, ['published.png', 'orphan.png']);
});

test('Audit cleanup and storage usage', () => {
    const state = {
        audit: [{type: 'a', time: day}, {type: 'b', time: 20 * day}], outbox: [], jobs: [], findings: [],
        content: {posts: [], tasks: []}, media: []
    };
    const range = {journal: 'audit', to: 10 * day};
    applyRetention(state, range, retentionPreview(state, range, now).version, noop, now);
    assert.deepEqual(state.audit.map(r => r.type), ['b']);
    const audit = storageUsage(state, {audit: 512}).find(j => j.journal === 'audit');
    assert.deepEqual(audit, {journal: 'audit', title: 'Журнал аудита', bytes: 512, records: 1, oldest: 20 * day});
});
