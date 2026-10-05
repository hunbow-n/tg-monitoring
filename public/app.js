import { sourceSections } from './source-sections.mjs';

const $ = id => document.getElementById(id);
let token = '', groups = [], folders = [], selected = new Set(), saved = new Set(), phase = '', lastPhase = '';
let selectedGroups = [], rules = [], editingRule = null, readState = null;
const collapsedFolders = new Set();

async function api(url, body) {
  const r = await fetch('/api/' + url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Monitor-Token': token }, body: JSON.stringify(body),
  });
  const data = r.headers.get('content-type')?.includes('json') ? await r.json() : {};
  if (!r.ok) throw new Error(data.error || 'Ошибка запроса');
  return data;
}
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const fmtDate = sec => new Date(sec * 1000).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtMs = ms => ms ? new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const groupTitle = id => selectedGroups.find(g => g.id === id)?.title || groups.find(g => g.id === id)?.title || 'Группа ' + id;
const WORKER_NAMES = { default: 'по умолчанию', ollama: 'локальная модель', api: 'API-ключ', agent: 'внешний агент' };
function flash(id, text, isError) { $(id).textContent = text; $(id).classList.toggle('bad', !!isError); }
async function action(fn, infoId) {
  try { await fn(); } catch (e) { if (infoId) flash(infoId, e.message, true); else $('error').textContent = e.message; }
}
function fillSelect(select, options, value) {
  select.replaceChildren(...options.map(([v, t]) => { const o = el('option', null, t); o.value = v; return o; }));
  if (value !== undefined && options.some(([v]) => String(v) === String(value))) select.value = value;
}

// ---- Подключение ----
async function poll() {
  try {
    const s = await api('status');
    token = s.token; lastPhase = phase; phase = s.phase;
    // Вход завершился без перезагрузки страницы — перезагружаем сами, чтобы всё подтянулось с нуля.
    if (phase === 'connected' && ['qr', 'password'].includes(lastPhase)) { location.reload(); return; }
    $('configInfo').textContent = s.credentialsFromEnv ? 'Реквизиты взяты из файла .env на этом компьютере. Меняются только там.'
      : s.configured ? 'Реквизиты сохранены локально. Хэш не возвращается в браузер.' : 'Сначала укажите свои API-реквизиты.';
    $('configForm').hidden = !!s.credentialsFromEnv;
    if (!s.configured) $('settings').open = true;
    $('state').textContent = ({ idle: 'Аккаунт ещё не подключён', connecting: 'Подключаемся к Telegram…', qr: 'Отсканируйте QR-код на телефоне', password: 'Telegram запросил пароль 2FA', connected: 'Подключён: ' + s.user })[phase];
    $('state').classList.toggle('ok', phase === 'connected');
    $('connect').hidden = phase === 'connected';
    $('connect').disabled = !s.configured || ['connecting', 'qr', 'password'].includes(phase) || s.cooldownUntil > Date.now();
    $('connect').textContent = s.configured ? 'Подключить Telegram' : 'Не настроены API-реквизиты';
    $('cancel').hidden = !['qr', 'password'].includes(phase);
    $('reconnect').hidden = phase !== 'connected';
    $('reconnect').disabled = phase === 'connecting';
    $('groupsLoad').disabled = phase !== 'connected';
    $('passwordForm').hidden = phase !== 'password';
    $('qrbox').hidden = phase !== 'qr' || !s.qr;
    if (s.qr && $('qr').src !== s.qr) $('qr').src = s.qr;
    if (!s.qr) $('qr').removeAttribute('src');
    $('error').textContent = s.error || '';
    saved = new Set(s.selection);
    const before = JSON.stringify(selectedGroups);
    selectedGroups = s.selectedGroups;
    if (before !== JSON.stringify(selectedGroups)) renderSources();
  } catch (e) {
    $('state').textContent = 'Локальный сервер недоступен.';
  } finally {
    setTimeout(poll, ['qr', 'password', 'connecting'].includes(phase) ? 1000 : 3000);
  }
}
$('configForm').onsubmit = e => { e.preventDefault(); action(async () => { await api('config', { apiId: $('apiId').value, apiHash: $('apiHash').value }); $('apiHash').value = ''; $('settings').open = false; $('error').textContent = ''; }); };
$('connect').onclick = () => action(async () => { $('connect').disabled = true; $('error').textContent = ''; await api('connect', {}); });
$('cancel').onclick = () => action(() => api('cancel', {}));
$('reconnect').onclick = () => action(async () => { $('reconnect').disabled = true; $('error').textContent = ''; await api('reconnect', {}); });
$('passwordForm').onsubmit = e => { e.preventDefault(); const password = $('password').value; $('password').value = ''; action(async () => { await api('password', { password }); location.reload(); }); };

