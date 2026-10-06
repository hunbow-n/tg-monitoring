import test from 'node:test';
import assert from 'node:assert/strict';
import {applyRetention, retentionPreview} from './retention.mjs';

test('Retention disabled by default; preview protects in-flight and related records and rejects stale state', () => {
    const state = {
        jobs: [{id: 'active', status: 'running', completedAt: 1}, {
            id: 'old',
            status: 'completed',
            completedAt: 1
        }],
        findings: [{id: 'f', jobId: 'active', createdAt: 1}],
        outbox: [{id: 'unknown', status: 'unknown', completedAt: 1}, {id: 'sent', status: 'sent', completedAt: 1}],
        content: {posts: [], tasks: []}
    };
    assert.equal(retentionPreview(state, {}).count, 0);
    const policy = {days: 1, enabled: true}, preview = retentionPreview(state, policy, 200000000);
    assert.equal(preview.count, 2);
    assert.ok(preview.protectedIds.includes('unknown'));
    state.jobs[0].progress = 'changed';
    assert.throws(() => applyRetention(state, policy, preview, () => {
    }, 200000000), /измени/);
    const fresh = retentionPreview(state, policy, 200000000);
    applyRetention(state, policy, fresh, () => {
    }, 200000000);
    assert.equal(state.jobs.length, 1);
    assert.equal(state.findings.length, 1);
    assert.equal(state.outbox.length, 1);
});
test('Retention keeps rule contacts until their per-sender cooldown ends', () => {
    const day = 86400000, now = 100 * day;
    const contact = (id, ageDays, cooldownHours) => ({
        id, source: 'rule', status: 'sent', action: {mode: 'dm', cooldownHours},
        createdAt: now - ageDays * day, completedAt: now - ageDays * day
    });
    const state = {outbox: [contact('cooling', 10, 720), contact('expired', 40, 720), contact('short', 10, 24)]};
    assert.deepEqual(retentionPreview(state, {days: 7, enabled: true}, now).candidates.outbox, ['expired', 'short']);
});
