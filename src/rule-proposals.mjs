import {createHash} from 'node:crypto';

// Поля, которые меняются сами по ходу работы правила: они не делают предложение устаревшим и не попадают в разницу.
const volatile = new Set(['nextRun', 'lastMessageId', 'createdAt', 'action.enabledAt']);
// Что и кому правило отправляет, где читает и кто исполняет — владелец должен заметить это в первую очередь.
const risky = path => path.startsWith('action.') || ['groupId', 'topicId', 'agentId', 'worker'].includes(path);

function flatten(value, prefix = '', out = {}) {
    for (const [key, v] of Object.entries(value || {})) {
        const path = prefix + key;
        if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, path + '.', out);
        else if (!volatile.has(path)) out[path] = v;
    }
    return out;
}

// Путь запроса агента → вид предложения. null — такого действия с правилами нет.
export function proposalKind(path) {
    if (path === '/') return {kind: 'create'};
    const m = /^\/([^/]+)(?:\/(run|toggle|delete))?$/.exec(path);
    if (!m || m[1] === 'proposals') return null;
    return {kind: m[2] || 'update', ruleId: decodeURIComponent(m[1])};
}

// Отпечаток правила: если владелец или агент поменяли правило после предложения, принимать его поверх нельзя.
export function ruleStamp(rule) {
    const flat = flatten(rule);
    return createHash('sha256').update(JSON.stringify(Object.keys(flat).sort().map(k => [k, flat[k]]))).digest('hex');
}

export function ruleChanges(before, after) {
    const a = flatten(before), b = flatten(after);
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
        .filter(path => JSON.stringify(a[path]) !== JSON.stringify(b[path]))
        .map(path => ({field: path, before: a[path] ?? null, after: b[path] ?? null, risky: risky(path)}));
}
