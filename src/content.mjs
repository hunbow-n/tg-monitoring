import {randomUUID} from 'node:crypto';
import {validateSend} from './outbox.mjs';
import {parseMarkdown} from './telegram/markdown.mjs';
import {mergeProvenance} from './security/policy.mjs';

const active = task => ['pending', 'running'].includes(task.status);
const text = (value, label, max = 12000, optional = false) => {
    if (optional && (value == null || value === '')) return '';
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label}: от 1 до ${max} символов.`);
    return value.trim();
};
const number = (v, min, max, label) => {
    if (!Number.isInteger(v) || v < min || v > max) throw new Error(`Некорректное значение: ${label}.`);
    return v;
};

export function contentUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error('Источник: нужен полный HTTP(S) URL.');
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || (url.port && !['80', '443'].includes(url.port))) throw new Error('Источник: нужен публичный HTTP(S) URL без пароля и нестандартного порта.');
    url.hash = '';
    return url.href;
}

export function nextContentRun(schedule, after) {
    if (!schedule) return null;
    const [hour, minute] = schedule.time.split(':').map(Number);
    // Часовой пояс задаётся явно; расписание не зависит от зоны процесса или браузера.
    const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: schedule.timeZone,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    });
    const parts = value => Object.fromEntries(formatter.formatToParts(value).map(p => [p.type, p.value]));
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    for (let at = Math.floor(after / 60000) * 60000 + 60000; at <= after + 8 * 86400000; at += 60000) {
        const p = parts(at);
        if (+p.hour === hour && +p.minute === minute && schedule.days.includes(days.indexOf(p.weekday))) return at;
    }
    throw new Error('Не удалось рассчитать следующий запуск.');
}

export function validateScenario(input, selection, previous, now = Date.now()) {
    const worker = input.worker || 'agent';
    if (!['agent', 'api', 'ollama'].includes(worker)) throw new Error('Неизвестный исполнитель контента.');
    const sources = input.sources || [];
    if (!Array.isArray(sources) || sources.length > 20) throw new Error('Не больше 20 источников.');
    const normalized = sources.map(source => {
        if (source.type === 'chat') {
            if (!selection.includes(source.groupId)) throw new Error('Выберите разрешённый чат.');
            return {type: 'chat', groupId: source.groupId};
        }
        if (source.type === 'url') return {type: 'url', url: contentUrl(source.url)};
        if (source.type === 'project' && worker === 'agent') return {
            type: 'project',
            description: text(source.description, 'Проект', 2000)
        };
        throw new Error('Поле «Проект или дополнительный контекст» читает только внешний агент. Чаты выбирайте в списке «Чаты», сайты — в поле URL.');
    });
    let schedule = null;
    if (input.schedule) {
        const s = input.schedule;
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time) || !Array.isArray(s.days) || !s.days.length || s.days.some(d => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('Укажите время и дни расписания.');
        if (typeof s.timeZone !== 'string' || !s.timeZone.trim()) throw new Error('Укажите часовой пояс.');
        try {
            new Intl.DateTimeFormat('en', {timeZone: s.timeZone}).format();
        } catch {
            throw new Error('Неизвестный часовой пояс.');
        }
        schedule = {time: s.time, timeZone: s.timeZone, days: [...new Set(s.days)].sort()};
    }
    const image = input.image || 'none';
    if (!['none', 'api', 'agent'].includes(image) || (image === 'agent' && worker !== 'agent')) throw new Error(image === 'agent' ? 'Картинку готовит внешний агент только вместе с текстом: выберите «Внешний агент» в поле «Текст».' : 'Картинка: без картинки, API или внешний агент.');
    if (image === 'api' && !input.imageModel?.trim()) throw new Error('Укажите модель для генерации картинки через API.');
    const recipient = validateSend({
        recipient: input.recipient,
        text: 'x',
        idempotencyKey: 'content-validation'
    }).recipient;
    return {
        id: previous?.id || randomUUID(),
        name: text(input.name, 'Название', 120),
        prompt: text(input.prompt, 'Задание'),
        sources: normalized,
        recipient,
        worker,
        image,
        agentId: input.agentId || null,
        model: text(input.model, 'Модель', 200, true),
        imageModel: text(input.imageModel, 'Модель картинки', 200, true),
        lookbackHours: number(input.lookbackHours ?? 168, 1, 2160, 'период'),
        maxDailyRuns: number(input.maxDailyRuns ?? 3, 1, 20, 'запусков в сутки'),
        maxReviewPosts: number(input.maxReviewPosts ?? 5, 1, 50, 'постов на проверке'),
        maxOutputTokens: number(input.maxOutputTokens ?? 2000, 256, 8000, 'лимит токенов'),
        schedule,
        enabled: input.enabled === true,
        nextRun: schedule ? nextContentRun(schedule, now) : null,
        createdAt: previous?.createdAt || now
    };
}

export function createContent({state, persist, selection, enqueue, cancel, deliveries, now = Date.now}) {
    const publishing = new Set();
    state.posts ||= [];
    state.tasks ||= [];
    state.scenarios ||= [];
    // Outbox is persisted before the editorial record. Recover this link after a crash.
    for (const post of state.posts) if (!post.deliveryId) {
        const delivery = deliveries().filter(d => d.contentPostId === post.id && d.contentVersion === post.version && d.status !== 'cancelled' && !post.releasedDeliveries?.includes(d.id)).at(-1);
        if (delivery) {
            post.deliveryId = delivery.id;
            if (!delivery.approvalExpiresAt) post.approval = {version: post.version, recipient: post.recipient, approvedAt: delivery.createdAt};
        }
    }
    for (const task of state.tasks) if (task.status === 'running') {
        task.status = 'failed';
        task.error = 'Программа перезапустилась во время подготовки. Запустите повторно.';
        task.completedAt = now();
        delete task.claimToken;
    }
    const fail = (message, code = 409) => {
        const e = new Error(message);
        e.httpStatus = code;
        throw e;
    };
    const find = (items, id) => items.find(p => p.id === id) || fail('Запись не найдена.', 404);
    const running = post => state.tasks.some(t => t.postId === post.id && active(t));
    const editable = post => {
        if (publishing.has(post.id)) fail('Публикация уже ставится в очередь.');
        if (post.deliveryId || post.archived) fail('Сначала отмените запланированную отправку или верните пост из архива.');
        if (running(post)) fail('Пост сейчас дорабатывается. Дождитесь результата или отмените задачу.');
    };
    const checkVersion = (post, version) => {
        if (post.version !== version) fail('Версия поста изменилась. Обновите пост и проверьте его снова.');
    };
    const getPost = id => find(state.posts, id);
    const when = (at, timeZone) => new Date(at).toLocaleString('ru-RU', {timeZone, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'});

    function publicPost(post) {
        const delivery = deliveries().find(d => d.id === post.deliveryId);
        const task = state.tasks.filter(t => t.postId === post.id).at(-1);
        const status = post.archived ? 'archived' : delivery ? ({
            awaiting_approval: 'awaiting_approval',
            pending: 'scheduled',
            sending: 'sending',
            sent: 'published',
            failed: 'delivery_failed',
            unknown: 'delivery_unknown',
            cancelled: 'review'
        }[delivery.status] || 'delivery_unknown') : running(post) ? 'working' : post.versions.length ? 'review' : 'failed';
        const versions = post.versions.map(version => {
            const parsed = parseMarkdown(version.text);
            return {
                ...version,
                preview: {
                    message: parsed.message,
                    entities: parsed.entities.map(e => ({
                        className: e.className,
                        offset: e.offset,
                        length: e.length, ...(e.url ? {url: e.url} : {})
                    }))
                }
            };
        });
        return {
            ...post,
            ...(delivery?.approvalDecision === 'approved' ? {
                approval: {version: delivery.contentVersion, recipient: delivery.recipient, approvedAt: delivery.approvalDecidedAt}
            } : {}),
            versions,
            status,
            task: task ? {...task, claimToken: undefined} : null,
            delivery: delivery ? {
                status: delivery.status,
                ...(delivery.approvalExpiresAt ? {approvalExpiresAt: delivery.approvalExpiresAt, approvalDecision: delivery.approvalDecision} : {}),
                sendAt: delivery.sendAt,
                error: delivery.error,
                link: delivery.link,
                messageId: delivery.messageId
            } : null
        };
    }

    function saveVersion(post, input, reason = 'Подготовка') {
        const body = text(input.text, 'Текст', 12000);
        const sources = input.sources ?? post.versions.at(-1)?.sources ?? [];
        if (!Array.isArray(sources) || sources.length > 100) fail('Не больше 100 ссылок на источники.', 400);
        const imageId = input.imageId || null;
        const version = {
            version: post.version + 1,
            title: text(input.title || post.title, 'Заголовок', 200),
            text: body,
            imageId,
            provenance: mergeProvenance((post.versions.length ? post.versions.at(-1).provenance || {unknown: true} : {unknown: false}), input.provenance || {unknown: true}),
            sources: sources.map(s => ({title: text(s.title || s.url, 'Источник', 500), url: contentUrl(s.url)})),
            reason,
            createdAt: now()
        };
        post.version++;
        post.versions.push(version);
        post.title = post.versions.at(-1).title;
        delete post.approval;
        persist();
        return publicPost(post);
    }

    function createPost(input) {
        const recipient = validateSend({recipient: input.recipient, text: 'x', idempotencyKey: 'draft'}).recipient;
        const post = {
            id: randomUUID(),
            agentId: input.agentId || null,
            title: text(input.title, 'Заголовок', 200),
            recipient,
            version: 0,
            versions: [],
            createdAt: now()
        };
        // Validate before mutating state.
        text(input.text, 'Текст', 12000);
        const sources = input.sources ?? [];
        if (!Array.isArray(sources) || sources.length > 100) fail('Некорректные источники.', 400);
        sources.forEach(s => {
            contentUrl(s.url);
            text(s.title || s.url, 'Источник', 500);
        });
        state.posts.push(post);
        return saveVersion(post, input, 'Создан вручную или агентом');
    }

    function addTask(post, fields) {
        const task = {
            id: randomUUID(),
            postId: post.id,
            agentId: post.agentId || null,
            baseVersion: post.version,
            status: 'pending',
            createdAt: now(), ...fields,
            provenance: mergeProvenance((post.versions.length ? post.versions.at(-1).provenance || {unknown: true} : {unknown: false}), {
                groupIds: (fields.sources || []).filter(s => s.type === 'chat').map(s => s.groupId),
                unknown: false
            })
        };
        state.tasks.push(task);
        delete post.approval;
        persist();
        return task;
    }

    function runScenario(id, trigger = 'owner') {
        const scenario = find(state.scenarios, id);
        validateScenario(scenario, selection(), scenario, now());
        const busy = state.tasks.find(t => t.scenarioId === id && active(t));
        const zone = scenario.schedule?.timeZone;
        // Приложение само агента не запускает: pending значит, что задачу ещё никто не забрал.
        if (busy?.status === 'pending') fail(`Ожидает агента с ${when(busy.createdAt, zone)}. Агент запускается отдельно и должен сам забрать задачу; до этого или до отмены в посте новый запуск невозможен.`);
        if (busy) fail(`Агент ${busy.agent || 'API'} готовит пост с ${when(busy.startedAt || busy.createdAt, zone)}. Дождитесь результата или отмените подготовку в посте.`);
        if (state.tasks.filter(t => t.scenarioId === id && t.createdAt > now() - 86400000).length >= scenario.maxDailyRuns) fail('Достигнут лимит запусков за 24 часа.');
        if (state.posts.filter(p => p.scenarioId === id && ['review', 'working', 'delivery_failed', 'delivery_unknown'].includes(publicPost(p).status)).length >= scenario.maxReviewPosts) fail('Очередь проверки заполнена. Разберите готовые посты.');
        const post = {
            id: randomUUID(),
            agentId: scenario.agentId || null,
            scenarioId: id,
            title: scenario.name,
            recipient: scenario.recipient,
            version: 0,
            versions: [],
            createdAt: now()
        };
        state.posts.push(post);
        return addTask(post, {
            scenarioId: id,
            trigger,
            worker: scenario.worker,
            prompt: scenario.prompt,
            sources: scenario.sources,
            model: scenario.model,
            image: scenario.image,
            imageModel: scenario.imageModel,
            lookbackHours: scenario.lookbackHours,
            maxOutputTokens: scenario.maxOutputTokens,
            kind: 'prepare'
        });
    }

    function revise(id, input) {
        const post = getPost(id);
        editable(post);
        checkVersion(post, input.version);
        const worker = input.worker || 'agent', scope = input.scope || 'all';
        if (!['agent', 'api', 'ollama'].includes(worker) || !['all', 'text', 'image'].includes(scope)) fail('Неизвестный исполнитель или область доработки.', 400);
        const previousTask = state.tasks.filter(t => t.postId === id).at(-1);
        const scenario = state.scenarios.find(s => s.id === post.scenarioId);
        const image = scope === 'text' ? 'none' : worker === 'agent' ? 'agent' : 'api';
        const imageModel = text(input.imageModel || scenario?.imageModel || previousTask?.imageModel || '', 'Модель картинки', 200, true);
        if (image === 'api' && !imageModel) fail('Для доработки картинки укажите модель изображения.', 400);
        return addTask(post, {
            worker, scope, kind: 'revise', prompt: text(input.prompt, 'Что изменить'), sources: [], image,
            imageModel, maxOutputTokens: scenario?.maxOutputTokens || 2000,
            model: text(input.model || scenario?.model || '', 'Модель', 200, true), lookbackHours: 168
        });
    }

    function claim(id, agent) {
        const task = find(state.tasks, id);
        if (task.status !== 'pending' || task.worker !== 'agent') fail('Задача не ждёт внешнего агента.');
        const agentName = text(agent || 'agent', 'Агент', 80);
        task.status = 'running';
        task.claimToken = randomUUID();
        task.startedAt = now();
        task.agent = agentName;
        persist();
        return {...task, post: publicPost(getPost(task.postId))};
    }

    function complete(id, input, claimToken, internal = false) {
        const task = find(state.tasks, id), post = getPost(task.postId);
        if (task.status !== 'running' || (!internal && (task.worker !== 'agent' || !claimToken || task.claimToken !== claimToken))) fail('Задача отменена, завершена или принадлежит другому исполнителю.');
        checkVersion(post, task.baseVersion);
        if (input.noMaterial === true) {
            task.status = 'done';
            task.result = 'Недостаточно материала для публикации.';
            if (!post.versions.length) post.archived = true;
        } else {
            const previous = post.versions.at(-1);
            const version = {...input};
            if (task.image === 'agent' && task.scope !== 'text' && !version.imageId) fail('Задание требует картинки. Загрузите её через /media и верните imageId.', 400);
            if (task.scope === 'text') version.imageId = previous?.imageId || null;
            if (task.scope === 'image') {
                if (!version.imageId) fail('Для доработки картинки нужно вернуть изображение.', 400);
                version.text = previous?.text;
                version.title = previous?.title;
                version.sources = previous?.sources;
            }
            version.provenance = mergeProvenance(task.provenance, (previous ? previous.provenance || {unknown: true} : {unknown: false}));
            saveVersion(post, version, task.prompt);
            task.status = 'done';
        }
        task.completedAt = now();
        delete task.claimToken;
        persist();
        return publicPost(post);
    }

    function tick() {
        let changed = false;
        for (const task of state.tasks) if (active(task) && now() - (task.startedAt || task.createdAt) > (task.status === 'pending' ? 7 * 86400000 : 3600000)) {
            task.status = 'failed';
            task.error = 'Исполнитель не вернул результат. Запустите повторно.';
            delete task.claimToken;
            changed = true;
        }
        for (const scenario of state.scenarios) if (scenario.enabled && scenario.nextRun && now() >= scenario.nextRun) {
            try {
                runScenario(scenario.id, 'schedule');
                delete scenario.error;
            } catch (e) {
                scenario.error = `Запуск по расписанию ${when(scenario.nextRun, scenario.schedule.timeZone)} пропущен. ${e.message}`;
            }
            scenario.nextRun = nextContentRun(scenario.schedule, now());
            changed = true;
        }
        if (changed) persist();
    }

    return {
        state, persist, getPost, publicPost, running, claim, complete, runScenario, revise, tick,
        list: () => ({posts: state.posts.map(publicPost).reverse(), scenarios: state.scenarios}),
        createPost,
        edit(id, input) {
            const post = getPost(id);
            editable(post);
            checkVersion(post, input.version);
            return saveVersion(post, input, 'Ручная правка');
        },
        restore(id, input) {
            const post = getPost(id);
            editable(post);
            checkVersion(post, input.version);
            const old = post.versions.find(v => v.version === input.restoreVersion);
            if (!old) fail('Версия не найдена.', 404);
            return saveVersion(post, old, `Возвращена версия ${old.version}`);
        },
        archive(id, input) {
            const post = getPost(id);
            if (post.deliveryId || running(post) || publishing.has(id)) fail('Сначала отмените задачу или отправку.');
            checkVersion(post, input.version);
            post.archived = input.archived !== false;
            persist();
            return publicPost(post);
        },
        cancelTask(id) {
            const task = find(state.tasks, id);
            if (!active(task)) fail('Задача уже завершена.');
            task.status = 'cancelled';
            delete task.claimToken;
            persist();
            return task;
        },
        saveScenario(input, id) {
            const previous = id ? find(state.scenarios, id) : null;
            const scenario = validateScenario(input, selection(), previous, now());
            if (previous) Object.assign(previous, scenario); else state.scenarios.push(scenario);
            persist();
            return scenario;
        },
        async publish(id, input) {
            const post = getPost(id);
            checkVersion(post, input.version);
            // Repeated clicks return the existing delivery without a second send.
            if (post.deliveryId) return publicPost(post);
            if (publishing.has(id)) fail('Публикация уже ставится в очередь.');
            editable(post);
            const current = post.versions.at(-1);
            if (!current) fail('Пост ещё не подготовлен.');
            const rendered = parseMarkdown(current.text).message;
            if (rendered.length > (current.imageId ? 1024 : 4096)) fail(current.imageId ? 'Подпись к фото длиннее 1024 символов. Сократите текст.' : 'Пост длиннее 4096 символов. Сократите текст.', 400);
            publishing.add(id);
            try {
                const record = await enqueue({post, current, sendAt: input.sendAt});
                post.deliveryId = record.id;
                if (!record.approvalExpiresAt) post.approval = {version: post.version, recipient: post.recipient, approvedAt: now()};
                persist();
                return publicPost(post);
            } finally {
                publishing.delete(id);
            }
        },
        cancelDelivery(id, input) {
            const post = getPost(id);
            checkVersion(post, input.version);
            if (!post.deliveryId) fail('Нет отправки.');
            const delivery = deliveries().find(d => d.id === post.deliveryId);
            if (delivery?.status === 'pending') cancel(post.deliveryId); else if (!['failed', 'cancelled'].includes(delivery?.status)) fail('Отправка уже началась или её результат неизвестен. Проверьте Telegram.');
            (post.releasedDeliveries ||= []).push(post.deliveryId);
            delete post.deliveryId;
            delete post.approval;
            persist();
            return publicPost(post);
        }
    };
}
