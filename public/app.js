import {sourceSections} from './source-sections.mjs';
import {initContent} from './content.js';
import {initVk} from './vk.js';
import {initInstagram} from './instagram.js';
import {initYoutube} from './youtube.js';
import {initSecurity, ownerSession, signedOut} from './security.js';
import {emptyState, initUiEnhancements, registerCommandSources, selectSubtab, syncPageTitle} from './ui.js';

const $ = id => document.getElementById(id);
let token = '', phase = '', lastPhase = '', configured = false;
let groups = [], folders = [], selected = new Set(), saved = new Set(), selectedGroups = [];
let rules = [], rulesLoaded = false, editingRule = null, readState = null, findings = [];
let securityController;
const collapsedFolders = new Set();

async function api(url, body) {
    if (!token) throw new Error('Требуется вход владельца.');
    const r = await fetch('/api/' + url, body === undefined ? {} : {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-Monitor-Token': token},
        body: JSON.stringify(body),
    });
    const data = r.headers.get('content-type')?.includes('json') ? await r.json() : {};
    if (r.status === 401 && data.authenticationRequired) {
        token = '';
        signedOut();
    }
    if (!r.ok) throw new Error(data.error || 'Ошибка запроса');
    return data;
}

const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
};
const fmtMs = ms => ms ? new Date(ms).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
}) : '—';
const fmtDate = sec => fmtMs(sec * 1000);
const sameSet = (a, b) => a.size === b.size && [...a].every(x => b.has(x));
const groupTitle = id => selectedGroups.find(g => g.id === id)?.title || groups.find(g => g.id === id)?.title || 'Чат ' + id;
const WORKER_NAMES = {
    default: 'по умолчанию',
    ollama: 'локальная модель',
    api: 'облачная модель',
    agent: 'внешний агент'
};
const store = {
    get: k => {
        try {
            return localStorage.getItem(k);
        } catch {
            return null;
        }
    }, set: (k, v) => {
        try {
            localStorage.setItem(k, v);
        } catch { /* без хранилища */
        }
    }
};

// ---- Общие помощники: статусы, toast, загрузка, подтверждение ----
function flash(id, text, isError) {
    $(id).textContent = text;
    $(id).classList.toggle('bad', !!isError);
}

function toast(text, {error = false, undo} = {}) {
    const t = el('div', 'toast' + (error ? ' error' : '')), close = () => t.remove();
    t.append(el('span', null, text));
    if (undo) {
        const b = el('button', null, 'Вернуть');
        b.onclick = () => {
            undo();
            close();
        };
        t.append(b);
    }
    $('toasts').append(t);
    setTimeout(close, error ? 8000 : 5000);
}

// Ошибка показывается рядом с действием (infoId) или всплывающим сообщением — но не в другом конце страницы.
async function action(fn, infoId) {
    try {
        await fn();
    } catch (e) {
        if (!token) return;
        if (infoId) flash(infoId, e.message, true); else toast(e.message, {error: true});
    }
}

async function busy(btn, fn) {
    btn.disabled = true;
    btn.classList.add('loading');
    try {
        return await fn();
    } finally {
        btn.disabled = false;
        btn.classList.remove('loading');
    }
}

// Опасное действие — по второму нажатию в течение 4 секунд.
function confirmClick(btn, question, fn, needed = () => true) {
    let timer = null, label = '';
    const disarm = () => {
        clearTimeout(timer);
        timer = null;
        btn.textContent = label;
        btn.classList.remove('armed');
    };
    btn.onclick = () => {
        if (timer) {
            disarm();
            return fn();
        }
        if (!needed()) return fn();
        label = btn.textContent;
        btn.textContent = question;
        btn.classList.add('armed');
        timer = setTimeout(disarm, 4000);
    };
}

function fillSelect(select, options, value) {
    const key = JSON.stringify(options);
    if (select.dataset.key !== key) {
        select.dataset.key = key;
        select.replaceChildren(...options.map(([v, t]) => {
            const o = el('option', null, t);
            o.value = v;
            return o;
        }));
    }
    if (value !== undefined && options.some(([v]) => String(v) === String(value))) select.value = value;
}

// Опрос раз в 5 секунд не должен перерисовывать список, если данные не изменились.
const renderKeys = {};

function changed(name, data) {
    const k = JSON.stringify(data);
    if (renderKeys[name] === k) return false;
    renderKeys[name] = k;
    return true;
}

// ---- Вкладки и первые шаги ----
const TABS = ['findings', 'rules', 'chats', 'content', 'vk', 'instagram', 'youtube', 'outgoing', 'tools', 'agents', 'settings'];
const ALIASES = {connection: 'settings', llmBox: 'settings', read: 'chats'};
let activeTab = '';

function showTab() {
    const h = location.hash.slice(1).split('/')[0], wanted = ALIASES[h] || h;
    const tab = TABS.includes(wanted) ? wanted : phase === 'connected' ? 'findings' : 'settings';
    if (tab === activeTab) return;
    activeTab = tab;
    for (const t of document.querySelectorAll('.tab')) t.hidden = t.dataset.tab !== tab;
    for (const a of document.querySelectorAll('#tabs a')) a.classList.toggle('active', a.dataset.tab === tab);
    syncPageTitle(tab);
    window.scrollTo(0, 0);
    if (tab === 'findings') {
        highlightSince = seenAt;
        markSeen();
    }
    renderSteps();
}

window.onhashchange = showTab;

function renderSteps() {
    const steps = [
        [configured, 'Укажите API-реквизиты Telegram', 'settings'],
        [phase === 'connected', 'Подключите аккаунт по QR-коду', 'settings'],
        [saved.size > 0, 'Отметьте чаты, которые нужно читать', 'chats'],
        [!rulesLoaded || rules.length > 0, 'Создайте правило: что искать и как часто', 'rules'],
    ];
    $('onboarding').hidden = steps.every(s => s[0]) || activeTab !== 'findings';
    const doneCount = steps.filter(s => s[0]).length;
    if ($('onboardingCount')) $('onboardingCount').textContent = `${doneCount} из ${steps.length}`;
    if ($('onboardingBar')) {
        $('onboardingBar').max = steps.length;
        $('onboardingBar').value = doneCount;
    }
    if (!changed('steps', steps.map(s => s[0]))) return;
    $('steps').replaceChildren(...steps.map(([ok, text, tab], i) => {
        const li = el('li', ok ? 'done' : '');
        li.append(el('span', 'mark', ok ? '✓' : String(i + 1)), el('span', null, text));
        if (!ok) {
            const a = el('a', null, 'Перейти →');
            a.href = '#' + tab;
            li.append(a);
        }
        return li;
    }));
}

