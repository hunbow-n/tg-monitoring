const $ = id => document.getElementById(id);
const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
};
const label = (text, input) => {
    const node = el('label', text);
    node.append(input);
    return node;
};
const date = at => at ? new Date(at).toLocaleString('ru-RU') : '—';
const names = {
    review: 'На проверке',
    working: 'В работе',
    awaiting_approval: 'Ожидает решения в журнале отправки',
    scheduled: 'Запланирован',
    sending: 'Отправляется',
    published: 'Опубликован',
    archived: 'В архиве',
    failed: 'Подготовка не завершена',
    delivery_failed: 'Ошибка отправки',
    delivery_unknown: 'Проверьте Telegram'
};

export function initContent({api, action, busy, toast, confirmClick, groups, agents = () => []}) {
    let posts = [], scenarios = [], selectedId = null, editingPost = null, editingScenario = null, lastData = '';
    const link = (title, url) => {
        const a = el('a', title);
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        return a;
    };
    const button = (text, fn, cls = 'secondary small') => {
        const b = el('button', text, cls);
        b.type = 'button';
        b.onclick = () => action(() => busy(b, fn));
        return b;
    };
    const postById = () => posts.find(p => p.id === selectedId);

    async function refresh() {
        const data = await api('content');
        posts = data.posts;
        scenarios = data.scenarios;
        $('contentBadge').textContent = posts.filter(p => p.status === 'review').length;
        $('contentBadge').hidden = !+$('contentBadge').textContent;
        fillChats();
        if (JSON.stringify(data) === lastData) return;
        lastData = JSON.stringify(data);
        renderList();
        renderScenarios();
        // Preserve typed feedback while polling. The server checks the version on submit.
        if (!$('contentDetail').querySelector('form')) renderDetail();
    }

    function fillChats() {
        const select = $('csChats'), key = JSON.stringify(groups());
        if (select.dataset.key === key) return;
        const chosen = new Set([...select.selectedOptions].map(o => o.value));
        select.dataset.key = key;
        select.replaceChildren(...groups().map(g => {
            const o = el('option', g.title || g.id);
            o.value = g.id;
            o.selected = chosen.has(g.id);
            return o;
        }));
    }

    function renderList() {
        const filter = $('contentFilter').value, query = $('contentSearch').value.toLocaleLowerCase();
        const list = posts.filter(p => {
            const status = filter === 'review' ? ['review', 'failed', 'delivery_failed', 'delivery_unknown'].includes(p.status) : filter === 'archive' ? ['archived', 'published'].includes(p.status) : filter === 'scheduled' ? ['scheduled', 'sending'].includes(p.status) : filter === 'all' || p.status === filter;
            return status && (p.title + ' ' + (p.versions.at(-1)?.text || '')).toLocaleLowerCase().includes(query);
        });
        $('contentList').replaceChildren();
        if (!list.length) $('contentList').append(el('p', posts.length ? 'Нет постов с выбранным статусом или текстом.' : 'Постов пока нет. Создайте черновик или запустите сценарий.', 'empty'));
        for (const p of list) {
            const b = button(p.title, async () => {
                selectedId = p.id;
                location.hash = 'content/' + p.id;
                renderList();
                renderDetail();
            }, 'content-item' + (p.id === selectedId ? ' active' : ''));
            b.append(el('small', `${p.task?.status === 'pending' && p.task.worker === 'agent' ? 'Ожидает агента' : names[p.status]} · версия ${p.version}`));
            $('contentList').append(b);
        }
    }

    const mutate = async (path, body) => {
        await api('content/' + path, body);
        await refresh();
        renderDetail();
    };

    function preview(version) {
        const box = el('div', undefined, 'content-preview');
        const rendered = version.preview;
        if (!rendered) {
            box.textContent = version.text;
            return box;
        }
        const boundaries = [...new Set([0, rendered.message.length, ...rendered.entities.flatMap(e => [e.offset, e.offset + e.length])])].sort((a, b) => a - b);
        for (let i = 0; i < boundaries.length - 1; i++) {
            const start = boundaries[i], end = boundaries[i + 1];
            let node = document.createTextNode(rendered.message.slice(start, end));
            for (const entity of rendered.entities.filter(e => e.offset <= start && e.offset + e.length >= end).reverse()) {
                const tags = {
                    MessageEntityBold: 'strong',
                    MessageEntityItalic: 'em',
                    MessageEntityUnderline: 'u',
                    MessageEntityStrike: 's',
                    MessageEntityCode: 'code',
                    MessageEntityPre: 'code',
                    MessageEntityBlockquote: 'span',
                    MessageEntitySpoiler: 'span'
                };
                const wrapper = entity.url ? link('', entity.url) : el(tags[entity.className] || 'span');
                if (entity.className === 'MessageEntitySpoiler') wrapper.title = 'Спойлер';
                wrapper.append(node);
                node = wrapper;
            }
            box.append(node);
        }
        return box;
    }

    function renderDetail() {
        const area = $('contentDetail'), p = postById();
        area.replaceChildren();
        if (!p) {
            area.append(el('p', 'Выберите пост для проверки.', 'empty'));
            return;
        }
        const current = p.versions.at(-1);
        area.append(el('h2', p.title), el('p', `${p.recipient} · ${names[p.status]} · версия ${p.version}`, 'content-meta'));
        if (current?.imageId) {
            const img = el('img');
            img.src = '/api/content/media/' + current.imageId;
            img.alt = 'Иллюстрация поста';
            img.className = 'content-photo';
            area.append(img);
        }
        if (current) area.append(preview(current));
        if (p.task?.status === 'pending') area.append(el('p', p.task.worker === 'agent' ? `Ожидает агента с ${date(p.task.createdAt)}. Приложение само агента не запускает: подключите его через инструкцию в сценариях.` : 'Ждёт подготовки.', 'content-meta'));
        if (p.task?.trigger) area.append(el('p', `Запуск: ${({schedule: 'по расписанию', agent: 'агентом'})[p.task.trigger] || 'вручную'}, ${date(p.task.createdAt)}`, 'muted'));
        if (p.task?.status === 'running') area.append(el('p', p.task.progress || 'Агент готовит пост…', 'content-meta'));
        if (p.task?.error) area.append(el('p', p.task.error, 'bad'));
        if (p.task?.warning) area.append(el('p', p.task.warning, 'muted'));
        if (p.task?.result) area.append(el('p', p.task.result, 'content-meta'));
        if (p.delivery?.error) area.append(el('p', p.delivery.error, 'bad'));
        if (p.delivery?.sendAt) area.append(el('p', 'Время отправки: ' + date(p.delivery.sendAt), 'content-meta'));
        if (p.delivery?.link) area.append(link('Открыть опубликованный пост', p.delivery.link));
        const actions = el('div', undefined, 'actions');
        area.append(actions);
        const editable = !p.deliveryId && !p.archived && p.status !== 'working';
        if (editable && current) {
            actions.append(button('Опубликовать', async () => publishPanel(p), 'small'), button('Изменить текст', async () => openDraft(p)), button('Доработать с ИИ', async () => revisePanel(p)));
        }
        if (p.status === 'working' && p.task) actions.append(button('Отменить подготовку', () => mutate('tasks/' + p.task.id + '/cancel', {})));
        if (p.deliveryId && ['scheduled', 'delivery_failed', 'review'].includes(p.status)) actions.append(button(p.status === 'scheduled' ? 'Отменить отправку' : 'Вернуть на проверку', () => mutate('posts/' + p.id + '/cancel-delivery', {version: p.version})));
        if (p.status === 'delivery_unknown') area.append(el('p', 'Результат отправки неизвестен. Проверьте канал перед повторной публикацией. Автоматического повтора нет.', 'muted'));
        const more = el('details', undefined, 'more'), summary = el('summary', 'Другие действия');
        more.append(summary);
        area.append(more);
        if (editable) {
            more.append(button('В архив', () => mutate('posts/' + p.id + '/archive', {version: p.version})));
        }
        if (p.archived) more.append(button('Вернуть из архива', () => mutate('posts/' + p.id + '/archive', {
            version: p.version,
            archived: false
        })));
        const agentSelect = el('select');
        agentSelect.append(el('option', 'Только владелец'));
        agentSelect.options[0].value = '';
        for (const a of agents().filter(a => a.permissions.includes('content.prepare'))) {
            const o = el('option', a.name);
            o.value = a.id;
            o.selected = a.id === p.agentId;
            agentSelect.append(o);
        }
        more.append(label('Агент этого поста', agentSelect), button('Назначить агента', () => mutate('posts/' + p.id + '/assign', {
            version: p.version,
            agentId: agentSelect.value
        })));
        const origins = el('select');
        origins.multiple = true;
        for (const g of groups()) {
            const o = el('option', g.title || g.id);
            o.value = g.id;
            o.selected = current?.provenance?.groupIds?.includes(g.id);
            origins.append(o);
        }
        more.append(label('Источники всех версий (пусто — ручной текст)', origins), button('Подтвердить происхождение всех версий', () => mutate('posts/' + p.id + '/confirm-origin', {
            version: p.version,
            groupIds: [...origins.selectedOptions].map(o => o.value)
        })));
        more.append(button('Скопировать задание агенту', async () => {
            await navigator.clipboard.writeText(`API: ${location.origin}/v1/content\nИспользуй ранее выданный ключ агента ${p.agentId || '(назначьте агента)'}\nПост: ${p.id}, версия ${p.version}. Прочитай GET /posts/${p.id}. Задача: ${p.task?.id || 'сначала POST /posts/' + p.id + '/revise'}. claimToken обязателен для результата.`);
            toast('Задание скопировано');
        }));
        if (current?.sources.length) {
            const sources = el('details', undefined, 'more');
            sources.append(el('summary', 'Источники (' + current.sources.length + ')'));
            for (const s of current.sources) {
                const row = el('p');
                row.append(link(s.title, s.url));
                sources.append(row);
            }
            area.append(sources);
        }
        const history = el('details', undefined, 'more');
        history.append(el('summary', 'История версий (' + p.versions.length + ')'));
        for (const v of [...p.versions].reverse()) {
            const d = el('details');
            d.append(el('summary', `Версия ${v.version} · ${date(v.createdAt)}`), el('p', v.reason, 'content-meta'), el('div', v.text, 'content-history'));
            if (v.imageId) {
                const img = el('img');
                img.src = '/api/content/media/' + v.imageId;
                img.alt = 'Картинка версии ' + v.version;
                img.className = 'content-photo';
                d.append(img);
            }
            if (editable && v.version !== p.version) d.append(button('Вернуть эту версию', () => mutate('posts/' + p.id + '/restore', {
                version: p.version,
                restoreVersion: v.version
            })));
            history.append(d);
        }
        area.append(history, el('p', 'ID поста: ' + p.id, 'content-meta'));
    }

    function panel() {
        const form = el('form', undefined, 'content-panel');
        $('contentDetail').append(form);
        return form;
    }

    function publishPanel(p) {
        renderDetail();
        const form = panel(), time = el('input');
        time.type = 'datetime-local';
        form.append(el('p', `Одобрить версию ${p.version} для ${p.recipient}. Будут отправлены показанные текст и картинка.`), label('Время (пусто — сейчас)', time));
        const submit = el('button', 'Одобрить и опубликовать');
        submit.type = 'submit';
        form.append(submit, button('Закрыть', async () => renderDetail()));
        time.oninput = () => {
            submit.textContent = time.value ? 'Одобрить и запланировать' : 'Одобрить и опубликовать';
        };
        form.onsubmit = e => {
            e.preventDefault();
            action(() => busy(submit, async () => {
                await mutate('posts/' + p.id + '/publish', {version: p.version, ...(time.value ? {sendAt: new Date(time.value).toISOString()} : {})});
                toast('Одобренная версия поставлена в очередь отправки');
            }));
        };
        time.focus();
    }

    function revisePanel(p) {
        renderDetail();
        const form = panel(), prompt = el('textarea'), worker = el('select'), scope = el('select'),
            imageModel = el('input');
        prompt.rows = 3;
        prompt.required = true;
        prompt.maxLength = 12000;
        prompt.placeholder = 'Что изменить?';
        for (const [value, title] of [['agent', 'Внешний агент'], ['api', 'Модель через API'], ['ollama', 'Локальная модель']]) {
            const o = el('option', title);
            o.value = value;
            worker.append(o);
        }
        worker.value = p.task?.worker || 'agent';
        for (const [value, title] of [['text', 'Только текст'], ['image', 'Только картинку'], ['all', 'Текст и картинку']]) {
            const o = el('option', title);
            o.value = value;
            scope.append(o);
        }
        imageModel.value = p.task?.imageModel || '';
        imageModel.placeholder = 'ID модели вашего API';
        const imageLabel = label('Модель картинки для API', imageModel);
        const update = () => {
            imageLabel.hidden = worker.value === 'agent' || scope.value === 'text';
        };
        worker.onchange = scope.onchange = update;
        update();
        form.append(label('Что изменить?', prompt), label('Исполнитель', worker), label('Доработать', scope), imageLabel);
        const submit = el('button', 'Отправить на доработку');
        submit.type = 'submit';
        form.append(submit, button('Закрыть', async () => renderDetail()));
        form.onsubmit = e => {
            e.preventDefault();
            action(() => busy(submit, async () => {
                await mutate('posts/' + p.id + '/revise', {
                    version: p.version,
                    prompt: prompt.value,
                    worker: worker.value,
                    scope: scope.value,
                    imageModel: imageModel.value
                });
                renderList();
                toast('Задача доработки создана');
            }));
        };
        prompt.focus();
    }

    function openDraft(p = null) {
        editingPost = p;
        $('contentDraftEditor').hidden = false;
        $('contentDraftTitle').textContent = p ? 'Ручная правка' : 'Новый черновик';
        const v = p?.versions.at(-1);
        $('contentTitle').value = v?.title || '';
        $('contentRecipient').value = p?.recipient || '';
        $('contentRecipient').disabled = !!p;
        $('contentText').value = v?.text || '';
        $('contentImageFile').value = '';
        $('contentRemoveImage').checked = false;
        $('contentDraftInfo').textContent = '';
        $('contentDraftEditor').scrollIntoView({behavior: 'smooth'});
    }

    async function upload(file) {
        if (file.size > 20 * 1024 * 1024) throw new Error('Картинка должна быть не больше 20 МБ.');
        const data = await new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(r.result);
            r.onerror = reject;
            r.readAsDataURL(file);
        });
        return (await api('content/media', {base64: data.split(',')[1]})).imageId;
    }

    $('contentDraftForm').onsubmit = e => {
        e.preventDefault();
        action(() => busy(e.submitter, async () => {
            let imageId = $('contentRemoveImage').checked ? null : editingPost?.versions.at(-1)?.imageId || null;
            if ($('contentImageFile').files[0]) imageId = await upload($('contentImageFile').files[0]);
            const body = {
                title: $('contentTitle').value,
                recipient: $('contentRecipient').value,
                text: $('contentText').value,
                imageId
            };
            const post = await api('content/posts' + (editingPost ? '/' + editingPost.id + '/edit' : ''), {...body, ...(editingPost ? {version: editingPost.version} : {})});
            selectedId = post.id;
            location.hash = 'content/' + post.id;
            $('contentDraftEditor').hidden = true;
            await refresh();
            renderList();
            renderDetail();
            toast('Версия сохранена');
        }), 'contentDraftInfo');
    };
    // Разметка parseMarkdown вокруг выделения; повторное нажатие снимает обёртку. execCommand сохраняет Ctrl+Z.
    function format(kind) {
        const t = $('contentText');
        let {selectionStart: s, selectionEnd: e, value: v} = t, text, from, to;
        if (kind === 'quote') {
            s = v.lastIndexOf('\n', s - 1) + 1;
            e = v.indexOf('\n', e) < 0 ? v.length : v.indexOf('\n', e);
            const lines = v.slice(s, e).split('\n'), quoted = lines.every(l => l.startsWith('>'));
            text = lines.map(l => quoted ? l.replace(/^>!? ?/, '') : '> ' + l).join('\n');
            [from, to] = [s, s + text.length];
        } else if (kind === 'link') {
            const sel = v.slice(s, e) || 'текст';
            text = `[${sel}](https://)`;
            [from, to] = e > s ? [s + sel.length + 3, s + text.length - 1] : [s + 1, s + 1 + sel.length];
        } else {
            const sel = v.slice(s, e), m = kind === '`' && sel.includes('\n') ? '```\n' : kind, close = m === '```\n' ? '\n```' : m;
            if (v.slice(s - m.length, s) === m && v.slice(e, e + close.length) === close) {
                [s, e, text] = [s - m.length, e + close.length, sel];
                [from, to] = [s, s + sel.length];
            } else {
                text = m + sel + close;
                [from, to] = [s + m.length, s + m.length + sel.length];
            }
        }
        t.focus();
        t.setSelectionRange(s, e);
        if (!document.execCommand('insertText', false, text)) t.setRangeText(text);
        t.setSelectionRange(from, to);
    }

    const hotkeys = {KeyB: '**', KeyI: '_', KeyU: '__', KeyK: 'link', 'Shift+KeyX': '~~', 'Shift+KeyP': '||', 'Shift+KeyM': '`', 'Shift+Period': 'quote'};
    $('contentText').onkeydown = e => {
        const kind = (e.ctrlKey || e.metaKey) && !e.altKey && hotkeys[(e.shiftKey ? 'Shift+' : '') + e.code];
        if (!kind) return;
        e.preventDefault();
        format(kind);
    };
    $('contentFormat').onclick = e => {
        const b = e.target.closest('[data-md]');
        if (b) format(b.dataset.md);
    };
    $('contentNew').onclick = () => openDraft();
    $('contentDraftClose').onclick = () => {
        $('contentDraftEditor').hidden = true;
    };
    $('contentFilter').onchange = $('contentSearch').oninput = renderList;
    const dayNames = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
    for (const i of [1, 2, 3, 4, 5, 6, 0]) {
        const input = el('input');
        input.type = 'checkbox';
        input.value = i;
        input.checked = true;
        const l = label(dayNames[i], input);
        l.className = 'check';
        $('csDays').append(l);
    }
    // The agent takes the whole task, so only it can draw the picture or read a project.
    const syncImageChoice = () => {
        const agentOnly = $('csImage').querySelector('option[value="agent"]'), external = $('csWorker').value === 'agent';
        agentOnly.disabled = !external;
        if (agentOnly.disabled && agentOnly.selected) $('csImage').value = 'none';
        $('csProject').closest('label').hidden = !external;
    };
    $('csWorker').onchange = syncImageChoice;
    $('csScheduled').onchange = () => {
        $('csScheduleFields').hidden = !$('csScheduled').checked;
    };

    function openScenario(s = null) {
        fillChats();
        const choice = $('csAgent');
        choice.replaceChildren(el('option', 'Не назначен'));
        choice.options[0].value = '';
        for (const a of agents().filter(a => a.permissions.includes('content.prepare'))) {
            const o = el('option', a.name);
            o.value = a.id;
            choice.append(o);
        }
        choice.value = s?.agentId || '';
        editingScenario = s;
        $('contentScenarioForm').hidden = false;
        for (const [id, key, fallback] of [['csName', 'name', ''], ['csRecipient', 'recipient', ''], ['csPrompt', 'prompt', ''], ['csWorker', 'worker', 'agent'], ['csImage', 'image', 'none'], ['csModel', 'model', ''], ['csImageModel', 'imageModel', ''], ['csLookback', 'lookbackHours', 168], ['csTokens', 'maxOutputTokens', 2000], ['csDaily', 'maxDailyRuns', 3], ['csReview', 'maxReviewPosts', 5]]) $(id).value = s?.[key] ?? fallback;
        syncImageChoice();
        $('csUrls').value = (s?.sources || []).filter(x => x.type === 'url').map(x => x.url).join('\n');
        $('csProject').value = (s?.sources || []).find(x => x.type === 'project')?.description || '';
        for (const o of $('csChats').options) o.selected = (s?.sources || []).some(x => x.type === 'chat' && x.groupId === o.value);
        $('csScheduled').checked = !!s?.schedule;
        $('csScheduleFields').hidden = !s?.schedule;
        $('csTime').value = s?.schedule?.time || '09:00';
        $('csZone').value = s?.schedule?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
        for (const input of $('csDays').querySelectorAll('input')) input.checked = (s?.schedule?.days || [0, 1, 2, 3, 4, 5, 6]).includes(+input.value);
        $('csEnabled').checked = s?.enabled ?? true;
        $('csInfo').textContent = '';
        $('contentScenarioForm').scrollIntoView({behavior: 'smooth'});
    }

    function renderScenarios() {
        $('contentScenarioList').replaceChildren();
        if (!scenarios.length) $('contentScenarioList').append(el('p', 'Создайте сценарий или передайте готовый пост внешним агентом.', 'empty'));
        for (const s of scenarios) {
            const row = el('div', undefined, 'content-panel');
            row.append(el('strong', s.name), el('p', `${s.recipient} · ${s.enabled ? 'Включён' : 'Выключен'} · следующий запуск: ${date(s.nextRun)}`, 'content-meta'));
            if (s.error) row.append(el('p', s.error, 'bad'));
            row.append(button('Подготовить сейчас', async () => {
                const t = await api('content/scenarios/' + s.id + '/run', {});
                selectedId = t.postId;
                await refresh();
                renderList();
                renderDetail();
            }), button('Настроить', async () => openScenario(s)), button(s.enabled ? 'Приостановить' : 'Включить', async () => {
                await api('content/scenarios/' + s.id, {...s, enabled: !s.enabled});
                await refresh();
            }));
            $('contentScenarioList').append(row);
        }
    }

    $('contentScenarioNew').onclick = () => openScenario();
    $('csClose').onclick = () => {
        $('contentScenarioForm').hidden = true;
    };
    $('contentScenarioForm').onsubmit = e => {
        e.preventDefault();
        action(() => busy(e.submitter, async () => {
            const sources = [...[...$('csChats').selectedOptions].map(o => ({
                type: 'chat',
                groupId: o.value
            })), ...$('csUrls').value.split('\n').map(x => x.trim()).filter(Boolean).map(url => ({
                type: 'url',
                url
            })), ...($('csWorker').value === 'agent' && $('csProject').value.trim() ? [{type: 'project', description: $('csProject').value}] : [])];
            await api('content/scenarios' + (editingScenario ? '/' + editingScenario.id : ''), {
                agentId: $('csAgent').value || null,
                name: $('csName').value,
                recipient: $('csRecipient').value,
                prompt: $('csPrompt').value,
                sources,
                worker: $('csWorker').value,
                image: $('csImage').value,
                model: $('csModel').value,
                imageModel: $('csImageModel').value,
                lookbackHours: +$('csLookback').value,
                maxOutputTokens: +$('csTokens').value,
                maxDailyRuns: +$('csDaily').value,
                maxReviewPosts: +$('csReview').value,
                enabled: $('csEnabled').checked,
                schedule: $('csScheduled').checked ? {
                    time: $('csTime').value,
                    timeZone: $('csZone').value,
                    days: [...$('csDays').querySelectorAll('input:checked')].map(x => +x.value)
                } : null
            });
            $('contentScenarioForm').hidden = true;
            await refresh();
            toast('Сценарий сохранён');
        }), 'csInfo');
    };

    function selectFromHash() {
        const id = location.hash.match(/^#content\/([a-f0-9-]+)$/)?.[1];
        if (id) {
            selectedId = id;
            renderList();
            renderDetail();
        }
    }

    window.addEventListener('hashchange', selectFromHash);
    selectFromHash();
    return refresh;
}