// ---- Источники ----
function renderGroups() {
  const query = $('search').value.toLocaleLowerCase();
  $('groups').replaceChildren();
  if (!groups.length) {
    if (!selectedGroups.length) $('groups').append(el('p', 'empty', 'Список появится после подключения.'));
    for (const g of selectedGroups) $('groups').append(el('div', 'group', (g.title || g.id) + (g.kind === 'channel' ? ' · канал' : '') + (g.forum ? ' · с топиками' : '')));
    return;
  }
  const sections = sourceSections(groups,folders,selected,50,query);
  const appendGroup = (g,pinned) => {
    const row = el('div', 'group'), label = el('label'), check = el('input');
    check.type = 'checkbox'; check.checked = selected.has(g.id); check.dataset.sourceId = g.id;
    check.onchange = () => { check.checked ? selected.add(g.id) : selected.delete(g.id); $('saved').textContent = 'Есть несохранённые изменения.'; renderGroups(); };
    label.append(check, document.createTextNode(g.title));
    if (g.kind === 'channel') label.append(el('span', 'chip', 'канал'));
    if (g.kind === 'user') label.append(el('span', 'chip', 'личный'));
    if (g.kind === 'bot') label.append(el('span', 'chip', 'бот'));
    if (pinned) label.append(el('span', 'chip', 'закреплён'));
    if (g.forum) label.append(el('span', 'chip', 'топики'));
    row.append(label);
    return row;
  };
  for (const section of sections) {
    const details = el('details','source-folder'), summary = el('summary',null,`${section.title} · ${section.total}`), body = el('div','folder-body');
    details.open = !!query || !collapsedFolders.has(section.key);
    details.ontoggle = () => { if (query) return; details.open ? collapsedFolders.delete(section.key) : collapsedFolders.add(section.key); };
    for (const g of section.sources) body.append(appendGroup(g,section.pinned?.includes(g.id)));
    details.append(summary,body); $('groups').append(details);
  }
  if (!sections.length) $('groups').append(el('p', 'empty', 'Ничего не найдено.'));
}
function renderSources() {
  const options = selectedGroups.map(g => [g.id, (g.title || 'Источник ' + g.id) + (g.kind === 'channel' ? ' · канал' : '') + (g.forum ? ' · топики' : '')]);
  const empty = [['', 'Сначала выберите группы или каналы']];
  fillSelect($('readGroup'), options.length ? options : empty, $('readGroup').value);
  fillSelect($('ruleGroup'), options.length ? options : empty, editingRule?.groupId || $('ruleGroup').value);
  if (!groups.length) renderGroups();
  void loadTopics($('readGroup'), $('readTopic'));
  void loadTopics($('ruleGroup'), $('ruleTopic'), editingRule?.topicId);
}
$('groupsLoad').onclick = () => action(async () => {
  $('groupsLoad').disabled = true;
  try {
    const data = await api('groups');
    groups = data.groups; folders = data.folders || []; selected = new Set(saved);
    $('search').hidden = false; $('save').hidden = false;
    $('saved').textContent = data.limited ? 'Загружены первые 500 чатов.' : `Найдено чатов: ${groups.length}`;
    renderGroups();
  } finally { $('groupsLoad').disabled = false; }
});
$('search').oninput = renderGroups;
$('save').onclick = () => action(async () => {
  await api('selection', { ids: [...selected] });
  saved = new Set(selected);
  $('saved').textContent = `Сохранено источников: ${saved.size}`;
});

// ---- Топики ----
const topicCache = new Map();
async function loadTopics(groupSelect, topicSelect, value) {
  const g = selectedGroups.find(x => x.id === groupSelect.value);
  if (!g || !g.forum || phase !== 'connected') { fillSelect(topicSelect, [[0, g?.forum ? 'Все топики' : 'Без топиков']]); topicSelect.disabled = true; return; }
  try {
    if (!topicCache.has(g.id)) topicCache.set(g.id, (await api('topics/' + encodeURIComponent(g.id))).topics);
    const topics = topicCache.get(g.id);
    fillSelect(topicSelect, [[0, 'Все топики'], [1, 'Общая'], ...topics.filter(t => t.id !== 1).map(t => [t.id, t.title + (t.closed ? ' (закрыт)' : '')])], value ?? topicSelect.value);
    topicSelect.disabled = false;
  } catch (e) { fillSelect(topicSelect, [[0, 'Все топики']]); topicSelect.disabled = true; }
}
$('readGroup').onchange = () => loadTopics($('readGroup'), $('readTopic'), 0);
$('ruleGroup').onchange = () => loadTopics($('ruleGroup'), $('ruleTopic'), 0);