// ---- Подключение ----
async function poll() {
    try {
        const s = await api('status');
        lastPhase = phase;
        phase = s.phase;
        configured = !!s.configured;
        // Вход завершился без перезагрузки страницы — перезагружаем сами, чтобы всё подтянулось с нуля.
        if (phase === 'connected' && ['qr', 'password'].includes(lastPhase)) {
            location.reload();
            return;
        }
        $('configInfo').textContent = s.credentialsFromEnv ? 'Реквизиты взяты из файла .env на этом компьютере. Меняются только там.'
            : s.configured ? 'Реквизиты сохранены локально. Хэш не возвращается в браузер.' : 'Сначала укажите свои API-реквизиты.';
        $('configForm').hidden = !!s.credentialsFromEnv;
        if (!s.configured) $('credentials').open = true;
        const stateText = ({
            idle: 'Аккаунт ещё не подключён',
            connecting: 'Подключаемся к Telegram…',
            qr: 'Отсканируйте QR-код на телефоне',
            password: 'Telegram запросил пароль 2FA',
            connected: 'Подключён: ' + s.user
        })[phase];
        $('state').textContent = stateText;
        $('state').classList.toggle('ok', phase === 'connected');
        $('statusPill').textContent = phase === 'connected' ? '● ' + (s.user || 'Telegram подключён') : '○ ' + stateText;
        $('statusPill').className = 'pill' + (phase === 'connected' ? ' ok' : '');
        $('profileLink').hidden = phase !== 'connected';
        if (phase === 'connected' && $('profileLink').dataset.at !== String(s.connectedAt)) {
            $('profileLink').dataset.at = s.connectedAt;
            $('profileLink').href = s.profileUrl;
            $('profilePhoto').hidden = false;
            $('profileLink').dataset.initial = (s.user || '?')[0].toUpperCase();
            $('profilePhoto').onerror = () => $('profilePhoto').hidden = true;
            $('profilePhoto').src = '/api/me/photo?' + s.connectedAt;
        }
        $('connect').hidden = phase === 'connected';
        $('connect').disabled = !s.configured || ['connecting', 'qr', 'password'].includes(phase) || s.cooldownUntil > Date.now();
        $('connect').textContent = s.configured ? 'Подключить Telegram' : 'Сначала укажите API-реквизиты';
        $('cancel').hidden = !['qr', 'password'].includes(phase);
        $('reconnect').hidden = phase !== 'connected';
        $('reconnect').disabled = phase === 'connecting';
        if (!$('groupsLoad').classList.contains('loading')) $('groupsLoad').disabled = phase !== 'connected';
        $('passwordForm').hidden = phase !== 'password';
        $('qrbox').hidden = phase !== 'qr' || !s.qr;
        if (s.qr && $('qr').src !== s.qr) $('qr').src = s.qr;
        if (!s.qr) $('qr').removeAttribute('src');
        $('error').textContent = s.error || '';
        saved = new Set(s.selection);
        if (groups.length) updateSaveBar();
        const before = JSON.stringify(selectedGroups);
        selectedGroups = s.selectedGroups;
        if (before !== JSON.stringify(selectedGroups)) renderSources();
        if (phase === 'connected' && !groups.length && !groupsAutoLoaded) {
            groupsAutoLoaded = true;
            void action(loadGroups);
        }
        renderSteps();
    } catch (e) {
        $('state').textContent = 'Локальный сервер недоступен.';
        $('statusPill').textContent = '○ Сервер недоступен';
        $('statusPill').className = 'pill bad';
    } finally {
        if (token) setTimeout(poll, ['qr', 'password', 'connecting'].includes(phase) ? 1000 : 3000);
    }
}

$('configForm').onsubmit = e => {
    e.preventDefault();
    action(async () => {
        await api('config', {apiId: $('apiId').value, apiHash: $('apiHash').value});
        $('apiHash').value = '';
        $('credentials').open = false;
        $('error').textContent = '';
        toast('Реквизиты сохранены');
    });
};
$('connect').onclick = () => action(async () => {
    $('connect').disabled = true;
    $('error').textContent = '';
    await api('connect', {});
});
$('cancel').onclick = () => action(() => api('cancel', {}));
$('reconnect').onclick = () => action(async () => {
    $('reconnect').disabled = true;
    $('error').textContent = '';
    await api('reconnect', {});
});
$('passwordForm').onsubmit = e => {
    e.preventDefault();
    const password = $('password').value;
    $('password').value = '';
    action(async () => {
        await api('password', {password});
        location.reload();
    });
};

// ---- Чаты ----
function sectionIds(key) {
    if (key === 'saved') return groups.filter(g => g.kind === 'saved');
    if (key === 'archive') return groups.filter(g => g.kind !== 'saved' && g.archived);
    const regular = groups.filter(g => g.kind !== 'saved' && !g.archived);
    if (key === 'unfiled') return regular.filter(g => !g.folders?.length);
    return regular.filter(g => g.folders?.some(f => String(f) === key));
}

function updateSaveBar() {
    const dirty = !sameSet(selected, saved);
    $('saveBar').classList.toggle('dirty', dirty);
    $('saved').textContent = `Отмечено: ${selected.size}` + (dirty ? ' · не сохранено' : '');
    if ($('groupsCounter')) $('groupsCounter').textContent = groups.length ? `Выбрано: ${selected.size} из ${groups.length}` : '';
    $('save').disabled = !dirty;
    for (const span of document.querySelectorAll('#groups .count')) {
        const all = sectionIds(span.dataset.key);
        span.textContent = `${all.filter(g => selected.has(g.id)).length} из ${all.length}`;
    }
}

function renderGroups() {
    const query = $('search').value.toLocaleLowerCase();
    $('groups').replaceChildren();
    if (!groups.length) {
        if (!selectedGroups.length) $('groups').append(el('p', 'empty', 'Список появится после подключения Telegram.'));
        for (const g of selectedGroups) $('groups').append(el('div', 'group', (g.title || g.id) + (g.kind === 'channel' ? ' · канал' : '') + (g.forum ? ' · с топиками' : '')));
        return;
    }
    const list = $('onlySelected').checked ? groups.filter(g => selected.has(g.id)) : groups;
    const sections = sourceSections(list, folders, selected, 50, query);
    const appendGroup = (g, pinned) => {
        const row = el('div', 'group'), label = el('label'), check = el('input');
        check.type = 'checkbox';
        check.checked = selected.has(g.id);
        check.dataset.sourceId = g.id;
        // Без перерисовки: строка остаётся под курсором, отметки того же чата в других папках синхронизируются.
        check.onchange = () => {
            check.checked ? selected.add(g.id) : selected.delete(g.id);
            for (const c of document.querySelectorAll('#groups input[data-source-id]')) if (c.dataset.sourceId === g.id) c.checked = check.checked;
            updateSaveBar();
        };
        const avatar = el('span', 'avatar small'), photo = el('img');
        avatar.dataset.initial = [...(g.title || '?')][0].toUpperCase();
        photo.loading = 'lazy';
        photo.alt = '';
        photo.onerror = () => photo.remove();
        photo.src = '/api/groups/' + encodeURIComponent(g.id) + '/photo';
        avatar.append(photo);
        label.append(check, avatar, document.createTextNode(g.title || g.id));
        const chip = {channel: 'канал', user: 'личный', bot: 'бот'}[g.kind];
        if (chip) label.append(el('span', 'chip', chip));
        if (pinned) label.append(el('span', 'chip', 'закреплён'));
        if (g.forum) label.append(el('span', 'chip', 'топики'));
        row.append(label);
        if (g.link) {
            const open = el('a', 'open-link', '↗');
            open.href = g.link;
            open.target = '_blank';
            open.rel = 'noopener';
            open.title = 'Открыть в Telegram';
            row.append(open);
        }
        return row;
    };
    for (const section of sections) {
        const details = el('details', 'source-folder'), summary = el('summary'), body = el('div', 'folder-body');
        const count = el('span', 'count');
        count.dataset.key = section.key;
        summary.append(el('span', null, section.title), count);
        details.open = !!query || !collapsedFolders.has(section.key);
        details.ontoggle = () => {
            if (query) return;
            details.open ? collapsedFolders.delete(section.key) : collapsedFolders.add(section.key);
        };
        for (const g of section.sources) body.append(appendGroup(g, section.pinned?.includes(g.id)));
        details.append(summary, body);
        $('groups').append(details);
    }
    if (!sections.length) $('groups').append(el('p', 'empty', 'Ничего не найдено.'));
    updateSaveBar();
}

