import {createHash} from 'node:crypto';

const day = 86400000;
const final = ['sent', 'failed', 'cancelled'];
const active = task => ['pending', 'running'].includes(task.status);

// Журналы, которые владелец может чистить по отдельности.
export const journals = {
    outbox: 'Журнал отправки',
    jobs: 'Задачи анализа и находки',
    content: 'Контент: посты и задачи',
    media: 'Картинки',
    audit: 'Журнал аудита'
};

export function retentionRange(input = {}) {
    const from = input.from == null || input.from === '' ? 0 : Number(input.from), to = Number(input.to);
    if (!journals[input.journal]) throw new Error('Неизвестный журнал.');
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) throw new Error('Укажите корректный период.');
    return {journal: input.journal, from, to};
}

const auditKey = r => `${r.time}:${r.type}:${r.actorId || ''}`;
const postActivity = post => post.versions?.at(-1)?.createdAt || post.createdAt;

// Что можно удалить из журнала за период. Активное, связанное и неопределённое не трогаем.
export function retentionPreview(state, range, now = Date.now()) {
    const {journal, from, to} = retentionRange(range);
    const inRange = at => Number.isFinite(at) && at >= from && at < to;
    const posts = state.content?.posts || [], tasks = state.content?.tasks || [], outbox = state.outbox || [];
    const candidates = {};
    if (journal === 'jobs') {
        candidates.jobs = (state.jobs || []).filter(j => ['completed', 'failed', 'cancelled'].includes(j.status) && inRange(j.completedAt)).map(j => j.id);
        const ids = new Set(candidates.jobs);
        candidates.findings = (state.findings || []).filter(f => ids.has(f.jobId)).map(f => f.id);
    }
    if (journal === 'outbox') {
        const linked = new Set(posts.map(p => p.id));
        // Rule contacts enforce the per-sender cooldown in performActions; keep them until it ends.
        const coolingDown = r => r.source === 'rule' && r.createdAt > now - (r.action?.cooldownHours ?? 720) * 3600000;
        candidates.outbox = outbox.filter(r => final.includes(r.status) && inRange(r.completedAt || r.createdAt) && !linked.has(r.contentPostId) && !coolingDown(r)).map(r => r.id);
    }
    if (journal === 'content') {
        const delivery = new Map(outbox.map(r => [r.id, r]));
        const busy = new Set(tasks.filter(active).map(t => t.postId));
        candidates.posts = posts.filter(p => !busy.has(p.id) && (!p.deliveryId || final.includes(delivery.get(p.deliveryId)?.status ?? 'sent')) && inRange(postActivity(p))).map(p => p.id);
        const ids = new Set(candidates.posts);
        candidates.tasks = tasks.filter(t => ids.has(t.postId)).map(t => t.id);
    }
    if (journal === 'media') {
        const used = new Set([
            ...posts.flatMap(p => p.versions.map(v => v.imageId)),
            ...tasks.map(t => t.generatedImageId),
            ...outbox.map(r => r.photoPath?.split(/[\\/]/).at(-1)),
            ...outbox.map(r => r.documentPath?.split(/[\\/]/).at(-1))
        ]);
        // Агент загружает картинку до сдачи результата: свежие файлы без ссылок ещё могут понадобиться.
        candidates.media = (state.media || []).filter(m => !used.has(m.id) && m.mtime < now - day && inRange(m.mtime)).map(m => m.id);
    }
    if (journal === 'audit') candidates.audit = [...new Set((state.audit || []).filter(r => inRange(r.time)).map(auditKey))];
    const counts = Object.fromEntries(Object.entries(candidates).map(([name, ids]) => [name, ids.length]));
    return {
        journal, from, to, candidates, counts,
        count: Object.values(counts).reduce((a, b) => a + b, 0),
        version: createHash('sha256').update(JSON.stringify({journal, from, to, candidates})).digest('hex')
    };
}

export function applyRetention(state, range, version, {persist, removeMedia}, now = Date.now()) {
    const current = retentionPreview(state, range, now);
    if (current.version !== version) throw new Error('Данные изменились; обновите предварительный просмотр.');
    for (const [name, ids] of Object.entries(current.candidates)) {
        const keys = new Set(ids);
        if (name === 'media') ids.forEach(removeMedia);
        else {
            const rows = name === 'posts' || name === 'tasks' ? state.content[name] : state[name];
            const key = name === 'audit' ? auditKey : r => r.id;
            rows.splice(0, rows.length, ...rows.filter(r => !keys.has(key(r))));
        }
    }
    persist(current.journal);
    return current.count;
}

// Размер на диске, число записей и самая старая запись каждого журнала.
export function storageUsage(state, sizes) {
    const oldest = values => values.filter(Number.isFinite).reduce((a, b) => Math.min(a, b), Infinity);
    const rows = {
        outbox: [state.outbox.length, oldest(state.outbox.map(r => r.completedAt || r.createdAt))],
        jobs: [state.jobs.length + state.findings.length, oldest(state.jobs.map(j => j.completedAt || j.createdAt))],
        content: [state.content.posts.length, oldest(state.content.posts.map(postActivity))],
        media: [state.media.length, oldest(state.media.map(m => m.mtime))],
        audit: [state.audit.length, oldest(state.audit.map(r => r.time))]
    };
    return Object.entries(journals).map(([journal, title]) => ({
        journal, title, bytes: sizes[journal] || 0, records: rows[journal][0],
        oldest: Number.isFinite(rows[journal][1]) ? rows[journal][1] : null
    }));
}
