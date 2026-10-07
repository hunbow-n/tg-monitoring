// Ошибки — в консоль процесса Monitor. Только место и ошибка: тела запросов, тексты и ключи не пишем.
// Понятные отказы (русский текст проверки) — одной строкой, неожиданные сбои — со стеком.
export function logError(where, e) {
    const detail = e?.errorMessage ? e.errorMessage + (e.seconds ? ` (${e.seconds}s)` : '')
        : /[а-яё]/i.test(e?.message || '') ? e.message : e?.stack || e;
    console.error(new Date().toISOString(), where, detail);
}

// Важные и чувствительные операции (то же, что уходит в журнал аудита) — в консоль.
export function logEvent({type, time, actorId, recipientId, result}) {
    console.log(new Date(time).toISOString(), 'AUDIT', type, [actorId && 'by ' + actorId, recipientId && '→ ' + recipientId, result].filter(Boolean).join(' '));
}