function renderSources() {
    securityController?.renderChatOptions();
    const options = selectedGroups.map(g => [g.id, (g.title || 'Чат ' + g.id) + (g.kind === 'channel' ? ' · канал' : '') + (g.forum ? ' · топики' : '')]);
    const empty = [['', 'Сначала отметьте чаты']];
    fillSelect($('readGroup'), options.length ? options : empty, $('readGroup').value);
    fillSelect($('ruleGroup'), options.length ? options : empty, editingRule?.groupId || $('ruleGroup').value);
    fillSelect($('sendPick'), [['', 'Выберите…'], ['me', 'Избранное (me)'], ...options]);
    if (!groups.length) renderGroups();
    void loadTopics($('readGroup'), $('readTopic'));
    void loadTopics($('ruleGroup'), $('ruleTopic'), editingRule?.topicId);
    renderKeys.rules = null;
    renderRules();
}

let groupsLoading = false, groupsAutoLoaded = false;

async function loadGroups(fresh) {
    if (groupsLoading) return;
    groupsLoading = true;
    try {
        await busy($('groupsLoad'), async () => {
            const data = await api(fresh ? 'groups?fresh=1' : 'groups');
            const dirty = groups.length && !sameSet(selected, saved);
            groups = data.groups;
            folders = data.folders || [];
            if (data.warning) toast(data.warning, {error: true});
            if (!dirty) selected = new Set(saved);
            $('groupTools').hidden = false;
            $('saveBar').hidden = false;
            renderGroups();
        });
    } finally {
        groupsLoading = false;
    }
}

$('groupsLoad').onclick = () => action(() => loadGroups(true));
$('search').oninput = renderGroups;
$('onlySelected').onchange = renderGroups;
$('save').onclick = () => action(() => busy($('save'), async () => {
    const ids = [...selected];
    const result = await api('selection', {ids});
    saved = new Set(ids);
    if (result.selectedGroups) {
        selectedGroups = result.selectedGroups;
        renderSources();
    }
    renderSteps();
    toast(`Сохранено. Отслеживается чатов: ${saved.size}`);
}).finally(() => {
    if ($('save')) updateSaveBar();
}));
window.addEventListener('beforeunload', e => {
    if (groups.length && !sameSet(selected, saved)) e.preventDefault();
});

// ---- Топики ----
const topicCache = new Map();

async function topicsOf(groupId) {
    const g = selectedGroups.find(x => x.id === groupId);
    if (!g?.forum || phase !== 'connected') return null;
    if (!topicCache.has(g.id)) topicCache.set(g.id, (await api('topics/' + encodeURIComponent(g.id))).topics);
    return topicCache.get(g.id);
}

const topicOptions = (topics, first) => [[0, first], [1, 'Общая'], ...topics.filter(t => t.id !== 1).map(t => [t.id, t.title + (t.closed ? ' (закрыт)' : '')])];

async function loadTopics(groupSelect, topicSelect, value) {
    const forum = selectedGroups.find(x => x.id === groupSelect.value)?.forum;
    try {
        const topics = await topicsOf(groupSelect.value);
        if (!topics) {
            fillSelect(topicSelect, [[0, forum ? 'Все топики' : 'Без топиков']]);
            topicSelect.disabled = true;
            return;
        }
        fillSelect(topicSelect, topicOptions(topics, 'Все топики'), value ?? topicSelect.value);
        topicSelect.disabled = false;
    } catch (e) {
        fillSelect(topicSelect, [[0, 'Все топики']]);
        topicSelect.disabled = true;
    }
}

$('readGroup').onchange = async () => {
    await loadTopics($('readGroup'), $('readTopic'), 0);
    if ($('readGroup').value) void action(() => busy($('readBtn'), () => readPage(true)), 'readInfo');
};
$('ruleGroup').onchange = () => loadTopics($('ruleGroup'), $('ruleTopic'), 0);

// ---- Чтение сообщений ----
function replyButtons(container, groupId, m) {
    const reply = el('button', 'link-btn', 'Ответить в чате');
    reply.onclick = () => prefillSend({recipient: groupId, topicId: m.topicId > 1 ? m.topicId : 0, replyTo: m.id});
    container.append(reply);
    const author = m.senderUsername ? '@' + m.senderUsername : m.senderId && !String(m.senderId).startsWith('-') ? m.senderId : null;
    if (author) {
        const dm = el('button', 'link-btn', 'Написать автору');
        dm.onclick = () => prefillSend({recipient: author});
        container.append(dm);
    }
}

// Вложение: описание и, если есть, превью. Клик по превью увеличивает его.
function appendMedia(container, groupId, m) {
    if (!m.media) return;
    const label = m.media.label;
    container.append(el('p', 'media', '📎 ' + label[0].toUpperCase() + label.slice(1)));
    if (!m.media.thumb || !groupId || !m.id) return;
    const img = el('img', 'thumb');
    img.loading = 'lazy';
    img.alt = label;
    img.title = 'Нажмите, чтобы увеличить';
    img.src = `/api/media/${encodeURIComponent(groupId)}/${m.id}`;
    img.onerror = () => img.remove();
    img.onclick = () => img.classList.toggle('big');
    container.append(img);
}

function renderMessage(m) {
    const article = el('article', 'message');
    const meta = el('div', 'meta');
    meta.append(el('span', null, fmtDate(m.date)), el('strong', null, m.senderName || m.senderId || 'Неизвестный'));
    if (m.topicTitle) meta.append(el('span', 'chip', m.topicTitle));
    if (m.link) {
        const a = el('a', null, 'открыть');
        a.href = m.link;
        a.target = '_blank';
        a.rel = 'noreferrer';
        meta.append(a);
    }
    replyButtons(meta, readState.groupId, m);
    article.append(meta);
    appendMedia(article, readState.groupId, m);
    if (m.text || (m.hasMedia && !m.media)) article.append(el('p', null, m.text || '[вложение]'));
    return article;
}