// ---- Чтение сообщений ----
function renderMessage(m) {
  const article = el('article', 'message');
  const meta = el('div', 'meta');
  meta.append(el('span', null, fmtDate(m.date)), el('strong', null, m.senderName || m.senderId || 'Неизвестный'));
  if (m.topicTitle) meta.append(el('span', 'chip', m.topicTitle));
  if (m.link) { const a = el('a', null, 'открыть'); a.href = m.link; a.target = '_blank'; a.rel = 'noreferrer'; meta.append(a); }
  article.append(meta, el('p', null, m.text || (m.hasMedia ? '[вложение без подписи]' : '')));
  return article;
}
async function readPage(reset) {
  if (reset) readState = { groupId: $('readGroup').value, topicId: Number($('readTopic').value || 0), before: 0 };
  if (!readState?.groupId) throw new Error('Сначала выберите и сохраните группы.');
  const q = new URLSearchParams({ limit: 30, before: readState.before, topicId: readState.topicId });
  const data = await api(`messages/${encodeURIComponent(readState.groupId)}?${q}`);
  if (reset) $('messages').replaceChildren();
  for (const m of data.messages) $('messages').append(renderMessage(m));
  if (reset && !data.messages.length) $('messages').append(el('p', 'empty', 'Доступных сообщений нет.'));
  readState.before = data.nextBefore || 0;
  $('readMore').hidden = !data.hasMore;
}
$('readBtn').onclick = () => action(async () => { $('readBtn').disabled = true; try { await readPage(true); } finally { $('readBtn').disabled = false; } });
$('readMore').onclick = () => action(() => readPage(false));

// ---- ИИ-исполнитель ----
async function loadLlm() {
  const s = await api('llm');
  for (const r of document.querySelectorAll('input[name=defaultWorker]')) r.checked = r.value === s.defaultWorker;
  $('ollamaUrl').value = s.ollama.baseUrl; $('ollamaCtx').value = s.ollama.numCtx;
  $('apiUrl').value = s.api.baseUrl; $('apiModel').value = s.api.model;
  $('apiKeyInfo').textContent = s.api.hasKey ? 'Ключ сохранён. Оставьте поле пустым, чтобы не менять.' : 'Ключ не задан.';
  let models = [];
  try { models = (await api('llm/models?worker=ollama')).models; } catch (e) { flash('llmSaved', e.message, true); }
  if (!models.includes(s.ollama.model)) models.unshift(s.ollama.model);
  fillSelect($('ollamaModel'), models.map(m => [m, m]), s.ollama.model);
}
$('llmForm').onsubmit = e => {
  e.preventDefault();
  action(async () => {
    await api('llm', {
      defaultWorker: document.querySelector('input[name=defaultWorker]:checked')?.value,
      ollama: { baseUrl: $('ollamaUrl').value, model: $('ollamaModel').value, numCtx: Number($('ollamaCtx').value) },
      api: { baseUrl: $('apiUrl').value, model: $('apiModel').value, apiKey: $('apiKey').value },
    });
    $('apiKey').value = '';
    flash('llmSaved', 'Сохранено');
    await loadLlm();
  }, 'llmSaved');
};

