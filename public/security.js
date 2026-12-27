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
    document.body.classList.add('is-signed-out');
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
    const $ = id => document.getElementById(id), node = (tag, text, className) => {
        const n = document.createElement(tag);
        if (text !== undefined) n.textContent = text;
        if (className) n.className = className;
        return n;
    };
    let agents = [];
    const vkHint = 'ВКонтакте: раздел «ВКонтакте» в /v1/help — что можно и нельзя с группой. Новые комментарии и сообщения опрашивай через /v1/vk/events.';
    const ytHint = 'YouTube: раздел «YouTube» в /v1/help или MCP-инструменты youtube_*; тот же рилс в Shorts — поле youtube в instagram_publish. Загружай только по моему прямому поручению.';
    const igHint = 'Instagram: раздел «Instagram» в /v1/help или MCP-инструменты instagram_*. Публикуй и пиши людям только по моему прямому поручению.';
    const findHint = 'Если я прошу написать в чат по названию, найди его id в GET /v1/groups по title. Если чата там нет, попроси меня отметить его в разделе «Чаты» Monitor.';
    // Права сгруппированы по сервису: Telegram, разбор и контент, ВКонтакте.
    const permissionGroups = [
        ['permTelegram', {
            'history.read': ['Читать историю', 'сообщения, топики, голосовые'],
            'messages.send': ['Отправлять сообщения', 'от вашего аккаунта'],
            'comments.send': ['Комментировать посты каналов', 'от вашего аккаунта'],
            'messages.delete': ['Удалять сообщения'],
            'messages.trash': ['Удалять в корзину', 'удалённое пересылается в чат-корзину'],
            'topics.manage': ['Управлять топиками'],
            'peers.resolve': ['Искать чаты', 'по username, ссылке или ID']
        }],
        ['permContent', {
            'analysis.run': ['Выполнять разбор'],
            'rules.manage': ['Предлагать правила', 'вы принимаете или отклоняете'],
            'content.prepare': ['Готовить посты'],
            'content.publish': ['Публиковать посты']
        }],
        ['permVk', {
            'vk.read': ['Читать события и библиотеку'],
            'vk.publish': ['Публиковать посты и комментарии'],
            'vk.messages': ['Переписка от имени группы']
        }],
        ['permInstagram', {
            'instagram.read': ['Читать публикации, комментарии и статистику'],
            'instagram.publish': ['Публиковать рилсы, посты и сторис', 'удалить потом можно только в приложении'],
            'instagram.comments': ['Отвечать на комментарии и модерировать'],
            'instagram.messages': ['Директ', 'ответы автору комментария и в диалогах']
        }],
        ['permYoutube', {
            'youtube.read': ['Видеть канал и статус загрузок'],
            'youtube.publish': ['Загружать видео и Shorts', 'удалить потом можно только в YouTube Studio']
        }]
    ];
    const permissions = Object.fromEntries(permissionGroups.flatMap(([, list]) => Object.entries(list).map(([k, [t]]) => [k, t])));
    for (const [fieldset, list] of permissionGroups) {
        for (const [value, [title, hint]] of Object.entries(list)) {
            const l = node('label', undefined, 'check'), input = node('input'), text = node('span', title);
            input.type = 'checkbox';
            input.value = value;
            input.name = 'permission';
            if (hint) text.append(node('small', hint));
            l.append(input, text);
            $(fieldset).append(l);
        }
    }
    const presets = {
        telegram: {permissions: ['history.read', 'messages.send', 'peers.resolve'], allChats: true, anyRecipient: true, sendMode: 'ask'},
        reader: {permissions: ['history.read', 'peers.resolve'], allChats: true, anyRecipient: false, sendMode: 'deny'},
        content: {permissions: ['history.read', 'content.prepare'], allChats: false, anyRecipient: false, sendMode: 'deny'}
    };
    const permissionInputs = () => [...document.querySelectorAll('#securityPermissions input[name=permission]')];
    function applyPreset(name) {
        const preset = presets[name];
        if (!preset) return;
        for (const input of permissionInputs()) input.checked = preset.permissions.includes(input.value);
        setScope(preset.allChats);
        $('securityAnyRecipient').checked = preset.anyRecipient;
        $('securitySendMode').value = preset.sendMode;
        syncForm();
    }
    for (const button of document.querySelectorAll('#securityPresets [data-preset]')) button.onclick = () => applyPreset(button.dataset.preset);

    // ---- Выбор чатов: галочки «читать» и «отправлять», поиск, выбранные сверху ----
    const picked = {read: new Set(), send: new Set()};
    const key = id => String(id).toLowerCase();
    let order = [];
    const chatLabel = g => (g.title || 'Чат ' + g.id) + (g.kind === 'channel' ? ' · канал' : g.kind === 'user' ? ' · личный' : g.kind === 'bot' ? ' · бот' : g.kind === 'saved' ? '' : '');

    function sortChats() {
        const chosen = g => picked.read.has(key(g.id)) || picked.send.has(key(g.id));
        order = [...groups()].sort((a, b) => Number(chosen(b)) - Number(chosen(a)));
    }

    function renderChats() {
        const query = $('securityChatSearch').value.trim().toLowerCase();
        const list = order.filter(g => !query || chatLabel(g).toLowerCase().includes(query) || String(g.id).includes(query));
        const rows = list.map(g => {
            const row = node('div', undefined, 'chat-pick-row'), name = node('span', chatLabel(g));
            row.append(name);
            for (const kind of ['read', 'send']) {
                const label = node('label', undefined, 'chat-pick-cell'), input = node('input');
                input.type = 'checkbox';
                input.checked = picked[kind].has(key(g.id));
                input.setAttribute('aria-label', (kind === 'read' ? 'Читать: ' : 'Отправлять: ') + chatLabel(g));
                input.onchange = () => {
                    picked[kind][input.checked ? 'add' : 'delete'](key(g.id));
                    countChats();
                };
                label.append(input, node('span', kind === 'read' ? 'читать' : 'писать', 'chat-pick-word'));
                row.append(label);
            }
            return row;
        });
        if (!groups().length) rows.push(node('p', 'Отметьте чаты в разделе «Чаты», и они появятся здесь.', 'muted'));
        else if (!rows.length) rows.push(node('p', 'Ничего не найдено.', 'muted'));
        $('securityChatList').replaceChildren(...rows);
        countChats();
    }

    function countChats() {
        $('securityChatCount').textContent = `Читать: ${picked.read.size} · писать: ${picked.send.size} из ${groups().length}`;
    }

    function visibleIds() {
        const query = $('securityChatSearch').value.trim().toLowerCase();
        return order.filter(g => !query || chatLabel(g).toLowerCase().includes(query) || String(g.id).includes(query)).map(g => key(g.id));
    }

    for (const [id, kinds, on] of [['securityPickReadAll', ['read'], true], ['securityPickSendAll', ['send'], true], ['securityPickNone', ['read', 'send'], false]]) {
        $(id).onclick = () => {
            for (const kind of kinds) for (const chat of visibleIds()) picked[kind][on ? 'add' : 'delete'](chat);
            renderChats();
        };
    }
    $('securityChatSearch').oninput = renderChats;

    function setScope(all) {
        $('securityScopeAll').checked = all;
        $('securityScopeSome').checked = !all;
    }

    function syncForm() {
        const all = $('securityScopeAll').checked;
        $('securityChatPicker').hidden = all;
        $('securityScopeAllCount').textContent = `Сейчас отмечено чатов: ${groups().length}.`;
        const checked = new Set(permissionInputs().filter(i => i.checked).map(i => i.value));
        const sends = ['messages.send', 'comments.send', 'content.publish', 'messages.delete', 'messages.trash'].some(p => checked.has(p));
        $('securitySendBox').hidden = !sends;
        $('securityTrashLabel').hidden = !checked.has('messages.trash');
        $('securityVkHelp').hidden = ![...checked].some(p => p.startsWith('vk.'));
    }
    $('securityScopeAll').onchange = $('securityScopeSome').onchange = syncForm;
    $('securityPermissions').onchange = syncForm;

    function openForm(agent) {
        $('securityAgentForm').reset();
        $('securityAgentInfo').textContent = '';
        picked.read = new Set(agent ? agent.groupIds.map(key) : []);
        const chatIds = groups().map(g => key(g.id));
        picked.send = new Set(agent ? agent.recipients.filter(r => chatIds.includes(key(r))).map(key) : []);
        if (agent) {
            $('securityAgentName').value = agent.name;
            for (const input of permissionInputs()) input.checked = agent.permissions.includes(input.value);
            $('securityRecipients').value = agent.recipients.filter(r => !chatIds.includes(key(r))).join(', ');
            $('securitySendMode').value = agent.sendMode || 'allow';
            $('securityTrashChat').value = agent.trashChatId || '';
            $('securityDays').value = Math.min(365, Math.max(1, Math.ceil((agent.expiresAt - Date.now()) / 86400000)));
            setScope(!!agent.allChats);
            $('securityAnyRecipient').checked = !!agent.anyRecipient;
        } else applyPreset('telegram');
        editingAgent = agent || null;
        $('securityAgentFormTitle').textContent = agent ? 'Изменить ключ: ' + agent.name : 'Новый ключ';
        $('securityAgentSubmit').textContent = agent ? 'Сохранить изменения' : 'Выдать ключ';
        $('securityAgentEditNote').hidden = !agent;
        $('securityPresets').hidden = !!agent;
        $('securityChatSearch').value = '';
        sortChats();
        renderChats();
        syncForm();
        $('securityAgentPanel').hidden = false;
        $('securityAgentPanel').scrollIntoView({behavior: 'smooth', block: 'start'});
        $('securityAgentName').focus({preventScroll: true});
    }

    function closeForm() {
        $('securityAgentForm').reset();
        $('securityAgentPanel').hidden = true;
        editingAgent = null;
    }

    $('securityAgentNew').onclick = () => openForm(null);
    $('securityAgentCancel').onclick = closeForm;

    function options(select, values) {
        const chosen = select.value;
        select.replaceChildren(...values.map(([value, title]) => {
            const o = node('option', title);
            o.value = value;
            o.selected = chosen === value;
            return o;
        }));
    }

    const titleOf = id => {
        const chat = groups().find(g => key(g.id) === key(id));
        return chat ? chatLabel(chat) : id === 'me' ? 'Избранное' : id;
    };
    const short = list => list.length <= 3 ? list.join(', ') : list.slice(0, 3).join(', ') + ` и ещё ${list.length - 3}`;
    // Чаты, снятые с отметки, агенту уже недоступны: показываем их числом, а не голыми ID.
    function chatsText(ids) {
        const known = ids.filter(id => groups().some(g => key(g.id) === key(id))).map(titleOf), gone = ids.length - known.length;
        return [known.length ? short(known) : '', gone ? `${gone} не отмечены в «Чатах»` : ''].filter(Boolean).join('; ') || 'нет';
    }

    function instructionsText(agent) {
        return [
            `Работай с AIANT Monitor через API: ${location.origin}/v1.`,
            `Сначала прочитай GET ${location.origin}/v1/help — описание доступно без токена. Твой ID: ${agent.id}.`,
            agent.tokenless
                ? 'Для этого агента владелец включил доступ без токена. Не передавай Authorization.'
                : 'Используй ранее выданный ключ этого агента из своего защищённого хранилища в заголовке Authorization: Bearer <ключ>. Если ключ недоступен или API отвечает 401, сообщи об этом владельцу.',
            findHint,
            'Выполняй только назначенную работу; публикация и отправка — только по прямому поручению владельца.',
            ...(agent.permissions.some(p => p.startsWith('vk.')) ? [vkHint] : []),
            ...(agent.permissions.some(p => p.startsWith('instagram.')) ? [igHint] : []),
            ...(agent.permissions.some(p => p.startsWith('youtube.')) ? [ytHint] : [])
        ].join('\n');
    }

    function agentCard(agent) {
        const card = node('article', undefined, 'agent-card'), head = node('div', undefined, 'agent-card-head');
        const days = Math.ceil((agent.expiresAt - Date.now()) / 86400000), expired = !agent.tokenless && days <= 0;
        const until = node('span', agent.tokenless ? 'без токена' : expired ? 'срок истёк' : `до ${new Date(agent.expiresAt).toLocaleDateString('ru-RU')}`,
            'badge' + (expired ? ' bad' : days <= 7 && !agent.tokenless ? ' warn' : ''));
        head.append(node('strong', agent.name), until);
        const facts = node('dl', undefined, 'agent-facts');
        const fact = (term, value) => facts.append(node('dt', term), node('dd', value));
        const chatIds = groups().map(g => key(g.id));
        if (agent.tokenless || agent.allChats) fact('Чаты', `все отмеченные в «Чатах» (${groups().length}), новые подключаются сами`);
        else {
            fact('Читать', chatsText(agent.groupIds));
            // Числовые ID без username считаем чатами, даже если их сняли с отметки.
            const isChat = r => chatIds.includes(key(r)) || /^-?\d+$/.test(r);
            const sendChats = agent.recipients.filter(isChat);
            if (sendChats.length) fact('Писать', chatsText(sendChats));
            const extra = agent.recipients.filter(r => !isChat(r));
            if (extra.length) fact('Адресаты', short(extra.map(titleOf)));
        }
        if (agent.anyRecipient) fact('Писать', 'в любой чат и любому человеку');
        const sendModes = {ask: 'спрашивать меня', deny: 'запрещена', allow: 'без подтверждения'};
        if (!agent.tokenless && agent.permissions.some(p => ['messages.send', 'content.publish', 'messages.delete', 'messages.trash'].includes(p))) fact('Отправка', sendModes[agent.sendMode || 'allow']);
        if (agent.trashChatId) fact('Корзина', titleOf(agent.trashChatId));
        const chips = node('div', undefined, 'agent-perms');
        for (const p of agent.permissions) chips.append(node('span', permissions[p] || p, /^(?:vk|instagram|youtube)\./.test(p) ? 'vk' : ''));
        card.append(head, facts, chips);

        const actions = node('div', undefined, 'agent-actions'), instructions = node('div', undefined, 'agent-instructions');
        instructions.hidden = true;
        const prompt = node('textarea');
        prompt.readOnly = true;
        prompt.rows = 6;
        prompt.value = instructionsText(agent);
        prompt.setAttribute('aria-label', 'Инструкция для нового чата с агентом');
        const copy = node('button', 'Скопировать', 'small'), copied = node('span');
        copied.setAttribute('role', 'status');
        copy.type = 'button';
        copy.onclick = () => action(async () => {
            copied.textContent = '';
            await navigator.clipboard.writeText(prompt.value);
            copied.textContent = 'Скопировано.';
        });
        instructions.append(node('p', 'Вставьте в новый чат с агентом. Ключ в инструкции не нужен: агент берёт его из своего хранилища.', 'muted'), prompt, copy, copied);
        const toggle = node('button', 'Инструкция', 'secondary small');
        toggle.setAttribute('aria-expanded', 'false');
        toggle.onclick = () => {
            instructions.hidden = !instructions.hidden;
            toggle.setAttribute('aria-expanded', String(!instructions.hidden));
        };
        if (agent.tokenless) {
            actions.append(toggle, node('small', 'Отключается в блоке «Доступ без токена» ниже.'));
            card.append(actions, instructions);
            return card;
        }
        const edit = node('button', expired ? 'Продлить' : 'Изменить права', 'secondary small');
        edit.onclick = () => openForm(agent);
        const reissue = node('button', 'Перевыпустить', 'secondary small');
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
        const revoke = node('button', 'Отозвать', 'secondary small danger-text');
        confirmClick(revoke, 'Отозвать ключ?', () => action(async () => {
            await api('agents/' + agent.id + '/revoke', {});
            await refresh();
        }));
        actions.append(...(expired ? [edit, revoke] : [edit, toggle, reissue, revoke]));
        card.append(actions, instructions);
        return card;
    }

    // Списки чатов обновляются сразу после сохранения выбора в разделе «Чаты».
    function renderChatOptions() {
        options($('securityTrashChat'), [['', 'не задана'], ...groups().map(g => [g.id, chatLabel(g)])]);
        options($('grantChat'), [['manual', 'Ручной текст и публичные источники'], ...groups().map(g => [g.id, g.title || g.id])]);
        if (!$('securityAgentPanel').hidden) {
            sortChats();
            renderChats();
            syncForm();
        }
    }

    async function refresh() {
        const [registry, status, proposals] = await Promise.all([api('agents'), api('security'), api('rule-proposals')]);
        await renderStorage();
        agents = registry.agents;
        $('securityTokenless').checked = status.tokenlessAccess;
        $('securityTokenlessInfo').textContent = status.tokenlessAccess ? 'Включено: все операции в выбранных чатах доступны без токена.' : 'Выключено: агентам требуется токен.';
        $('protectionStatus').textContent = status.storageMode === 'protected' ? 'Файлы зашифрованы. Приёмка подписи и Keychain ещё не подтверждена.' : 'Режим разработки: файлы не зашифрованы. Другие приложения этого пользователя могут их прочитать.';
        renderChatOptions();
        options($('grantAgent'), agents.filter(a => a.expiresAt > Date.now()).map(a => [a.id, a.name]));
        const live = a => a.tokenless || a.expiresAt > Date.now();
        const newest = (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
        const cards = agents.filter(live).sort(newest).map(agentCard);
        if (!cards.length) cards.push(node('p', 'Действующих ключей нет. Нажмите «Новый ключ»: шаблон «Помощник в Telegram» даёт агенту читать и писать во все отмеченные чаты с вашим подтверждением.', 'muted'));
        $('securityAgents').replaceChildren(...cards);
        const expired = agents.filter(a => !live(a)).sort(newest);
        $('securityExpired').hidden = !expired.length;
        $('securityExpiredTitle').textContent = `Истёкшие ключи: ${expired.length}`;
        $('securityExpiredList').replaceChildren(...expired.map(agentCard));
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
        const pending = proposals.proposals.filter(p => p.status === 'pending');
        $('securityProposals').replaceChildren(...pending.map(proposalRow));
        if (!pending.length) $('securityProposals').append(node('p', 'Новых предложений нет.', 'muted'));
        $('securityProposalsCount').textContent = pending.length ? String(pending.length) : '';
        $('securityProposalsCount').hidden = !pending.length;
        if ($('agentsBadge')) {
            $('agentsBadge').textContent = pending.length ? String(pending.length) : '';
            $('agentsBadge').hidden = !pending.length;
        }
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

    // The panel form doubles as the edit form; editingAgent switches it between the two.
    let editingAgent = null;

    function showIssued(result) {
        $('securityIssued').hidden = false;
        const {agent} = result;
        const chatIds = groups().map(g => key(g.id));
        const chats = agent.allChats
            ? ['Чаты: все, которые я отметил в Monitor. Актуальный список — GET /v1/groups.']
            : [`Чаты для чтения: ${agent.groupIds.map(titleOf).join(', ') || 'нет'}`,
                `Куда можно отправлять: ${agent.recipients.map(r => chatIds.includes(key(r)) ? titleOf(r) : r).join(', ') || 'нет'}`];
        $('securityKey').value = [
            `API: ${location.origin}/v1`,
            `Authorization: Bearer ${result.key}`,
            `ID агента: ${agent.id}`,
            `Права: ${agent.permissions.join(', ')}`,
            ...chats,
            ...(agent.allChats && agent.recipients.length ? [`Ещё адресаты: ${agent.recipients.join(', ')}`] : []),
            ...(agent.anyRecipient ? ['Писать и править можно в любой чат и любому человеку: адресат — @username, ID или телефон (проверь через GET /v1/resolve).'] : []),
            ...(agent.trashChatId ? [`Чат-корзина: ${titleOf(agent.trashChatId)}`] : []),
            'Сначала прочитай GET /v1/help. claimToken обязателен для результата задачи. Не публикуй без моего задания. Ключ показывается только сейчас; сохрани его в своём защищённом хранилище.',
            findHint,
            ...(agent.permissions.some(p => p.startsWith('vk.')) ? [vkHint] : []),
            ...(agent.permissions.some(p => p.startsWith('instagram.')) ? [igHint] : []),
            ...(agent.permissions.some(p => p.startsWith('youtube.')) ? [ytHint] : [])
        ].join('\n');
    }

    $('securityAgentForm').onsubmit = e => {
        e.preventDefault();
        action(async () => {
            const all = $('securityScopeAll').checked;
            const permissionsChosen = permissionInputs().filter(i => i.checked).map(i => i.value);
            if (!permissionsChosen.length) throw new Error('Отметьте хотя бы одно право.');
            const sendChats = all ? [] : groups().filter(g => picked.send.has(key(g.id))).map(g => g.id);
            const body = {
                name: $('securityAgentName').value,
                permissions: permissionsChosen,
                allChats: all,
                anyRecipient: $('securityAnyRecipient').checked,
                groupIds: all ? [] : groups().filter(g => picked.read.has(key(g.id))).map(g => g.id),
                recipients: [...sendChats, ...$('securityRecipients').value.split(/[\n,]/).map(s => s.trim()).filter(Boolean)],
                sendMode: $('securitySendMode').value,
                trashChatId: $('securityTrashChat').value || null,
                expiresAt: Date.now() + Number($('securityDays').value) * 86400000
            };
            if (editingAgent) {
                await api('agents/' + editingAgent.id, body);
                closeForm();
                await refresh();
                $('securityAgentsInfo').textContent = 'Права обновлены. Ключ прежний, агенту ничего пересылать не нужно.';
                return;
            }
            const result = await api('agents', body);
            closeForm();
            showIssued(result);
            await refresh();
            $('securityIssued').scrollIntoView({behavior: 'smooth'});
        }, 'securityAgentInfo');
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
    return {refresh, renderChatOptions, agents: () => agents};
}