async function readPage(reset) {
    if (reset) readState = {groupId: $('readGroup').value, topicId: Number($('readTopic').value || 0), before: 0};
    if (!readState?.groupId) throw new Error('Сначала отметьте и сохраните чаты.');
    const q = new URLSearchParams({limit: 30, before: readState.before, topicId: readState.topicId});
    const data = await api(`messages/${encodeURIComponent(readState.groupId)}?${q}`);
    if (reset) $('messages').replaceChildren();
    for (const m of data.messages) $('messages').append(renderMessage(m));
    if (reset && !data.messages.length) $('messages').append(el('p', 'empty', 'Доступных сообщений нет.'));
    readState.before = data.nextBefore || 0;
    $('readMore').hidden = !data.hasMore;
    flash('readInfo', '');
}

$('readBtn').onclick = () => action(() => busy($('readBtn'), () => readPage(true)), 'readInfo');
$('readMore').onclick = () => action(() => busy($('readMore'), () => readPage(false)), 'readInfo');

// ---- ИИ-исполнитель ----
const defaultWorker = () => document.querySelector('input[name=defaultWorker]:checked')?.value;

function updateWorkerFields() {
    const all = $('llmAll').checked, w = defaultWorker();
    for (const f of document.querySelectorAll('fieldset[data-worker]')) f.hidden = !all && f.dataset.worker !== w;
    document.querySelector('#llmForm .cols').classList.toggle('single', !all);
}

for (const r of document.querySelectorAll('input[name=defaultWorker]')) r.onchange = updateWorkerFields;
$('llmAll').onchange = updateWorkerFields;

async function loadLlm() {
    const s = await api('llm');
    for (const r of document.querySelectorAll('input[name=defaultWorker]')) r.checked = r.value === s.defaultWorker;
    $('ollamaUrl').value = s.ollama.baseUrl;
    $('ollamaCtx').value = s.ollama.numCtx;
    $('apiUrl').value = s.api.baseUrl;
    $('apiModel').value = s.api.model;
    $('apiKeyInfo').textContent = s.api.hasKey ? 'Ключ сохранён. Оставьте поле пустым, чтобы не менять.' : 'Ключ не задан.';
    updateWorkerFields();
    let models = [];
    try {
        models = (await api('llm/models?worker=ollama')).models;
    } catch (e) {
        if (s.defaultWorker === 'ollama') flash('llmSaved', e.message, true);
    }
    if (!models.includes(s.ollama.model)) models.unshift(s.ollama.model);
    fillSelect($('ollamaModel'), models.map(m => [m, m]), s.ollama.model);
}

async function saveLlm() {
    await api('llm', {
        defaultWorker: defaultWorker(),
        ollama: {baseUrl: $('ollamaUrl').value, model: $('ollamaModel').value, numCtx: Number($('ollamaCtx').value)},
        api: {baseUrl: $('apiUrl').value, model: $('apiModel').value, apiKey: $('apiKey').value},
    });
    $('apiKey').value = '';
}

$('llmForm').onsubmit = e => {
    e.preventDefault();
    action(() => busy(e.submitter || $('llmForm').querySelector('button:not([type])'), async () => {
        await saveLlm();
        flash('llmSaved', 'Сохранено');
        await loadLlm();
    }), 'llmSaved');
};
for (const b of document.querySelectorAll('[data-check]')) {
    b.textContent = 'Сохранить и проверить';
    b.onclick = () => action(() => busy(b, async () => {
        await saveLlm();
        const {models} = await api('llm/models?worker=' + b.dataset.check);
        flash('llmSaved', `Связь есть. Доступно моделей: ${models.length}`);
        await loadLlm();
    }), 'llmSaved');
}

// ---- Правила ----
const TEMPLATES = {
    leads: 'Найди сообщения, где кто-то ищет подрядчика, исполнителя или сотрудника. Укажи, что нужно сделать, бюджет и сроки, если они есть. Рекламу самих исполнителей не включай.',
    mentions: 'Найди сообщения, где обсуждают [тему / продукт / компанию]. Кратко перескажи, что говорят, и отметь негатив и вопросы.',
    questions: 'Найди вопросы участников, на которые в чате так и не ответили. Сформулируй вопрос коротко.',
};
const ACTION_TEXT = {
    notify: ['Заголовок уведомления (к нему добавятся заявка, ссылка и объяснение модели)', 'Например: Новая заявка на разработку'],
    dm: ['Текст сообщения автору заявки', 'Точный текст от вашего имени'],
    reply: ['Текст ответа в чате', 'Точный текст ответа от вашего имени'],
};

function updateActionFields() {
    const mode = $('ruleAction').value;
    for (const node of document.querySelectorAll('#ruleForm [data-show]')) node.hidden = node.dataset.show === 'notify' ? mode !== 'notify' : mode === 'none';
    const [label, placeholder] = ACTION_TEXT[mode] || ['', ''];
    $('ruleActionTextLabel').textContent = label;
    $('ruleActionText').placeholder = placeholder;
}

$('ruleAction').onchange = updateActionFields;
for (const b of document.querySelectorAll('[data-template]')) b.onclick = () => {
    const before = $('rulePrompt').value;
    $('rulePrompt').value = TEMPLATES[b.dataset.template];
    if (before.trim() && !Object.values(TEMPLATES).includes(before)) toast('Промпт заменён шаблоном', {
        undo: () => {
            $('rulePrompt').value = before;
        }
    });
};
for (const b of document.querySelectorAll('[data-interval]')) b.onclick = () => {
    $('ruleInterval').value = b.dataset.interval;
};

function ruleBody() {
    return {
        name: $('ruleName').value,
        groupId: $('ruleGroup').value,
        topicId: Number($('ruleTopic').value || 0),
        prompt: $('rulePrompt').value,
        intervalMinutes: Number($('ruleInterval').value),
        lookbackHours: Number($('ruleLookback').value),
        agentId: $('ruleAgent').value || null,
        worker: $('ruleWorker').value,
        enabled: $('ruleEnabled').checked,
        action: {
            mode: $('ruleAction').value,
            text: $('ruleActionText').value,
            recipient: $('ruleRecipient').value,
            minImportance: $('ruleImportance').value,
            maxPerRun: Number($('ruleMaxContacts').value),
            cooldownHours: Number($('ruleContactCooldown').value),
            personalize: $('rulePersonalize').checked,
            contactText: $('ruleContactText').value,
            contactCriteria: $('ruleContactCriteria').value
        },
    };
}

function openEditor(rule) {
    editingRule = rule;
    $('ruleForm').reset();
    fillSelect($('ruleAgent'), [['', 'Не назначен'], ...(securityController?.agents() || []).filter(a => a.permissions.includes('analysis.run')).map(a => [a.id, a.name])], rule?.agentId || '');
    if (rule) {
        const a = rule.action || {};
        $('ruleAction').value = a.mode || 'none';
        $('ruleActionText').value = a.text || '';
        $('ruleRecipient').value = a.recipient || 'me';
        $('ruleImportance').value = a.minImportance || 'high';
        $('ruleMaxContacts').value = a.maxPerRun || 3;
        $('ruleContactCooldown').value = a.cooldownHours || 720;
        $('rulePersonalize').checked = !!a.personalize;
        $('ruleContactText').value = a.contactText || '';
        $('ruleContactCriteria').value = a.contactCriteria || '';
        $('ruleName').value = rule.name;
        $('rulePrompt').value = rule.prompt;
        $('ruleInterval').value = rule.intervalMinutes;
        $('ruleLookback').value = rule.lookbackHours || 24;
        $('ruleWorker').value = rule.worker || 'default';
        $('ruleEnabled').checked = rule.enabled;
        $('ruleGroup').value = rule.groupId;
    }
    void loadTopics($('ruleGroup'), $('ruleTopic'), rule?.topicId ?? 0);
    updateActionFields();
    $('ruleEditorTitle').textContent = rule ? `Изменить правило «${rule.name}»` : 'Новое правило';
    $('ruleSubmit').textContent = rule ? 'Сохранить правило' : 'Добавить правило';
    flash('ruleFormInfo', '');
    $('ruleEditor').hidden = false;
    renderKeys.rules = null;
    renderRules();
    $('ruleEditor').scrollIntoView({behavior: 'smooth', block: 'start'});
    $('ruleName').focus({preventScroll: true});
}

