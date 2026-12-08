window.addEventListener('hashchange', () => {
    if (new URLSearchParams(location.hash.slice(1)).has('pair')) location.reload();
});

export async function ownerSession() {
    const code = new URLSearchParams(location.hash.slice(1)).get('pair');
    if (code) {
        history.replaceState(null, '', location.pathname + location.search);
        const response = await fetch('/api/auth/pair', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({code})
        });
        if (!response.ok) throw new Error('Ссылка входа истекла или уже использована.');
    }
    const response = await fetch('/api/auth/csrf');
    if (!response.ok) throw new Error('');
    return (await response.json()).csrf;
}

export function signedOut(message = '') {
    const $ = id => document.getElementById(id);
    for (const node of document.querySelectorAll('main,nav,#toasts')) node.replaceChildren();
    $('statusPill').textContent = 'Требуется вход';
    $('ownerLogout').hidden = true;
    $('profileLink').hidden = true;
    $('ownerLogin').hidden = false;
    $('ownerLoginMessage').textContent = message;
    void showLoginForm($);
}

// First run offers to set a password; afterwards the same form logs in. Success reloads the app with a session.
async function showLoginForm($) {
    const status = await fetch('/api/auth/status').then(r => r.json()).catch(() => null);
    const setup = !!status && !status.passwordSet && status.passwordSetup;
    $('ownerLoginForm').hidden = !status || (!status.passwordSet && !setup);
    $('ownerPasswordRepeatLabel').hidden = !setup;
    $('ownerPasswordRepeat').required = setup;
    $('ownerPassword').autocomplete = setup ? 'new-password' : 'current-password';
    $('ownerPassword').minLength = setup ? 8 : 0;
    $('ownerLoginSubmit').textContent = setup ? 'Задать пароль и войти' : 'Войти';
    $('ownerLoginHint').textContent = !status ? 'Сервер Monitor не отвечает. Проверьте, что он запущен.'
        : setup ? 'Придумайте пароль от 8 символов для входа в Monitor. Браузер предложит его сохранить.'
            : status.passwordSet ? 'Забыли пароль? Выполните npm run open в папке проекта и задайте новый в Настройках → Безопасность.'
                : 'Пароль ещё не задан. Откройте Monitor.app и задайте пароль в Настройках → Безопасность.';
    $('ownerPassword').focus();
    $('ownerLoginForm').onsubmit = async e => {
        e.preventDefault();
        $('ownerLoginInfo').textContent = '';
        if (setup && $('ownerPassword').value !== $('ownerPasswordRepeat').value) {
            $('ownerLoginInfo').textContent = 'Пароли не совпадают.';
            return;
        }
        const response = await fetch('/api/auth/' + (setup ? 'setup' : 'login'), {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({password: $('ownerPassword').value})
        }).catch(() => null);
        if (response?.ok) return location.reload();
        $('ownerLoginInfo').textContent = (await response?.json().catch(() => null))?.error || 'Не удалось войти. Проверьте, что сервер запущен.';
    };
}

