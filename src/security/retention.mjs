import {createHash} from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Conservative cleanup: media, content versions and tasks remain until reference-aware cleanup exists.
export function retentionPreview(state, policy, now = Date.now()) {
    const cutoff = now - (Number(policy.days) || 30) * 86400000;
    const protectedIds = new Set((state.jobs || []).filter(j => !['completed', 'failed', 'cancelled'].includes(j.status)).map(j => j.id));
    for (const record of state.outbox || []) if (!['sent', 'failed', 'cancelled'].includes(record.status)) protectedIds.add(record.id);
    for (const task of state.content?.tasks || []) if (['pending', 'running'].includes(task.status)) protectedIds.add(task.id);
    const candidates = {jobs: [], findings: [], outbox: []};
    if (policy.enabled === true && Number.isInteger(policy.days) && policy.days >= 1) {
        for (const j of state.jobs || []) if (!protectedIds.has(j.id) && j.completedAt && j.completedAt < cutoff) candidates.jobs.push(j.id);
        for (const f of state.findings || []) if (candidates.jobs.includes(f.jobId)) candidates.findings.push(f.id);
        // Rule contacts enforce the per-sender cooldown in performActions; keep them until it ends.
        const coolingDown = r => r.source === 'rule' && r.createdAt > now - (r.action?.cooldownHours ?? 720) * 3600000;
        for (const r of state.outbox || []) if (!protectedIds.has(r.id) && r.completedAt && r.completedAt < cutoff && !r.contentPostId && !r.photoPath && !coolingDown(r)) candidates.outbox.push(r.id);
    }
    const counts = Object.fromEntries(Object.entries(candidates).map(([name, ids]) => [name, ids.length]));
    return {
        version: digest({state, policy}),
        candidates,
        counts,
        count: Object.values(counts).reduce((a, b) => a + b, 0),
        protectedIds: [...protectedIds]
    };
}

export function applyRetention(state, policy, preview, persist, now = Date.now()) {
    const current = retentionPreview(state, policy, now);
    // version covers state and policy; candidates also catch the cutoff moving with time.
    if (current.version !== preview.version || JSON.stringify(current.candidates) !== JSON.stringify(preview.candidates)) throw new Error('Данные изменились; обновите предварительный просмотр.');
    for (const [name, ids] of Object.entries(current.candidates)) {
        const rows = state[name];
        if (rows) rows.splice(0, rows.length, ...rows.filter(r => !ids.includes(r.id)));
    }
    persist();
    return current.count;
}