function closeEditor() {
    editingRule = null;
    $('ruleForm').reset();
    $('ruleEditor').hidden = true;
    renderKeys.rules = null;
    renderRules();
}

$('ruleNew').onclick = () => openEditor(null);
$('ruleReset').onclick = closeEditor;
$('ruleForm').onsubmit = e => {
    e.preventDefault();
    action(() => busy($('ruleSubmit'), async () => {
        if (editingRule) await api('rules/' + editingRule.id, ruleBody()); else await api('rules', ruleBody());
        toast(editingRule ? 'Правило сохранено' : 'Правило добавлено');
        closeEditor();
        await loadRules();
    }), 'ruleFormInfo');
};
$('ruleOnce').onclick = () => action(() => busy($('ruleOnce'), async () => {
    const b = ruleBody(), hours = Number($('ruleLookback').value);
    await api('analyze', {
        name: (b.name || 'Проверка промпта') + ' (проверка)',
        groupId: b.groupId,
        topicId: b.topicId,
        prompt: b.prompt,
        worker: b.worker,
        agentId: b.agentId,
        hours
    });
    flash('ruleFormInfo', `Проверка за ${hours} ч запущена. Результат появится в «Последних запусках» ниже.`);
    await loadRules();
}), 'ruleFormInfo');

function topicLabel(groupId, topicId) {
    if (!topicId) return 'все топики';
    if (topicId === 1) return 'Общая';
    return topicCache.get(groupId)?.find(t => t.id === topicId)?.title || 'топик ' + topicId;
}

function renderRules() {
    if (!changed('rules', [rules, editingRule?.id, selectedGroups.length])) return;
    $('ruleList').replaceChildren();
    if (!rules.length) {
        $('ruleList').append(emptyState({
            icon: 'ic-sliders',
            title: 'Правил мониторинга пока нет',
            text: 'Создайте первое правило: выберите чат, опишите промптом, что искать, и задайте интервал проверки.',
            ctaText: '+ Создать правило',
            onCta: () => openEditor(null)
        }));
        return;
    }
    for (const r of rules) {
        const card = el('div', 'card' + (r.enabled ? '' : ' off') + (editingRule?.id === r.id ? ' editing' : ''));
        const head = el('div', 'card-head');
        head.append(el('strong', null, r.name), el('span', 'chip', r.enabled ? `каждые ${r.intervalMinutes} мин` : 'выключено'), el('span', 'chip', WORKER_NAMES[r.worker || 'default']));
        if (editingRule?.id === r.id) head.append(el('span', 'chip new', 'редактируется'));
        const sw = el('button', 'switch');
        sw.type = 'button';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', String(!!r.enabled));
        sw.setAttribute('aria-label', (r.enabled ? 'Выключить' : 'Включить') + ' правило ' + r.name);
        sw.onclick = () => action(async () => {
            sw.disabled = true;
            try {
                await api(`rules/${r.id}/toggle`, {});
                await loadRules();
            } finally {
                sw.disabled = false;
            }
        });
        head.append(sw);
        const meta = el('p', 'muted', `${groupTitle(r.groupId)} · ${topicLabel(r.groupId, r.topicId)} · последний запуск: ${fmtMs(r.lastRunAt)}${r.enabled ? ' · следующий: ' + fmtMs(r.nextRun) : ''}`);
        const promptEl = el('p', 'prompt clamped', r.prompt);
        promptEl.title = 'Нажмите, чтобы развернуть или свернуть промпт';
        promptEl.onclick = () => promptEl.classList.toggle('expanded');
        card.append(head, meta, promptEl);
        if (r.action?.mode && r.action.mode !== 'none') card.append(el('p', 'muted', `При находке: ${{
            notify: 'уведомление',
            dm: 'личное сообщение автору',
            reply: 'ответ в чате'
        }[r.action.mode]}${r.action.contactText ? ' + первый контакт по критериям' : ''}`));
        if (r.lastError) card.append(el('p', 'bad', 'Ошибка: ' + r.lastError));
        const actions = el('div', 'actions');
        const btn = (text, fn, cls = 'secondary small') => {
            const b = el('button', cls, text);
            b.onclick = () => action(() => busy(b, fn));
            actions.append(b);
            return b;
        };
        btn('Запустить сейчас', async () => {
            const d = await api(`rules/${r.id}/run`, {});
            toast(d.added ? 'Запуск поставлен в очередь' : 'Правило уже в очереди');
            await loadRules();
        });
        btn('Изменить', async () => openEditor(r));
        const del = btn('Удалить', null, 'secondary small danger');
        confirmClick(del, 'Точно удалить?', () => action(async () => {
            await api(`rules/${r.id}/delete`, {});
            if (editingRule?.id === r.id) closeEditor();
            toast(`Правило «${r.name}» удалено`);
            await loadRules();
        }));
        card.append(actions);
        $('ruleList').append(card);
    }
}

const JOB_STATUS = {
    pending: 'в очереди',
    running: 'выполняется',
    done: 'готово',
    failed: 'ошибка',
    cancelled: 'отменено'
};

function renderJobs(jobs) {
    if (!changed('jobs', jobs.slice(0, 20))) return;
    $('jobList').replaceChildren();
    if (!jobs.length) {
        $('jobList').append(el('p', 'empty', 'Запусков ещё не было.'));
        return;
    }
    for (const j of jobs.slice(0, 20)) {
        const row = el('div', 'job');
        row.append(el('span', 'status ' + j.status, JOB_STATUS[j.status] || j.status), el('strong', null, j.name), el('span', 'muted when', fmtMs(j.createdAt)));
        let details = WORKER_NAMES[j.effectiveWorker] + (j.model_used ? ' · ' + j.model_used : '');
        if (j.status === 'running') details += ' · ' + (j.progress || '');
        if (j.status === 'pending' && j.effectiveWorker === 'agent') details += ' · ждёт внешнего агента';
        if (j.status === 'done') details += ` · сообщений: ${j.messagesCount ?? '—'} · находок: ${j.findingsCount ?? 0}` + (j.completedAt && j.startedAt ? ` · ${Math.round((j.completedAt - j.startedAt) / 1000)} с` : '') + (j.truncated ? ' · обрезано по лимиту' : '');
        if (j.status === 'failed') details += ' · ' + j.error;
        const info = el('span', 'muted wrap', details);
        if (j.status === 'done' && j.findingsCount) {
            const a = el('a', null, ' → к находкам');
            a.href = '#findings';
            info.append(a);
        }
        row.append(info);
        if (j.status === 'pending' && j.effectiveWorker === 'agent') {
            const select = el('select');
            fillSelect(select, [['', 'Выберите агента'], ...(securityController?.agents() || []).filter(a => a.permissions.includes('analysis.run')).map(a => [a.id, a.name])], j.agentId || '');
            const assign = el('button', 'secondary small', 'Назначить');
            assign.onclick = () => action(async () => {
                await api('jobs/' + j.id + '/assign', {agentId: select.value});
                await loadRules();
            });
            row.append(select, assign);
        }
        if (j.status === 'pending') {
            const b = el('button', 'secondary small', 'Отменить');
            b.onclick = () => action(async () => {
                await api(`jobs/${j.id}/cancel`, {});
                await loadRules();
            });
            row.append(b);
        } else row.append(el('span'));
        $('jobList').append(row);
    }
}