export function initSecurity({api, action, groups, confirmClick, onRevokeAll}) {
    const $ = id => document.getElementById(id), node = (tag, text) => {
        const n = document.createElement(tag);
        if (text !== undefined) n.textContent = text;
        return n;
    };
    let agents = [];
    const vkHint = 'ВКонтакте: раздел «ВКонтакте» в /v1/help — что можно и нельзя с группой. Новые комментарии и сообщения опрашивай через /v1/vk/events.';
    const permissions = {
        'history.read': 'Читать историю',
        'analysis.run': 'Выполнять разбор',
        'content.prepare': 'Готовить посты',
        'rules.manage': 'Предлагать правила',
        'messages.send': 'Отправлять сообщения',
        'comments.send': 'Отправлять комментарии от моего лица',
        'content.publish': 'Публиковать посты',
        'topics.manage': 'Управлять топиками',
        'messages.delete': 'Удалять сообщения',
        'messages.trash': 'Удалять в корзину',
        'peers.resolve': 'Искать chatId',
        'vk.read': 'ВК: читать события и библиотеку',
        'vk.publish': 'ВК: публиковать посты и комментарии',
        'vk.messages': 'ВК: переписка от имени группы'
    };
    for (const [value, title] of Object.entries(permissions)) {
        const l = node('label', title), input = node('input');
        input.type = 'checkbox';
        input.value = value;
        input.checked = input.defaultChecked = value === 'content.prepare';
        l.prepend(input);
        $('securityPermissions').append(l);
    }

    function selected(select) {
        return [...select.selectedOptions].map(o => o.value);
    }

    function options(select, values) {
        const chosen = selected(select);
        select.replaceChildren(...values.map(([value, title]) => {
            const o = node('option', title);
            o.value = value;
            o.selected = chosen.includes(value);
            return o;
        }));
    }

    async function refresh() {
        const [registry, status, proposals] = await Promise.all([api('agents'), api('security'), api('rule-proposals')]);
        await renderStorage();
        agents = registry.agents;
        $('securityTokenless').checked = status.tokenlessAccess;
        $('securityTokenlessInfo').textContent = status.tokenlessAccess ? 'Включено: все операции в выбранных чатах доступны без токена.' : 'Выключено: агентам требуется токен.';
        $('protectionStatus').textContent = status.storageMode === 'protected' ? 'Файлы зашифрованы. Приёмка подписи и Keychain ещё не подтверждена.' : 'Режим разработки: файлы не зашифрованы. Другие приложения этого пользователя могут их прочитать.';
        options($('securityChats'), groups().map(g => [g.id, g.title || g.id]));
        options($('securitySendChats'), groups().map(g => [g.id, g.title || g.id]));
        options($('securityTrashChat'), [['', 'не задана'], ...groups().map(g => [g.id, g.title || g.id])]);
        options($('grantChat'), [['manual', 'Ручной текст и публичные источники'], ...groups().map(g => [g.id, g.title || g.id])]);
        options($('grantAgent'), agents.filter(a => a.expiresAt > Date.now()).map(a => [a.id, a.name]));
        $('securityAgents').replaceChildren();
        for (const agent of agents) {
            const row = node('div'),
                label = node('p', `${agent.name} · ${agent.permissions.map(p => permissions[p]).join(', ')} · до ${new Date(agent.expiresAt).toLocaleDateString('ru-RU')}`);
            row.append(label, node('small', 'ID: ' + agent.id));
            const resume = node('button', 'Инструкция для нового чата');
            resume.className = 'secondary small';
            const instructions = node('div');
            instructions.hidden = true;
            const prompt = node('textarea'), promptLabel = node('label', 'Инструкция без ключа');
            prompt.readOnly = true;
            prompt.rows = 6;
            prompt.value = [
                `Работай с AIANT Monitor через API: ${location.origin}/v1.`,
                `Сначала прочитай GET ${location.origin}/v1/help — описание доступно без токена. Твой ID: ${agent.id}.`,
                agent.tokenless
                    ? 'Для этого агента владелец включил доступ без токена. Не передавай Authorization.'
                    : 'Используй ранее выданный ключ этого агента из своего защищённого хранилища в заголовке Authorization: Bearer <ключ>. Если ключ недоступен или API отвечает 401, сообщи об этом владельцу.',
                'Выполняй только назначенную работу; публикация и отправка — только по прямому поручению владельца.',
                ...(agent.permissions.some(p => p.startsWith('vk.')) ? [vkHint] : [])
            ].join('\n');
            promptLabel.append(prompt);
            const copy = node('button', 'Скопировать инструкцию'), copied = node('span');
            copy.className = 'secondary small';
            copied.setAttribute('role', 'status');
            copy.onclick = () => action(async () => {
                copied.textContent = '';
                await navigator.clipboard.writeText(prompt.value);
                copied.textContent = 'Скопировано.';
            });
            instructions.append(promptLabel, copy, copied);
            resume.setAttribute('aria-expanded', 'false');
            resume.onclick = () => {
                instructions.hidden = !instructions.hidden;
                resume.setAttribute('aria-expanded', String(!instructions.hidden));
            };
            row.append(resume, instructions);
            if (agent.tokenless) {
                label.textContent = agent.name + ' · все операции в текущих выбранных чатах · отключается чекбоксом выше';
                $('securityAgents').append(row);
                continue;
            }
            const edit = node('button', 'Изменить');
            edit.className = 'secondary small';
            edit.onclick = () => editAgent(agent);
            row.append(edit);
            const reissue = node('button', 'Перевыпустить');
            reissue.className = 'secondary small';
            confirmClick(reissue, 'Старый ключ перестанет работать. Перевыпустить?', () => action(async () => {
                reissue.disabled = true;
                try {
                    const result = await api('agents/' + agent.id + '/reissue', {});
                    showIssued(result);
                    await refresh();
                    $('securityIssued').scrollIntoView({behavior: 'smooth'});
                } finally {
                    reissue.disabled = false;
                }
            }));
            row.append(reissue);
            const b = node('button', 'Отозвать');
            b.className = 'secondary small';
            confirmClick(b, 'Отозвать ключ?', () => action(async () => {
                await api('agents/' + agent.id + '/revoke', {});
                await refresh();
            }));
            row.append(b);
            $('securityAgents').append(row);
        }
        $('securityGrants').replaceChildren();
        for (const grant of status.grants) {
            const row = node('div');
            row.append(node('p', `${grant.kind} · ${grant.groupId} → ${grant.recipient}`));
            const b = node('button', 'Отозвать разрешение');
            b.className = 'secondary small';
            b.onclick = () => action(async () => {
                await api('security/grants/revoke', grant);
                await refresh();
            });
            row.append(b);
            $('securityGrants').append(row);
        }
        $('securityProposals').replaceChildren();
        for (const proposal of proposals.proposals.filter(p => p.status === 'pending')) $('securityProposals').append(proposalRow(proposal));
        return agents;
    }

    const proposalVerbs = {
        create: 'создать правило',
        update: 'изменить правило',
        toggle: 'включить или выключить правило',
        run: 'запустить правило сейчас',
        delete: 'удалить правило'
    };
    const actionModes = {
        none: 'только находки',
        notify: 'уведомление владельцу',
        dm: 'личное сообщение автору заявки',
        reply: 'ответ в чат'
    };
    const shown = v => v === null || v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v);

    // Карточка предложения агента: что именно изменится, чтобы не принимать вслепую.
    function proposalRow(proposal) {
        const row = node('div'), kind = proposal.kind || (proposal.path === '/' ? 'create' : 'update');
        const verb = kind === 'toggle' ? (proposal.enable ? 'включить правило' : 'выключить правило') : proposalVerbs[kind] || proposal.path;
        const name = proposal.ruleName || proposal.input?.name || '';
        row.append(node('p', `${proposal.agentName || proposal.agentId} предлагает ${verb}${name ? ` «${name}»` : ''} · ${new Date(proposal.createdAt).toLocaleString('ru-RU')}`));
        if (kind === 'run') {
            const mode = node('p', 'Действие правила: ' + (actionModes[proposal.actionMode] || proposal.actionMode));
            if (['dm', 'reply'].includes(proposal.actionMode)) mode.className = 'bad';
            row.append(mode);
        }
        for (const change of proposal.changes || []) {
            const line = node('p', `${change.field}: ${shown(change.before)} → ${shown(change.after)}`);
            if (change.risky) line.className = 'bad';
            row.append(line);
        }
        if (kind === 'create') row.append(node('pre', JSON.stringify(proposal.input, null, 2)));
        if (proposal.stale) {
            const note = node('p', proposal.stale + ' Принять нельзя, только отклонить.');
            note.className = 'warn';
            row.append(note);
        }
        const confirms = {
            delete: `Удалить правило «${name}» безвозвратно?`,
            run: ['dm', 'reply'].includes(proposal.actionMode) ? 'Запуск может отправить сообщения людям. Запустить?' : 'Запустить правило?'
        };
        for (const [method, title] of [['accept', 'Принять'], ['reject', 'Отклонить']]) {
            if (method === 'accept' && proposal.stale) continue;
            const b = node('button', title);
            b.className = 'secondary small';
            confirmClick(b, method === 'accept' && confirms[kind] || title + ' предложение?', () => action(async () => {
                await api('rule-proposals/' + proposal.id + '/' + method, {});
                await refresh();
            }));
            row.append(b);
        }
        return row;
    }

    // The issue form doubles as the edit form; editingAgent switches it between the two.
    let editingAgent = null;

    function showIssued(result) {
        $('securityIssued').hidden = false;
        const {agent} = result, title = id => {
            const chat = groups().find(g => g.id.toLowerCase() === id);
            return chat ? `${chat.title || id} (${id})` : id;
        };
        $('securityKey').value = [
            `API: ${location.origin}/v1`,
            `Authorization: Bearer ${result.key}`,
            `ID агента: ${agent.id}`,
            `Права: ${agent.permissions.join(', ')}`,
            `Чаты для чтения: ${agent.groupIds.map(title).join(', ') || 'нет'}`,
            `Куда можно отправлять: ${agent.recipients.map(title).join(', ') || 'нет'}`,
            ...(agent.trashChatId ? [`Чат-корзина: ${title(agent.trashChatId.toLowerCase())}`] : []),
            'Сначала прочитай GET /v1/help. claimToken обязателен для результата задачи. Не публикуй без моего задания. Ключ показывается только сейчас; сохрани его в своём защищённом хранилище.',
            ...(agent.permissions.some(p => p.startsWith('vk.')) ? [vkHint] : [])
        ].join('\n');
    }

    function setEditing(agent) {
        editingAgent = agent;
        $('securityAgentFormTitle').textContent = agent ? 'Изменить ключ: ' + agent.name : 'Выдать ключ агенту';
        $('securityAgentSubmit').textContent = agent ? 'Сохранить изменения' : 'Выдать ключ';
        $('securityAgentEditNote').hidden = $('securityAgentCancel').hidden = !agent;
    }

    function editAgent(agent) {
        $('securityAgentForm').reset();
        $('securityAgentInfo').textContent = '';
        $('securityAgentName').value = agent.name;
        for (const input of $('securityPermissions').querySelectorAll('input')) input.checked = agent.permissions.includes(input.value);
        for (const option of $('securityChats').options) option.selected = agent.groupIds.includes(option.value);
        // Send chats are stored as recipients; the rest (usernames, other IDs) stays in the text field.
        const chatIds = groups().map(g => g.id.toLowerCase());
        for (const option of $('securitySendChats').options) option.selected = agent.recipients.includes(option.value.toLowerCase());
        $('securityRecipients').value = agent.recipients.filter(r => !chatIds.includes(r)).join(', ');
        $('securitySendMode').value = agent.sendMode || 'allow';
        $('securityTrashChat').value = agent.trashChatId || '';
        $('securityDays').value = Math.min(365, Math.max(1, Math.ceil((agent.expiresAt - Date.now()) / 86400000)));
        setEditing(agent);
        $('securityAgentDetails').open = true;
        $('securityAgentForm').scrollIntoView({behavior: 'smooth'});
    }

    $('securityAgentCancel').onclick = () => {
        $('securityAgentForm').reset();
        setEditing(null);
    };
    $('securityAgentForm').onsubmit = e => {
        e.preventDefault();
        action(async () => {
            const body = {
                name: $('securityAgentName').value,
                permissions: [...$('securityPermissions').querySelectorAll('input:checked')].map(i => i.value),
                groupIds: selected($('securityChats')),
                recipients: [...selected($('securitySendChats')), ...$('securityRecipients').value.split(/[\n,]/).map(s => s.trim()).filter(Boolean)],
                sendMode: $('securitySendMode').value,
                trashChatId: $('securityTrashChat').value || null,
                expiresAt: Date.now() + Number($('securityDays').value) * 86400000
            };
            if (editingAgent) {
                await api('agents/' + editingAgent.id, body);
                $('securityAgentForm').reset();
                setEditing(null);
                $('securityAgentInfo').textContent = 'Права ключа обновлены.';
                await refresh();
                return;
            }
            const result = await api('agents', body);
            showIssued(result);
            await refresh();
        });
    };
    $('ownerPasswordForm').onsubmit = e => {
        e.preventDefault();
        action(async () => {
            await api('auth/password', {current: $('ownerPasswordCurrent').value, password: $('ownerPasswordNew').value});
            $('ownerPasswordForm').reset();
            $('ownerPasswordInfo').textContent = 'Пароль сохранён.';
        }, 'ownerPasswordInfo');
    };
    $('securityKeyCopy').onclick =() => action(() => navigator.clipboard.writeText($('securityKey').value));
    $('securityKeyHide').onclick = () => {
        $('securityKey').value = '';
        $('securityIssued').hidden = true;
    };
    $('grantKind').onchange = () => {
        $('grantEndpoint').hidden = $('grantKind').value === 'agent';
        $('grantAgent').hidden = $('grantKind').value !== 'agent';
    };
    $('securityGrantForm').onsubmit = e => {
        e.preventDefault();
        action(async () => {
            await api('security/grants', {
                groupId: $('grantChat').value,
                kind: $('grantKind').value,
                recipient: $('grantKind').value === 'agent' ? $('grantAgent').value : $('grantEndpoint').value
            });
            await refresh();
        });
    };
    const units = {
        jobs: 'задач', findings: 'находок', outbox: 'отправок', posts: 'постов', tasks: 'задач подготовки',
        media: 'картинок', audit: 'событий'
    };
    const size = bytes => bytes < 1024 ? bytes + ' Б' : bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' КБ' : (bytes / 1048576).toFixed(1) + ' МБ';

    function storageRow(j) {
        const row = node('div'), controls = node('div'), result = node('p'), remove = node('button', 'Удалить');
        row.className = 'content-panel';
        controls.className = 'filters';
        remove.className = 'danger';
        remove.hidden = true;
        const mode = node('select'), days = node('input'), from = node('input'), to = node('input'),
            show = node('button', 'Показать, что удалится');
        mode.append(new Option('Старше, дней', 'older'), new Option('За период', 'period'));
        days.type = 'number';
        days.min = 1;
        days.max = 3650;
        days.value = 30;
        from.type = to.type = 'date';
        show.className = 'secondary';
        const labelled = (title, input) => {
            const l = node('label', title);
            l.append(input);
            return l;
        };
        const daysLabel = labelled('Дней', days), fromLabel = labelled('С', from), toLabel = labelled('По', to);
        const sync = () => {
            daysLabel.hidden = mode.value !== 'older';
            fromLabel.hidden = toLabel.hidden = mode.value !== 'period';
            remove.hidden = true;
            result.textContent = '';
        };
        mode.onchange = days.oninput = from.oninput = to.oninput = sync;
        sync();
        // Период «по» включает весь выбранный день.
        const range = () => mode.value === 'older'
            ? {journal: j.journal, to: Date.now() - Number(days.value) * 86400000}
            : {journal: j.journal, from: from.value ? new Date(from.value + 'T00:00').getTime() : 0, to: to.value ? new Date(to.value + 'T00:00').getTime() + 86400000 : Date.now()};
        let draft;
        show.onclick = () => action(async () => {
            const body = range();
            const preview = await api('security/retention/preview', body);
            draft = {...body, version: preview.version};
            result.textContent = preview.count ? 'Будет удалено: ' + Object.entries(preview.counts).filter(([, n]) => n).map(([k, n]) => `${units[k]} ${n}`).join(', ') + '.' : 'Подходящих записей нет.';
            remove.hidden = !preview.count;
        });
        confirmClick(remove, 'Удалить показанные записи?', () => action(async () => {
            const {count} = await api('security/retention/apply', draft);
            await renderStorage();
            $('storageList').prepend(node('p', `${j.title}: удалено записей ${count}.`));
        }));
        controls.append(labelled('Очистить', mode), daysLabel, fromLabel, toLabel, show, remove);
        row.append(node('strong', j.title), node('p', `${size(j.bytes)} · записей ${j.records} · самая старая: ${j.oldest ? new Date(j.oldest).toLocaleDateString('ru-RU') : '—'}`), controls, result);
        return row;
    }

    async function renderStorage() {
        const rows = await api('security/storage');
        $('storageList').replaceChildren(...rows.map(storageRow));
    }

    $('storageRefresh').onclick = () => action(renderStorage);
    confirmClick($('ownerRevokeAll'), 'Выйти во всех браузерах?', () => action(onRevokeAll));
    $('securityTokenless').onchange = () => action(async () => {
        const checkbox = $('securityTokenless');
        checkbox.disabled = true;
        try {
            await api('security/tokenless', {enabled: checkbox.checked});
        } finally {
            try { await refresh(); } finally { checkbox.disabled = false; }
        }
    });
    $('securityRefresh').onclick = () => action(refresh);
    return {refresh, agents: () => agents};
}
