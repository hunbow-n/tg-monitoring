import {randomUUID} from 'node:crypto';
import {validateAction} from './outbox.mjs';

export const WORKERS = ['default', 'ollama', 'api', 'agent'];

function validateAnalysis(input, selection) {
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 12000) throw new Error('Промпт: от 1 до 12000 символов.');
    if (!selection.includes(input.groupId)) throw new Error('Выберите разрешённую группу.');
    const topicId = Number(input.topicId || 0);
    if (!Number.isSafeInteger(topicId) || topicId < 0) throw new Error('Некорректный ID топика.');
    const worker = input.worker || 'default';
    if (!WORKERS.includes(worker)) throw new Error('Неизвестный исполнитель.');
    const model = typeof input.model === 'string' ? input.model.trim().slice(0, 200) : '';
    return {prompt: input.prompt.trim(), groupId: input.groupId, topicId, worker, model};
}

export function validateRule(input, selection, existing) {
    const base = {...existing, ...input};
    if (typeof base.name !== 'string' || !base.name.trim() || base.name.length > 120) throw new Error('Название: от 1 до 120 символов.');
    const analysis = validateAnalysis(base, selection);
    const intervalMinutes = Number(base.intervalMinutes);
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 10080) throw new Error('Интервал: от 5 до 10080 минут.');
    const lookbackHours = Number(base.lookbackHours ?? 24);
    if (!Number.isInteger(lookbackHours) || lookbackHours < 1 || lookbackHours > 24 * 30) throw new Error('Первый запуск: глубина от 1 до 720 часов.');
    const now = Date.now();
    const rule = {
        agentId: typeof base.agentId === 'string' ? base.agentId : null,
        id: existing?.id || randomUUID(),
        name: base.name.trim(), ...analysis,
        intervalMinutes,
        lookbackHours,
        // Включение правила — новая граница по времени: не пишем авторам того, что пришло, пока правило было выключено.
        action: validateAction(base.action, existing?.enabled && existing.groupId === base.groupId && existing.topicId === analysis.topicId ? existing.action : undefined),
        enabled: base.enabled === true,
        createdAt: existing?.createdAt || now,
        nextRun: existing && existing.intervalMinutes === intervalMinutes ? existing.nextRun : now + intervalMinutes * 60000,
        lastMessageId: existing?.lastMessageId || 0,
    };
    // Сменили группу или топик — курсор прошлой группы не имеет смысла.
    if (existing && (existing.groupId !== rule.groupId || existing.topicId !== rule.topicId)) rule.lastMessageId = 0;
    return rule;
}

export function makeJob(fields, now = Date.now()) {
    return {id: randomUUID(), status: 'pending', createdAt: now, ...fields};
}

export function enqueueRule(rule, jobs, now = Date.now()) {
    if (jobs.some(j => j.ruleId === rule.id && ['pending', 'running'].includes(j.status))) return null;
    const job = makeJob({
        agentId: rule.agentId || null,
        ruleId: rule.id,
        name: rule.name,
        prompt: rule.prompt,
        groupId: rule.groupId,
        topicId: rule.topicId,
        action: rule.action || {mode: 'none'},
        worker: rule.worker,
        model: rule.model,
        afterId: rule.lastMessageId || 0,
        since: rule.lastMessageId ? 0 : Math.floor(now / 1000) - rule.lookbackHours * 3600,
        source: 'rule',
    }, now);
    jobs.push(job);
    return job;
}

// Разовый разбор (кнопка в интерфейсе или запрос агента) — без правила и без сдвига курсора.
export function adHocJob(input, selection) {
    const analysis = validateAnalysis(input, selection);
    const hours = Number(input.hours ?? 24);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 90) throw new Error('Глубина: от 1 до 2160 часов.');
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 120) : 'Разовый разбор';
    return makeJob({
        agentId: typeof input.agentId === 'string' ? input.agentId : null,
        ruleId: null,
        name, ...analysis,
        afterId: 0,
        since: Math.floor(Date.now() / 1000) - hours * 3600,
        source: input.source || 'manual'
    });
}

// Хвост истории ограничиваем, чтобы файлы не росли бесконечно; незавершённые задачи не трогаем.
export function trimJobs(jobs, keep = 300) {
    const finished = jobs.filter(j => !['pending', 'running'].includes(j.status));
    if (finished.length <= keep) return jobs;
    const drop = new Set(finished.slice(0, finished.length - keep).map(j => j.id));
    return jobs.filter(j => !drop.has(j.id));
}