async function loadRules() {
    const data = await api('rules');
    const first = !rulesLoaded;
    rules = data.rules;
    rulesLoaded = true;
    renderRules();
    renderJobs(data.jobs);
    renderSteps();
    fillSelect($('findingFilter'), [['', 'Все'], ...rules.map(r => [r.id, r.name])], $('findingFilter').value);
}

// ---- Находки ----
const IMPORTANCE = {high: 'важно', medium: 'полезно', low: 'слабое совпадение'};
let seenAt = Number(store.get('findingsSeenAt')) || 0, highlightSince = seenAt;
const hiding = new Map();

function markSeen() {
    if (activeTab !== 'findings' || document.hidden) return;
    const max = Math.max(seenAt, ...findings.map(f => f.createdAt || 0));
    if (max !== seenAt) {
        seenAt = max;
        store.set('findingsSeenAt', String(seenAt));
    }
    updateBadge();
}

function updateBadge() {
    const n = findings.filter(f => f.createdAt > seenAt && !hiding.has(f.id)).length;
    $('newBadge').hidden = !n;
    $('newBadge').textContent = n;
    document.title = (n ? `(${n}) ` : '') + 'AIANT Monitor';
}

document.addEventListener('visibilitychange', markSeen);
const IMPORTANCE_RANK = {high: 3, medium: 2, low: 1};

function visibleFindings() {
    const rule = $('findingFilter').value, imp = $('findingImportance').value,
        q = $('findingSearch').value.trim().toLocaleLowerCase(), onlyNew = $('findingNewOnly').checked;
    return findings.filter(f => !hiding.has(f.id)
        && (!rule || f.ruleId === rule)
        && (!imp || IMPORTANCE_RANK[f.importance] >= IMPORTANCE_RANK[imp])
        && (!onlyNew || f.createdAt > highlightSince)
        && (!q || [f.title, f.summary, f.groupTitle, f.ruleName, ...(f.messages || []).flatMap(m => [m.text, m.senderName])].some(t => t?.toLocaleLowerCase().includes(q))));
}

function renderFindings() {
    const list = visibleFindings();
    updateBadge();
    $('markSeen').hidden = !findings.some(f => f.createdAt > highlightSince);
    if (!changed('findings', [list, highlightSince])) return;
    $('findingList').replaceChildren();
    if (!list.length) {
        $('findingList').append(el('p', 'empty', findings.length ? 'По фильтрам ничего не найдено.' : 'Находки появятся после первого запуска правила.'));
        return;
    }
    for (const f of list) {
        const unseen = f.createdAt > highlightSince;
        const card = el('article', 'finding ' + f.importance + (unseen ? ' unseen' : ''));
        const head = el('div', 'card-head');
        if (unseen) head.append(el('span', 'chip new', 'новое'));
        head.append(el('span', 'chip', IMPORTANCE[f.importance] || f.importance), el('strong', null, f.title));
        const del = el('button', 'icon', '');
        del.title = 'Скрыть';
        del.setAttribute('aria-label', 'Скрыть находку');
        del.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
        del.onclick = () => hideFinding(f);
        head.append(del);
        card.append(head, el('p', 'muted', `${f.groupTitle || ''} · ${f.ruleName || ''} · ${fmtMs(f.createdAt)}`));
        if (f.summary) card.append(el('p', null, f.summary));
        const deliveryLabels = {sent:'Отправлено',pending:'В очереди',sending:'Отправляется',failed:'Ошибка отправки',unknown:'Доставка не подтверждена',cancelled:'Отменено',skipped:'Не отправлено'};
    for (const a of f.actions || []) {
      const target = a.mode === 'notify' ? ' · уведомление владельцу' : a.mode ? ' · контакт с автором' : '';
      card.append(el('p', 'muted', `${deliveryLabels[a.status] || a.status}${target}${a.reason ? ': ' + a.reason : ''}`));
    }
    if (f.hasAction && !f.actions?.length) {
      card.append(el('p', 'muted', ['pending','running'].includes(f.actionJobStatus) ? 'Предварительная находка: проверка ещё не завершена.' : f.actionJobStatus === 'failed' ? 'Проверка прервана ошибкой. Отправка не подтверждена.' : 'Предварительная находка: уведомление не зарегистрировано.'));
    }

        for (const m of f.messages || []) {
            const q = el('blockquote');
            const meta = el('div', 'meta');
            if (m.date) meta.append(el('span', null, fmtDate(m.date)));
            if (m.senderName) meta.append(el('strong', null, m.senderName));
            if (m.topicTitle) meta.append(el('span', 'chip', m.topicTitle));
            if (m.link) {
                const a = el('a', null, 'открыть в Telegram');
                a.href = m.link;
                a.target = '_blank';
                a.rel = 'noreferrer';
                meta.append(a);
            }
            if (f.groupId && m.id) replyButtons(meta, f.groupId, m);
            q.append(meta);
            appendMedia(q, f.groupId, m);
            if (m.text) q.append(el('p', null, m.text));
            card.append(q);
        }
        $('findingList').append(card);
    }
}

// Скрытие с возможностью вернуть: запрос уходит через 5 секунд, если не нажали «Вернуть».
function hideFinding(f) {
    hiding.set(f.id, setTimeout(() => action(async () => {
        await api(`findings/${f.id}/delete`, {});
        hiding.delete(f.id);
        await loadFindings();
    }), 5000));
    renderFindings();
    toast('Находка скрыта', {
        undo: () => {
            clearTimeout(hiding.get(f.id));
            hiding.delete(f.id);
            renderFindings();
        }
    });
}

async function loadFindings() {
    findings = (await api('findings')).findings;
    markSeen();
    renderFindings();
}

for (const id of ['findingFilter', 'findingImportance', 'findingNewOnly']) $(id).onchange = renderFindings;
$('findingSearch').oninput = renderFindings;
$('markSeen').onclick = () => {
    highlightSince = seenAt = Math.max(seenAt, ...findings.map(f => f.createdAt || 0));
    store.set('findingsSeenAt', String(seenAt));
    renderFindings();
};

// ---- Отправка ----
const recipientsList = () => [...new Set($('sendRecipients').value.split('\n').map(s => s.trim()).filter(Boolean))];
const recipientName = r => r === 'me' ? 'Избранное' : selectedGroups.find(g => g.id === r)?.title || r;
let pendingSend = null, sendDraftKey = crypto.randomUUID();