// ---- Правила и запуски ----
function ruleBody() {
  return {
    name: $('ruleName').value, groupId: $('ruleGroup').value, topicId: Number($('ruleTopic').value || 0),
    prompt: $('rulePrompt').value, intervalMinutes: Number($('ruleInterval').value), lookbackHours: Number($('ruleLookback').value),
    worker: $('ruleWorker').value, enabled: $('ruleEnabled').checked,
    action: {mode:$('ruleAction').value,text:$('ruleActionText').value,recipient:$('ruleRecipient').value,
      minImportance:$('ruleImportance').value,maxPerRun:Number($('ruleMaxContacts').value),cooldownHours:Number($('ruleContactCooldown').value),
      personalize:$('rulePersonalize').checked,contactText:$('ruleContactText').value,contactCriteria:$('ruleContactCriteria').value},
  };
}
function resetRuleForm() {
  editingRule = null;
  $('ruleForm').reset();
  $('ruleSubmit').textContent = 'Добавить правило';
  $('ruleReset').hidden = true;
}
function editRule(rule) {
  editingRule = rule;
  const a=rule.action||{};
  $('ruleAction').value=a.mode||'none';$('ruleActionText').value=a.text||'';$('ruleRecipient').value=a.recipient||'me';
  $('ruleImportance').value=a.minImportance||'high';$('ruleMaxContacts').value=a.maxPerRun||3;$('ruleContactCooldown').value=a.cooldownHours||720;
  $('rulePersonalize').checked=!!a.personalize;$('ruleContactText').value=a.contactText||'';$('ruleContactCriteria').value=a.contactCriteria||'';
  $('ruleName').value = rule.name; $('rulePrompt').value = rule.prompt;
  $('ruleInterval').value = rule.intervalMinutes; $('ruleLookback').value = rule.lookbackHours || 24;
  $('ruleWorker').value = rule.worker || 'default'; $('ruleEnabled').checked = rule.enabled;
  $('ruleGroup').value = rule.groupId;
  void loadTopics($('ruleGroup'), $('ruleTopic'), rule.topicId);
  $('ruleSubmit').textContent = 'Сохранить правило';
  $('ruleReset').hidden = false;
  $('ruleForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('ruleForm').onsubmit = e => {
  e.preventDefault();
  action(async () => {
    if (editingRule) await api('rules/' + editingRule.id, ruleBody()); else await api('rules', ruleBody());
    flash('ruleInfo', editingRule ? 'Правило сохранено' : 'Правило добавлено');
    resetRuleForm();
    await loadRules();
  }, 'ruleInfo');
};
$('ruleReset').onclick = resetRuleForm;
$('ruleOnce').onclick = () => action(async () => {
  const b = ruleBody();
  const hours = Number($('ruleLookback').value);
  await api('analyze', { name: (b.name || 'Разовый разбор') + ' (разово)', groupId: b.groupId, topicId: b.topicId, prompt: b.prompt, worker: b.worker, hours });
  flash('ruleInfo', `Разбор за ${hours} ч поставлен в очередь — смотрите «Последние запуски».`);
  await loadRules();
}, 'ruleInfo');

function topicLabel(groupId, topicId) {
  if (!topicId) return 'все топики';
  if (topicId === 1) return 'Общая';
  return topicCache.get(groupId)?.find(t => t.id === topicId)?.title || 'топик ' + topicId;
}
function renderRules() {
  $('ruleList').replaceChildren();
  if (!rules.length) { $('ruleList').append(el('p', 'empty', 'Правил пока нет.')); return; }
  for (const r of rules) {
    const card = el('div', 'card' + (r.enabled ? '' : ' off'));
    const head = el('div', 'card-head');
    head.append(el('strong', null, r.name), el('span', 'chip', r.enabled ? `каждые ${r.intervalMinutes} мин` : 'выключено'), el('span', 'chip', WORKER_NAMES[r.worker || 'default']));
    const meta = el('p', 'muted', `${groupTitle(r.groupId)} · ${topicLabel(r.groupId, r.topicId)} · последний запуск: ${fmtMs(r.lastRunAt)}${r.enabled ? ' · следующий: ' + fmtMs(r.nextRun) : ''}`);
    card.append(head, meta, el('p', 'prompt', r.prompt));
    if(r.action?.mode && r.action.mode!=='none') card.append(el('p','muted',`Действие: ${{notify:'уведомление',dm:'личное сообщение',reply:'ответ в чате'}[r.action.mode]}${r.action.contactText?' + первый контакт по строгим критериям':''}`));
    if (r.lastError) card.append(el('p', 'bad', 'Ошибка: ' + r.lastError));
    const actions = el('div', 'actions');
    const btn = (text, fn, cls = 'secondary') => { const b = el('button', cls, text); b.onclick = () => action(fn, 'ruleInfo'); actions.append(b); };
    btn('Запустить сейчас', async () => { const d = await api(`rules/${r.id}/run`, {}); flash('ruleInfo', d.added ? 'Запуск поставлен в очередь' : 'Правило уже в очереди'); await loadRules(); });
    btn(r.enabled ? 'Выключить' : 'Включить', async () => { await api(`rules/${r.id}/toggle`, {}); await loadRules(); });
    btn('Изменить', async () => editRule(r));
    btn('Удалить', async () => { await api(`rules/${r.id}/delete`, {}); await loadRules(); }, 'secondary danger');
    card.append(actions);
    $('ruleList').append(card);
  }
}
const JOB_STATUS = { pending: 'в очереди', running: 'выполняется', done: 'готово', failed: 'ошибка', cancelled: 'отменено' };
function renderJobs(jobs) {
  $('jobList').replaceChildren();
  if (!jobs.length) { $('jobList').append(el('p', 'empty', 'Запусков ещё не было.')); return; }
  for (const j of jobs.slice(0, 20)) {
    const row = el('div', 'job ' + j.status);
    row.append(el('span', 'status', JOB_STATUS[j.status] || j.status), el('strong', null, j.name), el('span', 'muted', fmtMs(j.createdAt)));
    let details = WORKER_NAMES[j.effectiveWorker] + (j.model_used ? ' · ' + j.model_used : '');
    if (j.status === 'running') details += ' · ' + (j.progress || '');
    if (j.status === 'pending' && j.effectiveWorker === 'agent') details += ' · ждёт внешнего агента';
    if (j.status === 'done') details += ` · сообщений: ${j.messagesCount ?? '—'} · находок: ${j.findingsCount ?? 0}` + (j.completedAt && j.startedAt ? ` · ${Math.round((j.completedAt - j.startedAt) / 1000)} с` : '') + (j.truncated ? ' · обрезано по лимиту' : '');
    if (j.status === 'failed') details += ' · ' + j.error;
    row.append(el('span', 'muted wrap', details));
    if (j.status === 'pending') { const b = el('button', 'secondary small', 'Отменить'); b.onclick = () => action(async () => { await api(`jobs/${j.id}/cancel`, {}); await loadRules(); }, 'ruleInfo'); row.append(b); }
    $('jobList').append(row);
  }
}
async function loadRules() {
  const data = await api('rules');
  rules = data.rules;
  renderRules(); renderJobs(data.jobs);
  const filter = $('findingFilter').value;
  fillSelect($('findingFilter'), [['', 'Все'], ...rules.map(r => [r.id, r.name])], filter);
}

// ---- Находки ----
const IMPORTANCE = { high: 'важно', medium: 'полезно', low: 'слабое совпадение' };
let findingsKey = '';
async function loadFindings() {
  const { findings } = await api('findings');
  const filter = $('findingFilter').value;
  const list = filter ? findings.filter(f => f.ruleId === filter) : findings;
  const key = filter + ':' + list.map(f => f.id).join(',');
  if (key === findingsKey) return;
  findingsKey = key;
  $('findingList').replaceChildren();
  if (!list.length) { $('findingList').append(el('p', 'empty', 'Находки появятся после первого запуска правила.')); return; }
  for (const f of list) {
    const card = el('article', 'finding ' + f.importance);
    const head = el('div', 'card-head');
    head.append(el('span', 'chip imp', IMPORTANCE[f.importance] || f.importance), el('strong', null, f.title));
    const del = el('button', 'icon', ''); del.title = 'Скрыть'; del.setAttribute('aria-label', 'Скрыть находку');
    del.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    del.onclick = () => action(async () => { await api(`findings/${f.id}/delete`, {}); await loadFindings(); });
    head.append(del);
    card.append(head, el('p', 'muted', `${f.groupTitle || ''} · ${f.ruleName || ''} · ${fmtMs(f.createdAt)}`));
    if (f.summary) card.append(el('p', null, f.summary));
    for (const m of f.messages || []) {
      const q = el('blockquote');
      const meta = el('div', 'meta');
      if (m.date) meta.append(el('span', null, fmtDate(m.date)));
      if (m.senderName) meta.append(el('strong', null, m.senderName));
      if (m.topicTitle) meta.append(el('span', 'chip', m.topicTitle));
      if (m.link) { const a = el('a', null, 'открыть в Telegram'); a.href = m.link; a.target = '_blank'; a.rel = 'noreferrer'; meta.append(a); }
      q.append(meta);
      if (m.text) q.append(el('p', null, m.text));
      card.append(q);
    }
    $('findingList').append(card);
  }
}
$('findingFilter').onchange = () => action(loadFindings);

// ---- API для агентов ----
function agentText(key) {
  const base = location.origin;
  return `У меня на этом компьютере запущен AIANT Monitor — локальная программа с доступом к моим Telegram-группам и каналам и отправкой от моего аккаунта.
Адрес API: ${base}/v1
Заголовок для каждого запроса: Authorization: Bearer ${key}
Сначала прочитай описание API: curl ${base}/v1/help
Потом получи список групп и каналов: GET /v1/groups

Как работать:
- Чтобы прочитать всё из группы за период, используй GET /v1/groups/{id}/history?hours=24 (для топика добавь &topicId=).
- Ссылайся на сообщения по полю link. Не выдумывай то, чего нет в сообщениях.
- Если я прошу разбор, а ты не хочешь тратить свой контекст, поручи его встроенной модели: POST /v1/analyze.
- Если есть задачи в очереди (GET /v1/jobs), выполняй их по описанию из /v1/help и возвращай результат через /v1/jobs/{id}/result.
- Отправка: POST /v1/messages/send; расписания и действия: /v1/rules; журнал: GET /v1/outbox. Сначала прочитай /v1/help. Отправляй сообщения только по моему заданию.\n- Никому не показывай этот ключ.`;
}
function showAgent(key) {
  $('agentText').value = agentText(key);
  $('agentBox').hidden = false;
  $('keyShow').hidden = true; $('keyRevoke').hidden = false; $('keyNew').textContent = 'Выдать новый ключ';
}
$('keyNew').onclick = () => action(async () => { const { key } = await api('agent-key', {}); showAgent(key); });
$('keyShow').onclick = () => action(async () => { const { key } = await api('agent-key/reveal', {}); if (key) showAgent(key); });
$('keyRevoke').onclick = () => action(async () => { await api('agent-key/revoke', {}); $('agentBox').hidden = true; $('keyRevoke').hidden = true; $('keyShow').hidden = true; $('keyNew').textContent = 'Выдать ключ'; });
$('agentCopy').onclick = () => action(async () => { await navigator.clipboard.writeText($('agentText').value); flash('agentCopied', 'Скопировано'); });

let sendDraftKey = crypto.randomUUID();
$('sendForm').onsubmit = e => {e.preventDefault();action(async()=>{
  const recipients=[...new Set($('sendRecipients').value.split(/\s+/).filter(Boolean))];
  const body={text:$('sendText').value,topicId:Number($('sendTopic').value),replyToMessageId:Number($('sendReply').value)};
  if($('sendAt').value)body.sendAt=new Date($('sendAt').value).toISOString();
  const result=await api('messages/batch',{messages:recipients.map((recipient,i)=>({...body,recipient,idempotencyKey:`ui:${sendDraftKey}:${i}`}))});
  flash('sendInfo',`В очереди: ${result.messages.length}. Итог отправки — в журнале ниже.`);sendDraftKey=crypto.randomUUID();$('sendText').value='';await loadOutbox();
},'sendInfo');};
async function loadOutbox(){
  const {messages}=await api('outbox');$('outboxList').replaceChildren();
  const labels={pending:'ожидает',sending:'отправляется',sent:'отправлено',failed:'ошибка',unknown:'результат неизвестен — проверьте Telegram',cancelled:'отменено'};
  for(const m of messages.slice(0,100)){
    const row=el('div','card');row.append(el('strong',null,`${m.recipientName||m.recipient}: ${labels[m.status]||m.status}`),el('p','muted',fmtMs(m.sendAt)),el('p','prompt',m.text));
    if(m.error)row.append(el('p','bad',m.error));
    if(m.sourceLink){const a=el('a',null,'Исходная заявка');a.href=m.sourceLink;a.target='_blank';a.rel='noopener';row.append(a);}
    if(m.status==='pending'){const b=el('button','secondary','Отменить');b.onclick=()=>action(async()=>{await api(`outbox/${m.id}/cancel`,{});await loadOutbox();},'sendInfo');row.append(b);}
    $('outboxList').append(row);
  }
}
async function init() {
  await poll();
  await action(loadLlm, 'llmSaved');
  await action(loadRules, 'ruleInfo');
  await action(loadOutbox,'sendInfo');
  await action(loadFindings);
  try {
    const data = await api('rules');
    if (data.agentApiEnabled) { $('keyShow').hidden = false; $('keyRevoke').hidden = false; $('keyNew').textContent = 'Выдать новый ключ'; }
  } catch (e) { /* сервер недоступен — poll покажет */ }
  setInterval(() => { void action(loadRules, 'ruleInfo'); void action(loadFindings); void action(loadOutbox,'sendInfo'); }, 5000);
}
init();