function resetSendConfirm() {
    pendingSend = null;
    $('sendSubmit').textContent = 'Отправить';
    $('sendSubmit').classList.remove('armed');
    $('sendCancel').hidden = true;
    flash('sendInfo', '');
}

async function updateSendTopic(value = 0) {
    const list = recipientsList();
    const topics = list.length === 1 ? await topicsOf(list[0]).catch(() => null) : null;
    $('sendTopicWrap').hidden = !topics;
    fillSelect($('sendTopic'), topics ? topicOptions(topics, 'Без топика') : [[0, 'Без топика']], value);
}

function prefillSend({recipient, topicId = 0, replyTo = 0}) {
    resetSendConfirm();
    $('sendRecipients').value = recipient;
    $('sendReply').value = replyTo;
    void updateSendTopic(topicId);
    location.hash = '#outgoing';
    $('sendText').focus();
}

$('sendPick').onchange = () => {
    const v = $('sendPick').value;
    if (v && !recipientsList().includes(v)) $('sendRecipients').value = [...recipientsList(), v].join('\n');
    $('sendPick').value = '';
    resetSendConfirm();
    void updateSendTopic();
};
$('sendRecipients').onchange = () => updateSendTopic();
$('sendForm').oninput = resetSendConfirm;
$('sendCancel').onclick = resetSendConfirm;
$('sendTz').textContent = 'Часовой пояс: ' + Intl.DateTimeFormat().resolvedOptions().timeZone;
$('sendForm').onsubmit = e => {
    e.preventDefault();
    action(async () => {
        const recipients = recipientsList();
        // Первое нажатие — сводка, что и кому уйдёт; второе — отправка.
        if (!pendingSend) {
            const when = $('sendAt').value ? 'в ' + new Date($('sendAt').value).toLocaleString('ru-RU') : 'сразу';
            pendingSend = recipients;
            $('sendSubmit').textContent = `Подтвердить отправку (${recipients.length})`;
            $('sendSubmit').classList.add('armed');
            $('sendCancel').hidden = false;
            flash('sendInfo', `От вашего аккаунта ${when} → ${recipients.map(recipientName).join(', ')}`);
            return;
        }
        const body = {
            text: $('sendText').value,
            topicId: Number($('sendTopicWrap').hidden ? 0 : $('sendTopic').value),
            replyToMessageId: Number($('sendReply').value)
        };
        if ($('sendMarkdown').checked) body.format = 'markdown';
        if ($('sendAt').value) body.sendAt = new Date($('sendAt').value).toISOString();
        const result = await busy($('sendSubmit'), () => api('messages/batch', {
            messages: pendingSend.map((recipient, i) => ({
                ...body,
                recipient,
                idempotencyKey: `ui:${sendDraftKey}:${i}`
            }))
        }));
        sendDraftKey = crypto.randomUUID();
        $('sendText').value = '';
        $('sendReply').value = 0;
        resetSendConfirm();
        toast(`В очереди: ${result.messages.length}. Итог — в журнале ниже.`);
        await loadOutbox();
    }, 'sendInfo');
};
const OUTBOX_STATUS = {
    awaiting_approval: 'на подтверждении',
    pending: 'ожидает',
    sending: 'отправляется',
    sent: 'отправлено',
    failed: 'ошибка',
    unknown: 'неизвестно — проверьте Telegram',
    cancelled: 'отменено'
};
const DELETION_LABELS = {delete: 'Удаление сообщений', trash: 'Перенос в корзину',
    copy: 'Копирование с переносом оригинала в корзину', move: 'Перенос в тему с удалением оригиналов'};
let outbox = [];
const outboxSender = m => m.ruleId ? 'правило «' + (rules.find(r => r.id === m.ruleId)?.name || m.ruleId) + '»'
    : m.originAgentId ? 'агент ' + (securityController?.agents().find(a => a.id === m.originAgentId)?.name || m.originAgentId)
        : m.source === 'content' ? 'контент-план' : 'вы';

function renderOutbox() {
    const awaitingCount = outbox.filter(m => m.status === 'awaiting_approval').length;
    if ($('outboxBadge')) {
        $('outboxBadge').hidden = !awaitingCount;
        $('outboxBadge').textContent = awaitingCount ? String(awaitingCount) : '';
    }
    if ($('approvalBanner')) {
        $('approvalBanner').hidden = !awaitingCount;
        if ($('approvalBannerTitle')) $('approvalBannerTitle').textContent = `Ожидают подтверждения: ${awaitingCount}`;
    }
    const filter = $('outboxFilter').value;
    const list = outbox.filter(m => !filter || m.status === filter).slice(0, 100);
    if (!changed('outbox', list)) return;
    $('outboxList').replaceChildren();
    if (!list.length) {
        $('outboxList').append(el('p', 'empty', outbox.length ? 'Нет сообщений с таким статусом.' : 'Отправленных сообщений пока нет.'));
        return;
    }
    for (const m of list) {
        const row = el('div', 'card'), head = el('div', 'card-head');
        const completed = m.deletion && m.status === 'sent' ? 'выполнено' : OUTBOX_STATUS[m.status];
        head.append(el('span', 'status ' + m.status, completed || m.status), el('strong', null, m.recipientName || recipientName(m.recipient)), el('span', 'muted', fmtMs(m.sendAt)));
        const where = [m.topicId && topicLabel(m.resolvedPeerId || m.recipient, m.topicId), m.replyToMessageId && 'ответ на #' + m.replyToMessageId, m.messageId && 'сообщение #' + m.messageId].filter(Boolean);
        row.append(head, el('p', 'muted', [(m.deletion ? 'Инициатор: ' : 'Отправитель: ') + outboxSender(m), ...where].join(' · ')));
        if (m.deletion) {
            const {kind, target} = m.deletion;
            const details = [DELETION_LABELS[kind], 'ID сообщений: ' + target.messageIds.join(', ')];
            if (target.trashId) details.push('Корзина: ' + target.trashId);
            if (target.source) details.push('Добавить в корзину сообщение об источнике');
            if (target.topic) details.push('Тема назначения: #' + target.topic);
            if (kind === 'delete') details.push(target.revoke ? 'Удалить для всех' : 'Удалить только для этого аккаунта');
            row.append(el('p', 'prompt', details.join('\n')));
            if (target.text !== undefined) row.append(el('p', 'muted', 'Текст копии'), el('p', 'prompt', target.text));
            if (m.outcome?.notMoved?.length) row.append(el('p', 'bad', 'Не перенесены: ' + m.outcome.notMoved.join(', ')));
            if (m.outcome?.original?.error) row.append(el('p', 'bad', m.outcome.original.error));
            if (kind === 'move' && m.outcome?.deleted === false) row.append(el('p', 'bad', 'Оригиналы остались на месте.'));
        } else {
            if (m.contentPostId && m.approvalExpiresAt) row.append(el('p', 'muted', 'Публикация · версия ' + m.contentVersion));
            row.append(el('p', 'prompt', m.text));
        }
        if (m.approvalImageId) {
            const image = el('img', 'approval-image');
            image.src = '/api/content/media/' + encodeURIComponent(m.approvalImageId);
            image.alt = 'Изображение публикации';
            image.loading = 'lazy';
            row.append(image);
        }
        if (m.approvalExpiresAt) {
            row.append(el('p', 'muted', `Аккаунт Telegram: ${m.accountName || ''} (${m.accountId}) · Адресат: ${m.resolvedPeerId}`));
            if (m.status === 'awaiting_approval') row.append(el('p', 'muted', 'Подтвердить до ' + fmtMs(m.approvalExpiresAt)));
            if (m.approvalDecision === 'expired') row.append(el('p', 'muted', 'Срок подтверждения истёк.'));
            if (m.approvalDecision === 'rejected') row.append(el('p', 'muted', m.deletion || m.contentPostId ? 'Владелец отклонил запрос.' : 'Владелец отклонил отправку.'));
        }
        if (m.error) row.append(el('p', 'bad', m.error));
        const actions = el('div', 'actions');
        if (m.link) {
            const a = el('a', null, 'Открыть в Telegram');
            a.href = m.link;
            a.target = '_blank';
            a.rel = 'noopener';
            actions.append(a);
        }
        if (m.sourceLink) {
            const a = el('a', null, 'Исходная заявка');
            a.href = m.sourceLink;
            a.target = '_blank';
            a.rel = 'noopener';
            actions.append(a);
        }
        if (m.status === 'pending') {
            const b = el('button', 'secondary small', 'Отменить');
            b.onclick = () => action(async () => {
                await api(`outbox/${m.id}/cancel`, {});
                await loadOutbox();
            });
            actions.append(b);
        }
        if (m.status === 'awaiting_approval') {
            const approve = el('button', 'small', m.deletion ? 'Подтвердить удаление' : m.contentPostId ? 'Подтвердить публикацию' : 'Подтвердить отправку');
            const reject = el('button', 'secondary small', 'Отклонить');
            const decide = approved => action(async () => {
                approve.disabled = reject.disabled = true;
                try {
                    await api(`outbox/${m.id}/approval`, {approved});
                } finally {
                    approve.disabled = reject.disabled = false;
                    await loadOutbox();
                }
            });
            approve.onclick = () => decide(true);
            reject.onclick = () => decide(false);
            actions.append(approve, reject);
        }
        if (actions.childNodes.length) row.append(actions);
        $('outboxList').append(row);
    }
}

async function loadOutbox() {
    outbox = (await api('outbox')).messages;
    renderOutbox();
}

$('outboxFilter').onchange = renderOutbox;
if ($('approvalBannerFilter')) {
    $('approvalBannerFilter').onclick = () => {
        $('outboxFilter').value = 'awaiting_approval';
        renderOutbox();
    };
}

// ---- Сервис: поиск chatId ----
const PEER_TYPE = {user: 'пользователь', bot: 'бот', group: 'группа', supergroup: 'супергруппа', forum: 'форум', channel: 'канал'};

$('resolveForm').onsubmit = e => {
    e.preventDefault();
    action(async () => {
        const inputs = $('resolveInput').value.split('\n').map(s => s.trim()).filter(Boolean);
        const {results} = await busy($('resolveSubmit'), () => api('resolve', {inputs}));
        $('resolveList').replaceChildren(...results.map(r => {
            const row = el('div', 'card'), head = el('div', 'card-head');
            head.append(el('span', 'muted', r.input));
            row.append(head);
            if (r.error) {
                row.append(el('p', 'bad', r.error));
                return row;
            }
            const copy = el('button', 'secondary small', 'Скопировать');
            copy.type = 'button';
            copy.onclick = () => action(async () => {
                await navigator.clipboard.writeText(r.chatId);
                toast('chatId скопирован');
            });
            const id = el('code', 'peer-id', r.chatId);
            head.append(id, copy);
            if (r.link) {
                const open = el('a', 'button secondary small', 'Открыть в Telegram');
                open.href = r.link;
                open.target = '_blank';
                open.rel = 'noopener';
                head.append(open);
            }
            row.append(el('p', null, [PEER_TYPE[r.type] || r.type, r.title, r.username && '@' + r.username].filter(Boolean).join(' · ')));
            const flags = [r.inDialogs ? 'есть в диалогах' : 'нет в диалогах аккаунта', r.monitored && 'отслеживается'].filter(Boolean);
            row.append(el('p', 'muted', flags.join(' · ')));
            return row;
        }));
        flash('resolveInfo', `Найдено ${results.filter(r => !r.error).length} из ${results.length}.`);
    }, 'resolveInfo');
};

async function init() {
    initUiEnhancements();
    registerCommandSources(() => {
        const items = [];
        for (const g of selectedGroups.slice(0, 30)) {
            items.push({
                label: 'Чат: ' + (g.title || g.id),
                hint: 'Открыть сообщения',
                run: () => {
                    location.hash = '#chats';
                    setTimeout(() => {
                        $('readGroup').value = g.id;
                        $('readGroup').dispatchEvent(new Event('change'));
                    }, 30);
                }
            });
        }
        for (const r of rules) {
            items.push({
                label: 'Правило: ' + r.name,
                hint: r.enabled ? 'Редактировать' : 'Выключено',
                run: () => {
                    location.hash = '#rules';
                    selectSubtab('rules', 'list');
                    setTimeout(() => openEditor(r), 30);
                }
            });
        }
        for (const a of (securityController?.agents() || [])) {
            items.push({
                label: 'Агент: ' + a.name,
                hint: 'Ключи доступа',
                run: () => {
                    location.hash = '#agents';
                    selectSubtab('agents', 'keys');
                }
            });
        }
        return items;
    });
    try {
        token = await ownerSession();
    } catch (e) {
        signedOut(e.message);
        return;
    }
    $('ownerLogout').hidden = false;
    $('ownerLogout').onclick = () => action(async () => {
        await api('auth/logout', {});
        token = '';
        signedOut();
    });
    await poll();
    const security = securityController = initSecurity({
        api,
        action,
        groups: () => selectedGroups,
        confirmClick,
        onRevokeAll: async () => {
            await api('auth/revoke-all', {});
            token = '';
            signedOut();
        }
    });
    await action(security.refresh);
    const loadContent = initContent({
        api,
        action,
        busy,
        toast,
        confirmClick,
        groups: () => selectedGroups,
        agents: security.agents
    });
    const loadVk = initVk({api, action, busy, toast});
    const loadInstagram = initInstagram({api, action, busy});
    const loadYoutube = initYoutube({api, action, busy});
    showTab();
    await action(loadLlm, 'llmSaved');
    await action(loadRules);
    await action(loadOutbox);
    await action(loadFindings);
    await action(loadContent);
    await action(loadVk);
    await action(loadInstagram);
    await action(loadYoutube);
    setInterval(() => {
        // Фоновый опрос молчит при ошибках: недоступность сервера видна в шапке.
        if (document.hidden || !token) return;
        for (const load of [loadRules, loadFindings, loadOutbox, loadContent, loadVk, loadInstagram, loadYoutube]) load().catch(() => {
        });
    }, 5000);
}

init();
