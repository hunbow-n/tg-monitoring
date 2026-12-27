import express from 'express';
import {injectedContact, parseReview, REVIEW_SCHEMA, reviewMessages} from './review.mjs';
import {actionCandidates, conflicts, createOutbox, recipientKey, validateSend, validateText} from './outbox.mjs';
import {getPeerId} from 'telegram/Utils.js';
import {clientOptions} from './telegram/options.mjs';
import {authorizeQueuedComment, prepareComment, readComments, resolveCommentDelivery} from './telegram/comments.mjs';
import {createVoiceReader} from './telegram/voice.mjs';
import {Api, TelegramClient} from 'telegram';
import {StringSession} from 'telegram/sessions/index.js';
import QRCode from 'qrcode';
import {historyParams, imageType, mediaPhoto, mediaThumb, messageRecord, pageParams, topicIdOf} from './telegram/data.mjs';
import {formattingOf, toMarkdown} from './telegram/markdown.mjs';
import {reactionInput, reactionsOf} from './telegram/reactions.mjs';
import {dialogFolders, readableDialogs} from './telegram/folders.mjs';
import {describePeer, peerLink, resolvePeer} from './telegram/resolve.mjs';
import {topicCreate, topicEdit, topicId, topicMove} from './telegram/topics.mjs';
import {generateRandomBigInt} from 'telegram/Helpers.js';
import {adHocJob, enqueueRule, trimJobs, validateRule} from './jobs.mjs';
import {chat, listModels, mergeLlm, publicLlm, validateLlm} from './llm.mjs';
import {
  buildMessages,
  chunkBudget,
  chunkMessages,
  FINDINGS_SCHEMA,
  findingsToText,
  parseFindings
} from './analysis.mjs';
import {agentHelp} from './agent-help.mjs';
import {proposalKind, ruleChanges, ruleStamp} from './rule-proposals.mjs';
import {logError, logEvent} from './log.mjs';
import {editOutgoing, replaceInMessage, sendOutgoing} from './telegram/send.mjs';
import {createContent} from './content.mjs';
import {createContentMedia} from './content-media.mjs';
import {createContentWorker} from './content-worker.mjs';
import {installContentRoutes} from './content-routes.mjs';
import {randomUUID, timingSafeEqual} from 'node:crypto';
import {chmodSync, mkdirSync, readdirSync, statSync, unlinkSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {createOwnerAuth} from './security/owner-auth.mjs';
import {consumePairing} from './security/pairing.mjs';
import {createAgents} from './security/agents.mjs';
import {authorizePost, authorizeResource, deliveryOperation, installAgentRoutes, unknownMethod} from './security/agent-routes.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {activeDataset} from './security/migration.mjs';
import {acquireInstance} from './security/instance-lock.mjs';
import {createAudit} from './security/audit.mjs';
import {applyRetention, retentionPreview, storageUsage} from './security/retention.mjs';
import {connectHost} from './security/host-channel.mjs';
import {createStore} from './storage.mjs';
import {createPolicy} from './security/policy.mjs';
import {createVkClient} from './vk/api.mjs';
import {createVk} from './vk/service.mjs';
import {installVkRoutes} from './vk/routes.mjs';
import {createInstagramClient} from './instagram/api.mjs';
import {createInstagram} from './instagram/service.mjs';
import {installInstagramRoutes} from './instagram/routes.mjs';
import {createYoutubeClient} from './youtube/api.mjs';
import {createYoutube} from './youtube/service.mjs';
import {installYoutubeRoutes} from './youtube/routes.mjs';

// Корень проекта: .env, private/ и public/ лежат уровнем выше src/.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// Уже заданные переменные окружения .env не перекрывает.
try {
    process.loadEnvFile(path.join(root, '.env'));
} catch (e) {
    if (e.code !== 'ENOENT') throw e;
}
const baseDir = process.env.MONITOR_PRIVATE_DIR || path.join(root, 'private');
mkdirSync(baseDir, {recursive: true, mode: 0o700});
const releaseInstance = acquireInstance(baseDir);
process.once('exit', releaseInstance);
const dir = activeDataset(baseDir);
if (dir !== baseDir && process.env.MONITOR_STORAGE_MODE !== 'protected') throw new Error('Активированное защищённое хранилище требует host.');
mkdirSync(dir, {recursive: true, mode: 0o700});
chmodSync(dir, 0o700);
// Фото для отправки берём только отсюда: агент не должен выносить произвольные файлы с диска.
process.env.MONITOR_MEDIA_DIR ||= path.join(dir, 'media');
mkdirSync(process.env.MONITOR_MEDIA_DIR, {recursive: true, mode: 0o700});
// Protected mode will obtain its key only through the validated native host channel.
const protectedMode = process.env.MONITOR_STORAGE_MODE === 'protected';
const host = protectedMode ? connectHost(Number(process.env.MONITOR_HOST_FD)) : null;
let hostPair = host?.pair, hostPairExpires = Date.now() + 300000;
const store = createStore({
    directory: dir,
    mode: process.env.MONITOR_STORAGE_MODE || 'development',
    keyProvider: host?.keyProvider
});
process.once('exit', () => host?.close());
// Reopening Monitor.app sends a fresh code; it replaces the previous one, which stops working.
if (protectedMode) host.watch(process.stdin, {
    onPair: pair => {
        hostPair = pair;
        hostPairExpires = Date.now() + 300000;
    },
    onLost: () => {
        host.close();
        process.exit(1);
    }
});
const read = (name, fallback) => store.read(name, fallback);
const save = (name, value) => store.write(name, value);
const auditState = read('audit.json', []);
const recordAudit = createAudit({state: auditState, persist: () => save('audit.json', auditState)});
const audit = input => {
    const record = recordAudit(input);
    logEvent(record);
    return record;
};
// Кто инициировал: агент по ключу или владелец через интерфейс.
const actorOf = req => req.principal?.id || 'owner';

// Реквизиты приложения: сначала .env, иначе то, что ввели в интерфейсе.
function envCredentials() {
    const apiId = Number(process.env.TELEGRAM_API_ID || 0), apiHash = (process.env.TELEGRAM_API_HASH || '').trim();
    return Number.isSafeInteger(apiId) && apiId > 0 && /^[a-fA-F0-9]{32}$/.test(apiHash) ? {apiId, apiHash} : null;
}

const fromEnv = protectedMode ? null : envCredentials();
const credentials = fromEnv || read('credentials.json', {});
let client, dialogs = new Map(), telegramFolders = [], folderMemberships = new Map(), busy = false, deadline = 0, timer,
    cooldown = 0;
let status = {phase: 'idle', error: '', qr: null, user: null};
let myPhoto = null, groupsLoadedAt = 0;
let selection = read('selection.json', []);
let rules = read('rules.json', []), jobs = read('jobs.json', []), findings = read('findings.json', []);
let llm = mergeLlm(read('llm.json', {}));
const agentState = read('agents.json', {});
agentState.mediaOwners ||= {};
agentState.proposals ||= [];
const persistAgents = () => save('agents.json', agentState);
const agents = createAgents({state: agentState, persist: persistAgents, selection: () => selection,
    selectedRecipients: () => selection.flatMap(id => [
        ...(id === senderAccountId ? ['me'] : []),
        ...(dialogs.get(id)?.entity?.username ? [dialogs.get(id).entity.username] : [])
    ])});
const requestContext = new AsyncLocalStorage();
const policyState = read('policy.json', {});
const persistPolicy = () => save('policy.json', policyState);
const policy = createPolicy({
    state: policyState,
    persist: persistPolicy,
    selection: () => selection,
    agentGroups: id => agents.active(id)?.groupIds || []
});

async function secureChat(settings, worker, messages, options = {}) {
    if (options.agentId) agents.authorize({id: options.agentId}, {
        operation: 'analysis.run',
        groupId: options.provenance?.groupIds?.[0]
    });
    policy.check({provenance: options.provenance, recipient: settings[worker].baseUrl, kind: 'model'});
    return chat(settings, worker, messages, options);
}

const outgoing = read('outbox.json', []);
let senderAccountId = null;
const topicNames = new Map();
const namesOf = id => topicNames.get(id) ?? topicNames.set(id, new Map()).get(id);
// Прерванные падением процесса локальные задачи возвращаем в очередь.
for (const j of jobs) {
    delete j.completing;
    if (j.status === 'running' && !j.claimedBy) {
        j.status = 'pending';
        delete j.progress;
    }
}
const persistJobs = () => {
    jobs = trimJobs(jobs);
    save('rules.json', rules);
    save('jobs.json', jobs);
};
const persistFindings = () => {
    findings = findings.slice(-2000);
    save('findings.json', findings);
};
const ownerState = read('owner-sessions.json', {});
const ownerAuth = createOwnerAuth({state: ownerState, persist: () => save('owner-sessions.json', ownerState)});
let pairingAttempts = [];
const port = Number(process.env.PORT || 7373);
const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
const origins = hosts.map(h => 'http://' + h);
const app = express();
// Иначе /V1/… и /API/… доходят до маршрутов в обход проверок ключа и токена ниже.
app.set('case sensitive routing', true);
// Иначе …/publish/ совпадает с маршрутом, но не с проверками прав по точному пути.
app.set('strict routing', true);
app.use((req, res, next) => {
    res.set({
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'"
    });
    if (!hosts.includes(req.headers.host)) return res.sendStatus(403);
    if (req.headers.origin && !origins.includes(req.headers.origin)) return res.sendStatus(403);
    if (req.headers['sec-fetch-site'] === 'cross-site') return res.sendStatus(403);
    if (req.path.startsWith('/v1/') && req.path !== '/v1/help') {
        req.principal = agents.authenticate(req.headers.authorization === undefined ? undefined : req.headers.authorization.replace(/^Bearer /, ''));
        if (!req.principal) return res.status(401).json({error: 'Bearer token required. Перевыпустите старый ключ.'});
    }
    if (req.path.startsWith('/api/')) {
        const publicAuth = (req.path === '/api/auth/status' && req.method === 'GET') || (['/api/auth/pair', '/api/auth/login', '/api/auth/setup'].includes(req.path) && req.method === 'POST');
        if (!publicAuth && !ownerAuth.authenticate(req.headers.cookie)) return res.status(401).json({
            error: 'Войдите через доверенный запуск Monitor.',
            authenticationRequired: true
        });
        if (!publicAuth && !['GET', 'HEAD'].includes(req.method) && !ownerAuth.validCsrf(req.headers.cookie, req.headers['x-monitor-token'])) return res.sendStatus(403);
    }
    next();
});
app.use((req, res, next) => express.json({limit: /^\/(?:api|v1)\/(?:content\/media|vk\/rss\/posts)$/.test(req.path) ? '30mb' : '1mb'})(req, res, next));
app.get('/api/auth/status', (req, res) => res.json({
    authenticated: !!ownerAuth.authenticate(req.headers.cookie),
    passwordSet: ownerAuth.hasPassword(),
    // Protected mode never trusts the first visitor: a password is set only from a session paired by the host.
    passwordSetup: !protectedMode
}));
// Failed pairing and password attempts share one limit.
const attemptsExceeded = () => (pairingAttempts = pairingAttempts.filter(t => t > Date.now() - 60000)).length >= 5;
const signIn = (res, method) => {
    const session = ownerAuth.exchange(method);
    res.cookie('monitor_owner', session.secret, {httpOnly: true, sameSite: 'strict', path: '/', maxAge: 30 * 86400000});
    res.json({csrf: session.csrf});
};
app.post('/api/auth/pair', (req, res) => {
    if (!origins.includes(req.headers.origin)) return res.sendStatus(403);
    if (attemptsExceeded()) return res.sendStatus(429);
    const supplied = typeof req.body.code === 'string' ? req.body.code : '';
    const paired = protectedMode ? !!hostPair && Date.now() < hostPairExpires && /^[a-f0-9]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(hostPair), Buffer.from(supplied)) : consumePairing(baseDir, supplied);
    if (!paired) {
        pairingAttempts.push(Date.now());
        audit({type: 'owner.denied', actorId: 'pairing', result: 'denied'});
        return res.sendStatus(401);
    }
    audit({type: 'owner.paired', actorId: 'owner', result: 'ok'});
    hostPair = null;
    signIn(res, 'pairing');
});
app.post('/api/auth/login', (req, res) => {
    if (!origins.includes(req.headers.origin)) return res.sendStatus(403);
    if (attemptsExceeded()) return res.status(429).json({error: 'Слишком много попыток. Подождите минуту.'});
    if (!ownerAuth.checkPassword(req.body.password)) {
        pairingAttempts.push(Date.now());
        audit({type: 'owner.denied', actorId: 'login', result: 'denied'});
        return res.status(401).json({error: ownerAuth.hasPassword() ? 'Неверный пароль.' : 'Пароль ещё не задан.'});
    }
    audit({type: 'owner.login', actorId: 'owner', result: 'ok'});
    signIn(res, 'password');
});
// First run only: whoever sets the password first owns the UI; a forgotten password is reset via npm run open.
app.post('/api/auth/setup', (req, res) => {
    if (!origins.includes(req.headers.origin)) return res.sendStatus(403);
    if (protectedMode || ownerAuth.hasPassword()) return res.status(409).json({error: 'Пароль уже задан. Войдите.'});
    try {
        ownerAuth.setPassword(req.body.password);
    } catch (e) {
        return res.status(400).json({error: e.message});
    }
    audit({type: 'owner.password', actorId: 'owner', result: 'ok'});
    signIn(res, 'password');
});
app.post('/api/auth/password', (req, res) => {
    const session = ownerAuth.authenticate(req.headers.cookie);
    // A session from npm run open / Monitor.app proves local control, so it may replace a forgotten password.
    if (ownerAuth.hasPassword() && session.method !== 'pairing') {
        if (attemptsExceeded()) return res.status(429).json({error: 'Слишком много попыток. Подождите минуту.'});
        if (!ownerAuth.checkPassword(req.body.current)) {
            pairingAttempts.push(Date.now());
            audit({type: 'owner.denied', actorId: 'password-change', result: 'denied'});
            return res.status(403).json({error: 'Неверный текущий пароль.'});
        }
    }
    try {
        ownerAuth.setPassword(req.body.password);
    } catch (e) {
        return res.status(400).json({error: e.message});
    }
    audit({type: 'owner.password', actorId: 'owner', result: 'ok'});
    res.json({ok: true});
});
app.get('/api/auth/csrf', (req, res) => res.json({csrf: ownerAuth.csrf(req.headers.cookie)}));
app.post('/api/auth/logout', (req, res) => {
    ownerAuth.logout(req.headers.cookie);
    audit({type: 'owner.logout', actorId: 'owner', result: 'ok'});
    res.clearCookie('monitor_owner', {path: '/'});
    res.json({ok: true});
});
app.post('/api/auth/revoke-all', (req, res) => {
    ownerAuth.revokeAll();
    audit({type: 'owner.revoked', actorId: 'owner', result: 'ok'});
    res.clearCookie('monitor_owner', {path: '/'});
    res.json({ok: true});
});
app.get('/v1/status', (req, res) => {
    if (!req.principal || req.principal.tokenless) return res.sendStatus(401);
    res.json({telegramConnected: status.phase === 'connected'});
});
app.use((req, res, next) => {
    if (!req.principal) return next();
    try {
        authorizeResource(req, {
            agents,
            content: contentState,
            jobs,
            outgoing,
            mediaOwners: agentState.mediaOwners,
            policy
        });
        const ids = req.principal.groupIds.filter(id => selection.includes(id));
        if (ids.length) policy.check({
            provenance: {groupIds: ids, unknown: false},
            recipient: req.principal.id,
            kind: 'agent'
        });
        requestContext.run(req.principal, next);
    } catch (e) {
        logError(`agent ${req.principal.id} denied ${req.method} ${req.path}:`, e.message);
        audit({type: 'agent.denied', actorId: req.principal.id, result: 'denied'});
        res.status(e.httpStatus || 403).json({error: e.message});
    }
});
const route = fn => async (req, res) => {
    // Зависший запрос иначе не оставляет следов: ни ответа, ни ошибки.
    const slow = setTimeout(() => logError('still running after 60s:', `${req.method} ${req.path}`), 60000);
    try {
        await fn(req, res);
    } catch (e) {
        const message = describe(e);
        // Отказы по ключу/входу (401/403) — ожидаемые, остальное пишем.
        if (![401, 403].includes(e.httpStatus)) logError(`${req.method} ${req.path} → ${e.httpStatus || 400}`, e);
        if (!res.headersSent) res.status(e.httpStatus || 400).json({
            error: message,
            ...(e.message === 'ACCOUNT_NOT_CONNECTED' && {code: e.message})
        });
    } finally {
        clearTimeout(slow);
    }
};
installAgentRoutes({app, route, agents, state: agentState, persist: persistAgents, audit});
app.get('/api/security/audit', (req, res) => res.json({events: auditState}));
app.get('/api/security', (req, res) => res.json({
    storageMode: store.mode,
    tokenlessAccess: agents.tokenlessEnabled(),
    grants: policyState.grants
}));
app.post('/api/security/tokenless', route(async (req, res) => {
    agents.setTokenlessAccess(req.body.enabled);
    audit({type: 'agent.tokenless', actorId: 'owner', result: req.body.enabled ? 'enabled' : 'disabled'});
    res.json({tokenlessAccess: agents.tokenlessEnabled()});
}));
app.post('/api/security/grants', route(async (req, res) => {
    policy.grant(req.body);
    audit({type: 'policy.granted', actorId: 'owner', result: 'ok'});
    res.json({ok: true});
}));
app.post('/api/security/grants/revoke', route(async (req, res) => {
    policy.revoke(req.body);
    audit({type: 'policy.revoked', actorId: 'owner', result: 'ok'});
    res.json({ok: true});
}));

// Ошибки валидации (русский текст) отдаём как есть, ошибки Telegram — через fail().
function describe(e) {
    if (/[а-яё]/i.test(e.message || '') && !e.errorMessage) return e.message;
    if (e.seconds || e.errorMessage === 'PASSWORD_HASH_INVALID') {
        fail(e);
        return status.error;
    }
    return errorText(e);
}

function fail(e) {
    logError('telegram', e);
    const seconds = Number(e.seconds || 0);
    if (seconds) cooldown = Date.now() + seconds * 1000;
    status.error = seconds ? `Telegram просит подождать ${seconds} секунд. Повторные запросы приостановлены.` : (e.errorMessage === 'PASSWORD_HASH_INVALID' ? 'Неверный пароль 2FA. Повторите ввод.' : errorText(e));
}

const errorText = e => 'Не удалось выполнить запрос. Проверьте сеть и статус сессии. Код: ' + String(e.errorMessage || e.code || e.message || 'UNKNOWN').replace(/[^A-Za-z0-9_ .:-]/g, '').slice(0, 120);

let voiceReader;

async function connect() {
    if (Date.now() < cooldown) throw new Error('FLOOD_WAIT_ACTIVE');
    if (!credentials.apiId || !credentials.apiHash) throw new Error('API_CREDENTIALS_MISSING');
    if (!client) {
        client = new TelegramClient(new StringSession(read('session.json', '')), credentials.apiId, credentials.apiHash, clientOptions);
        client.setLogLevel('none');
        voiceReader = createVoiceReader({client, allowedGroup});
        client.addEventHandler(update => {
            if (update instanceof Api.UpdateLoginToken) void tick();
        });
    }
    if (!client.connected) await client.connect();
}

async function authorized(user) {
    senderAccountId = user.id.toString();
    audit({type: 'telegram.connected', actorId: 'owner', recipientId: senderAccountId, result: 'ok'});
    save('session.json', client.session.save());
    status = {
        phase: 'connected',
        error: '',
        qr: null,
        user: user.firstName || user.username || 'Аккаунт подключён',
        profileUrl: user.username ? 'https://t.me/' + user.username : 'tg://user?id=' + senderAccountId,
        connectedAt: Date.now()
    };
    deadline = 0;
    myPhoto = null;
    groupsLoadedAt = 0;
    chatPhotos.clear();
    // Сразу подтягиваем группы: интерфейсу и правилам нужны названия выбранных источников.
    try {
        await loadGroups();
    } catch (e) {
        fail(e);
    }
}

async function tick() {
    if (busy || !deadline) return;
    if (Date.now() > deadline) {
        deadline = 0;
        status.phase = 'idle';
        status.qr = null;
        status.error = 'Время QR-входа истекло. Новый вход запускается только кнопкой.';
        return;
    }
    busy = true;
    try {
        let result = await client.invoke(new Api.auth.ExportLoginToken({
            apiId: credentials.apiId,
            apiHash: credentials.apiHash,
            exceptIds: []
        }));
        if (result instanceof Api.auth.LoginTokenMigrateTo) {
            await client._switchDC(result.dcId);
            result = await client.invoke(new Api.auth.ImportLoginToken({token: result.token}));
        }
        if (!deadline) return;
        if (result instanceof Api.auth.LoginTokenSuccess) await authorized(result.authorization.user);
        else if (result instanceof Api.auth.LoginToken) {
            status.qr = await QRCode.toDataURL('tg://login?token=' + result.token.toString('base64url'), {
                width: 280,
                margin: 2
            });
            status.phase = 'qr';
        } else throw new Error('UNEXPECTED_LOGIN_RESPONSE');
    } catch (e) {
        deadline = 0;
        status.qr = null;
        if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') {
            status.phase = 'password';
            status.error = '';
        } else {
            status.phase = 'idle';
            fail(e);
        }
    } finally {
        busy = false;
    }
}

// Восстановление уже сохранённой сессии. Никогда не запускает QR и не запрашивает коды.
async function restoreSession() {
    if (busy || status.phase === 'connected' || !credentials.apiHash || !read('session.json', '')) return;
    busy = true;
    status.phase = 'connecting';
    try {
        await connect();
        if (await client.checkAuthorization()) await authorized(await client.getMe()); else {
            status.phase = 'idle';
            status.error = 'Сохранённая сессия больше не действует. Подключите Telegram заново.';
        }
    } catch (e) {
        status.phase = 'idle';
        fail(e);
    } finally {
        busy = false;
    }
}

app.get('/api/status', (req, res) => res.json({
    ...status,
    configured: !!credentials.apiHash,
    credentialsFromEnv: !!fromEnv,
    selection,
    selectedGroups: selectedGroups(),
    cooldownUntil: cooldown
}));
app.post('/api/config', route(async (req, res) => {
    if (fromEnv) return res.status(409).json({error: 'Реквизиты заданы в файле .env. Измените их там и перезапустите программу.'});
    const apiId = Number(req.body.apiId), apiHash = req.body.apiHash;
    if (!Number.isSafeInteger(apiId) || apiId <= 0 || typeof apiHash !== 'string' || !/^[a-fA-F0-9]{32}$/.test(apiHash)) return res.status(400).json({error: 'Нужны числовой api_id и api_hash из 32 шестнадцатеричных символов.'});
    if (busy || deadline || status.phase === 'password' || status.phase === 'connected' || read('session.json', '')) return res.status(409).json({error: 'Нельзя менять приложение во время входа или при сохранённой сессии. Для другого аккаунта используйте отдельную копию программы без папки private.'});
    if (client) {
        await client.disconnect();
        client = undefined;
    }
    Object.assign(credentials, {apiId, apiHash});
    save('credentials.json', credentials);
    audit({type: 'telegram.config', actorId: 'owner', result: 'ok'});
    status.error = '';
    res.json({ok: true});
}));
app.post('/api/connect', route(async (req, res) => {
    if (busy || deadline || status.phase === 'password') return res.status(409).json({error: 'Подключение уже выполняется.'});
    busy = true;
    status.error = '';
    status.phase = 'connecting';
    res.json({ok: true});
    try {
        await connect();
        if (await client.checkAuthorization()) await authorized(await client.getMe()); else {
            deadline = Date.now() + 120000;
            status.phase = 'qr';
        }
    } catch (e) {
        status.phase = 'idle';
        fail(e);
    } finally {
        busy = false;
    }
    await tick();
}));
app.post('/api/cancel', route(async (req, res) => {
    if (busy) return res.status(409).json({error: 'Дождитесь завершения текущего запроса.'});
    deadline = 0;
    status.qr = null;
    if (status.phase !== 'connected') status.phase = 'idle';
    res.json({ok: true});
}));
// Сокет к Telegram может умереть, пока статус остаётся «подключён». Пересоздаём клиента
// на сохранённой сессии: QR и коды при этом не требуются.
app.post('/api/reconnect', route(async (req, res) => {
    if (busy || deadline || status.phase === 'password') return res.status(409).json({error: 'Дождитесь завершения текущего входа.'});
    if (!read('session.json', '')) return res.status(409).json({error: 'Сохранённой сессии нет. Нажмите «Подключить Telegram».'});
    busy = true;
    status.error = '';
    status.phase = 'connecting';
    try {
        if (client) {
            try {
                await client.disconnect();
            } catch {
            }
            client = undefined;
        }
        await connect();
        if (await client.checkAuthorization()) {
            await authorized(await client.getMe());
            res.json({ok: true});
        } else {
            status.phase = 'idle';
            status.error = 'Сохранённая сессия больше не действует. Подключите Telegram заново.';
            res.status(409).json({error: status.error});
        }
    } catch (e) {
        status.phase = 'idle';
        fail(e);
        res.status(400).json({error: status.error});
    } finally {
        busy = false;
    }
}));
app.post('/api/password', route(async (req, res) => {
    if (status.phase !== 'password' || busy) return res.status(409).json({error: 'Пароль сейчас не ожидается.'});
    if (typeof req.body.password !== 'string' || !req.body.password) return res.status(400).json({error: 'Введите пароль.'});
    busy = true;
    try {
        const user = await client.signInWithPassword(credentials, {
            password: async () => req.body.password,
            onError: async (e) => {
                throw e;
            }
        });
        await authorized(user);
        res.json({ok: true});
    } finally {
        req.body.password = '';
        busy = false;
    }
}));
// Свежий список не перезапрашиваем, а при отказе Telegram отдаём уже загруженный — с предупреждением, а не ошибкой.
app.get('/api/groups', route(async (req, res) => {
    let warning;
    if (req.query.fresh || Date.now() - groupsLoadedAt > 60000) try {
        await loadGroups();
    } catch (e) {
        if (!dialogs.size || e.httpStatus === 401) throw e;
        const wait = Math.ceil((cooldown - Date.now()) / 1000);
        warning = 'Показан ранее загруженный список. ' + (wait > 0 ? `Telegram просит подождать ещё ${wait} с.` : describe(e));
    }
    res.json({groups: [...dialogs].map(([id, d]) => publicGroup(id, d)), folders: telegramFolders, warning});
}));
// Сервисный поиск chatId: по строке на вход, ошибка одной строки не мешает остальным.
async function resolveInputs(raw, extra, options) {
    const inputs = [raw].flat().filter(v => typeof v === 'string').map(s => s.trim()).filter(Boolean);
    if (!inputs.length || inputs.length > 20) throw new Error('Укажите от 1 до 20 строк.');
    if (status.phase !== 'connected') throw Object.assign(new Error('ACCOUNT_NOT_CONNECTED'), {httpStatus: 401});
    await ensureLive();
    let dialogsLoaded = false;
    const results = [];
    for (const input of inputs) {
        if (Date.now() < cooldown) {
            results.push({input, error: describe(new Error('FLOOD_WAIT_ACTIVE'))});
            continue;
        }
        try {
            const peer = await resolvePeer(client, input, async () => {
                if (!dialogsLoaded) await loadGroups();
                dialogsLoaded = true;
            }, options);
            results.push({input, ...peer, link: peerLink(peer, dialogs.get(peer.chatId)?.message?.id), ...extra(peer)});
        } catch (e) {
            results.push({input, error: describe(e)});
        }
    }
    return results;
}

app.post('/api/resolve', route(async (req, res) => res.json({
    results: await resolveInputs(req.body.inputs, peer => ({inDialogs: dialogs.has(peer.chatId), monitored: selection.includes(peer.chatId)}))
})));
app.post('/api/selection', route(async (req, res) => {
    if (!Array.isArray(req.body.ids)) return res.status(400).json({error: 'Передайте список чатов.'});
    const savedIds = new Set(selection);
    if (req.body.ids.some(id => !savedIds.has(id) && !dialogs.has(id))) {
        return res.status(400).json({error: 'Некоторых новых чатов больше нет в списке Telegram. Обновите список чатов и проверьте выбор.'});
    }
    const nextSelection = [...new Set(req.body.ids)];
    save('selection.json', nextSelection);
    selection = nextSelection;
    audit({type: 'selection.changed', actorId: 'owner', result: selection.length + '-chats'});
    res.json({ok: true, selectedGroups: selectedGroups()});
}));

function selectedGroups() {
    return selection.map(id => publicGroup(id, dialogs.get(id)));
}

const sourceKind = d => d?.entity?.self ? 'saved' : d?.entity?.bot ? 'bot' : d?.isUser ? 'user' : d?.entity?.broadcast ? 'channel' : 'group';
const publicGroup = (id, d) => ({
    id,
    title: d?.entity?.self ? 'Избранное' : (d?.title || (d ? 'Без названия' : null)),
    date: d?.date || 0,
    forum: !!d?.entity?.forum,
    archived: !!d?.archived,
    kind: sourceKind(d),
    folders: folderMemberships.get(id) || [],
    link: d?.entity && !d.entity.self ? peerLink(describePeer(d.entity), d.message?.id) : null
});
// Поднимаем соединение, если сокет отвалился при живой сессии: иначе Telegram отвечает
// «Cannot send requests while disconnected», а статус продолжает показывать «подключён».
async function ensureLive() {
    if (status.phase !== 'connected' || client?.connected) return;
    await connect();
    if (!await client.checkAuthorization()) {
        status.phase = 'idle';
        status.error = 'Сохранённая сессия больше не действует. Подключите Telegram заново.';
        throw Object.assign(new Error('ACCOUNT_NOT_CONNECTED'), {httpStatus: 401});
    }
}

async function loadGroups() {
    if (status.phase !== 'connected') throw Object.assign(new Error('ACCOUNT_NOT_CONNECTED'), {httpStatus: 401});
    if (Date.now() < cooldown) throw new Error('FLOOD_WAIT_ACTIVE');
    await ensureLive();
    const list = await client.getDialogs({});
    dialogs = new Map(readableDialogs(new Map(list.map(d => [d.id.toString(), d]))));
    const folderData = dialogFolders((await client.getDialogFilters()).filters, dialogs);
    telegramFolders = folderData.folders;
    folderMemberships = folderData.memberships;
    groupsLoadedAt = Date.now();
}

async function allowedGroup(id, operation = 'history.read') {
    const principal = requestContext.getStore();
    if (principal) {
        agents.authorize(principal, {operation, groupId: id});
        policy.check({provenance: {groupIds: [id], unknown: false}, recipient: principal.id, kind: 'agent'});
    }
    if (!selection.includes(id)) throw Object.assign(new Error('GROUP_NOT_ALLOWED'), {httpStatus: 403});
    if (status.phase !== 'connected') throw Object.assign(new Error('ACCOUNT_NOT_CONNECTED'), {httpStatus: 401});
    if (Date.now() < cooldown) throw new Error('FLOOD_WAIT_ACTIVE');
    await ensureLive();
    if (!dialogs.has(id)) await loadGroups();
    if (!dialogs.has(id)) throw new Error('GROUP_NOT_FOUND_IN_LOADED_DIALOGS');
    return dialogs.get(id);
}

async function getTopics(id, query = {}) {
    const group = await allowedGroup(id);
    if (!group.entity?.forum) return {topics: [], hasMore: false};
    const offsetTopic = Number(query.offsetTopic || 0), offsetId = Number(query.offsetId || 0),
        offsetDate = Number(query.offsetDate || 0);
    if ([offsetTopic, offsetId, offsetDate].some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('INVALID_TOPIC_CURSOR');
    const result = await client.invoke(new Api.messages.GetForumTopics({
        peer: group.inputEntity,
        offsetDate,
        offsetId,
        offsetTopic,
        limit: 100
    }));
    const topics = (result.topics || []).filter(t => t.title).map(t => ({
        id: t.id,
        title: t.title,
        closed: !!t.closed,
        date: t.date,
        topMessage: t.topMessage
    }));
    const names = namesOf(id);
    topics.forEach(t => names.set(t.id, t.title));
    const last = topics.at(-1), lastMessage = result.messages?.find(m => m.id === last?.topMessage);
    return {
        topics,
        hasMore: topics.length === 100,
        next: topics.length === 100 ? {
            offsetTopic: last.id,
            offsetId: last.topMessage,
            offsetDate: result.orderByCreateDate ? last.date : (lastMessage?.date || last.date)
        } : null
    };
}

// Одна страница истории (новые → старые). Для «Общей» (id 1) у Telegram нет отдельной ветки:
// читаем всю группу и фильтруем по топику сами.
async function fetchPage(id, group, {limit, before, topicId}) {
    const forum = !!group.entity?.forum;
    if (topicId && !forum) throw new Error('GROUP_HAS_NO_TOPICS');
    const thread = topicId && topicId !== 1 ? {replyTo: topicId} : {};
    const raw = await client.getMessages(group.inputEntity, {limit, offsetId: before, ...thread});
    const names = namesOf(id);
    const missing = [...new Set(raw.map(m => topicIdOf(m, forum)).filter(t => t && t !== 1 && !names.has(t)))];
    if (missing.length) {
        const result = await client.invoke(new Api.messages.GetForumTopicsByID({
            peer: group.inputEntity,
            topics: missing
        }));
        for (const t of result.topics || []) if (t.title) names.set(t.id, t.title);
    }
    // Одно неразобранное сообщение не должно ронять всю выдачу.
    const records = raw.filter(m => m.className === 'Message').map(m => {
        try {
            return messageRecord(m, group, names);
        } catch (e) {
            logError(`message ${id}/${m.id} (${m.media?.className || 'без медиа'}) не разобрано`, e);
            // Object.create сохраняет геттеры gramjs (sender и т.п.), подменяя только вложение и разметку.
            const bare = Object.create(m, {media: {value: null}, entities: {value: []}});
            return {...messageRecord(bare, group, names), hasMedia: !!m.media, media: {kind: 'other', label: 'вложение (не разобрано)', thumb: false}};
        }
    });
    return {
        records: topicId === 1 ? records.filter(r => r.topicId === 1) : records,
        rawCount: raw.length,
        lastId: raw.at(-1)?.id || 0,
        oldestDate: raw.at(-1)?.date || 0
    };
}

async function getMessages(id, query = {}) {
    const group = await allowedGroup(id), p = pageParams(query);
    const page = await fetchPage(id, group, {limit: p.limit, before: p.before, topicId: p.topicId});
    const more = page.rawCount === p.limit;
    return {
        messages: page.records,
        nextBefore: more ? page.lastId : null,
        hasMore: more,
        scope: 'accessible_history',
        order: 'newest_first'
    };
}

// Вся история после afterId и/или после момента since, от старых к новым. Страницы по 100
// с паузой, чтобы не упираться в лимиты Telegram.
async function collectHistory(id, {afterId = 0, since = 0, max = 500, topicId = 0}, onProgress) {
    const group = await allowedGroup(id);
    const out = [];
    let before = 0, truncated = false, done = false;
    while (!done) {
        await allowedGroup(id);
        const page = await fetchPage(id, group, {limit: 100, before, topicId});
        for (const r of page.records) {
            if (r.id <= afterId || (since && r.date < since)) {
                done = true;
                break;
            }
            out.push(r);
            if (out.length >= max) {
                truncated = true;
                done = true;
                break;
            }
        }
        if (page.rawCount < 100 || !page.lastId || (afterId && page.lastId <= afterId) || (since && page.oldestDate < since)) done = true;
        if (!done) {
            before = page.lastId;
            onProgress?.(out.length);
            await sleep(700);
        }
    }
    return {group, messages: out.reverse(), truncated};
}

app.get('/api/messages/:id', route(async (req, res) => res.json(await getMessages(req.params.id, req.query))));
app.get('/api/topics/:id', route(async (req, res) => res.json(await getTopics(req.params.id, req.query))));
// Аватарка подключённого аккаунта для шапки; сбрасывается при каждом входе.
app.get('/api/me/photo', route(async (req, res) => {
    if (status.phase !== 'connected') return res.sendStatus(404);
    myPhoto ||= await client.downloadProfilePhoto('me', {isBig: false});
    if (!myPhoto?.length) return res.sendStatus(404);
    res.type('image/jpeg').send(myPhoto);
}));
// Миниатюры чатов для списка источников; кеш сбрасывается при входе, как и аватарка аккаунта.
const chatPhotos = new Map();
app.get('/api/groups/:id/photo', route(async (req, res) => {
    const entity = status.phase === 'connected' && dialogs.get(req.params.id)?.entity;
    if (!entity?.photo || /Empty$/.test(entity.photo.className)) return res.sendStatus(404);
    // Без фото строка показывает букву, поэтому сбой загрузки не ошибка: пропускаем и не кешируем.
    if (!chatPhotos.has(req.params.id)) try {
        if (Date.now() < cooldown) return res.sendStatus(503);
        chatPhotos.set(req.params.id, await client.downloadProfilePhoto(entity, {isBig: false}));
    } catch (e) {
        describe(e);
        return res.sendStatus(503);
    }
    const photo = chatPhotos.get(req.params.id);
    if (!photo?.length) return res.sendStatus(404);
    res.set('Cache-Control', 'private, max-age=3600').type('image/jpeg').send(photo);
}));
// Превью вложения для интерфейса. Держим последние 200 в памяти, чтобы не дёргать Telegram при каждом показе.
const thumbCache = new Map();
app.get('/api/media/:id/:msg', route(async (req, res) => {
    const msgId = Number(req.params.msg);
    if (!Number.isSafeInteger(msgId) || msgId < 1) throw new Error('INVALID_MESSAGE_ID');
    const group = await allowedGroup(req.params.id), key = req.params.id + ':' + msgId;
    let image = thumbCache.get(key);
    if (!image) {
        const [message] = await client.getMessages(group.inputEntity, {ids: [msgId]});
        const thumb = mediaThumb(message?.media);
        if (!thumb) return res.sendStatus(404);
        image = await client.downloadMedia(message, {thumb});
        if (!image?.length) return res.sendStatus(404);
        thumbCache.set(key, image);
        if (thumbCache.size > 200) thumbCache.delete(thumbCache.keys().next().value);
    }
    res.type(imageType(image)).send(image);
}));

// ---- Исходящие: один транспорт, постоянная очередь и журнал ----
async function sourceMessage(groupId, messageId) {
    const group = await allowedGroup(groupId);
    const list = await client.getMessages(group.inputEntity, {ids: [messageId]});
    const raw = list.find(m => m.id === messageId && m.className === 'Message');
    if (!raw) throw new Error('SOURCE_MESSAGE_NOT_FOUND');
    const sender = await raw.getSender();
    return {
        group, raw, sender, record: {
            ...messageRecord(raw, group, topicNames.get(groupId)),
            out: !!raw.out, senderBot: !!sender?.bot, senderIsUser: sender?.className === 'User'
        }
    };
}

const modeOf = r => r.deliveryMode || r.action?.mode;
const senderOf = r => r.originAgentId || (r.ruleId ? 'rule-' + r.ruleId : 'owner');

function validateStoredPhoto(file) {
    contentMedia.verify(path.basename(file));
}

function checkManualSend(agent) {
    const mode = agent?.sendMode ?? 'allow';
    if (mode === 'deny') throw Object.assign(new Error('Владелец запретил это действие для ключа агента.'), {httpStatus: 403});
    return mode;
}

const deletionPreparers = {};

function agentDelivery(record) {
    if (!record.deletion && !(record.contentPostId && record.approvalExpiresAt)) return record;
    const {id, status, approvalExpiresAt, approvalDecision, outcome, messageId} = record;
    return {id, status, approvalExpiresAt, approvalDecision, outcome, messageId, action: record.deletion?.kind || 'publish'};
}

function checkQueuedAction(record, approving = false) {
    const agent = agents.authorize({id: record.originAgentId}, {
        operation: deliveryOperation(record), recipient: record.deletion?.kind === 'move' ? undefined : record.recipient,
        groupId: record.deletion?.groupId
    });
    if (record.source === 'manual' || record.contentPostId || record.deletion) {
        if (checkManualSend(agent) === 'ask' && !approving && record.approvalDecision !== 'approved') throw new Error('Нужно подтверждение владельца.');
    }
    if (record.deletion) {
        const {kind, target, selectedChat} = record.deletion;
        if (kind === 'copy') agents.authorize(agent, {operation: 'messages.trash', recipient: record.recipient});
        if (selectedChat && !selection.includes(record.resolvedPeerId)) throw new Error('Чат больше не выбран владельцем.');
        if (target.trashId && ((!agent.tokenless && agent.trashChatId !== target.trashId) || !selection.includes(target.trashId))) throw new Error('Чат-корзина изменился.');
        const groupIds = agent.groupIds.filter(id => selection.includes(id));
        if (groupIds.length) policy.check({provenance: {groupIds, unknown: false}, recipient: agent.id, kind: 'agent'});
    }
    if (record.contentPostId && record.approvalExpiresAt) {
        const post = content.getPost(record.contentPostId);
        authorizePost(agent, post, {agents, policy});
        if (post.version !== record.contentVersion || post.recipient !== record.recipient || post.deliveryId !== record.id) {
            throw new Error('Пост изменился после запроса на публикацию.');
        }
    }
    return agent;
}

function deletionRoute(kind, operation, prepare, destructive = () => true) {
    deletionPreparers[kind] = prepare;
    return route(async (req, res) => {
        const principal = req.principal && destructive(req.body) ? agents.authorize(req.principal, {operation}) : null;
        const mode = checkManualSend(principal);
        const accountId = senderAccountId;
        const plan = await prepare(req);
        if (!principal) return res.json(await plan.execute());
        const record = {
            accountId, accountName: status.user, originAgentId: principal.id, agentOperation: operation,
            recipient: plan.recipient, resolvedPeerId: plan.peerId, recipientName: plan.recipientName,
            deletion: {kind, input: plan.input, params: plan.params, target: plan.target,
                groupId: plan.groupId, selectedChat: plan.selectedChat}
        };
        if (status.phase !== 'connected' || accountId !== senderAccountId || checkManualSend(checkQueuedAction(record, true)) !== mode) {
            throw new Error('Условия действия изменились. Повторите запрос.');
        }
        if (mode !== 'ask' || !plan.target.messageIds.length) return res.json(await plan.execute());
        const queued = outbox.enqueueDeletion({...record, approvalExpiresAt: Date.now() + 15 * 60000});
        audit({type: 'deletion.queued', actorId: principal.id, recipientId: plan.peerId, operationId: queued.id, result: kind});
        return res.status(202).json(agentDelivery(queued));
    });
}

const outbox = createOutbox({
    log: logError,
    mediaValidator: validateStoredPhoto, records: outgoing, persist: () => save('outbox.json', outgoing),
    onApproval: record => audit({
        type: (record.deletion ? 'deletion.' : 'message.') + record.approvalDecision,
        actorId: record.approvalDecision === 'expired' ? 'monitor' : 'owner',
        recipientId: record.resolvedPeerId, agentId: record.originAgentId,
        operationId: record.id, result: record.approvalDecision
    }),
    onPreDeliveryFailure: record => {
        if (record.approvalDecision === 'approved') audit({
            type: record.deletion ? 'deletion.finished' : 'message.sent', actorId: senderOf(record), recipientId: record.resolvedPeerId,
            operationId: record.id, result: 'failed'
        });
    },
    canSend: async record => {
        if (status.phase !== 'connected' || !senderAccountId) throw new Error('ACCOUNT_NOT_CONNECTED');
        if (Date.now() < cooldown) throw new Error('FLOOD_WAIT_ACTIVE');
        await ensureLive();
        if (!record.deletion) validateSend(record, Date.now(), validateStoredPhoto);
        if (record.commentChannelId) authorizeQueuedComment(record, {agents, selection});
        else if (record.originAgentId) checkQueuedAction(record);
        if (status.phase !== 'connected' || !senderAccountId) throw new Error('ACCOUNT_NOT_CONNECTED');
        if (record.accountId !== senderAccountId) throw new Error('SENDER_ACCOUNT_CHANGED');
        if (Date.now() < cooldown) throw new Error('FLOOD_WAIT_ACTIVE');
        if (record.ruleId) {
            if (modeOf(record) !== 'notify' && record.sourceDate * 1000 < Date.now() - 86400000) throw new Error('SOURCE_TOO_OLD_FOR_FIRST_CONTACT');
            const rule = rules.find(r => r.id === record.ruleId);
            if (!rule || !rule.enabled || !selection.includes(rule.groupId) || JSON.stringify(rule.action) !== JSON.stringify(record.action)) throw new Error('RULE_DISABLED_OR_CHANGED');
        }
    },
    resolve: async record => {
        if (record.deletion) {
            const {kind, target, input, params} = record.deletion;
            const principal = checkQueuedAction(record);
            const plan = await requestContext.run(principal, () => deletionPreparers[kind]({principal, body: input, params}));
            if (JSON.stringify(plan.target) !== JSON.stringify(target) || plan.peerId !== record.resolvedPeerId) {
                throw new Error('Объект удаления изменился после запроса.');
            }
            return plan.execute;
        }
        let entity;
        if (record.commentChannelId) {
            entity = await resolveCommentDelivery({client, allowedGroup}, record);
        } else if (record.sourceGroupId && modeOf(record) !== 'notify') {
            const source = await sourceMessage(record.sourceGroupId, record.sourceMessageId);
            if (record.sourceSenderId !== source.record.senderId || source.record.out || source.sender?.bot || source.sender?.className !== 'User') throw new Error('SOURCE_AUTHOR_CHANGED_OR_INVALID');
            entity = modeOf(record) === 'dm' ? source.sender : source.group.entity;
        } else {
            entity = record.recipient === 'me' ? await client.getMe() : await client.getEntity(record.recipient);
        }
        const peerId = getPeerId(entity).toString();
        if (record.resolvedPeerId && record.resolvedPeerId !== peerId) throw new Error('RECIPIENT_CHANGED');
        if (agents.active(record.originAgentId)?.tokenless && !record.commentChannelId) agents.authorize({id: record.originAgentId}, {
            operation: record.agentOperation || 'messages.send', groupId: peerId
        });
        if (!record.commentChannelId && entity.className !== 'User' && !selection.includes(peerId)) throw new Error('GROUP_NOT_ALLOWED');
        if (entity.deleted) throw new Error('RECIPIENT_DELETED');
        if (record.topicId && !entity.forum) throw new Error('GROUP_HAS_NO_TOPICS');
        if (record.topicId > 1) {
            const result = await client.invoke(new Api.messages.GetForumTopicsByID({
                peer: await client.getInputEntity(entity),
                topics: [record.topicId]
            }));
            if (!result.topics?.some(t => t.id === record.topicId && !t.closed)) throw new Error('TOPIC_NOT_FOUND_OR_CLOSED');
        }
        if (record.replyToMessageId) {
            const list = await client.getMessages(entity, {ids: [record.replyToMessageId]});
            const reply = list.find(m => m.id === record.replyToMessageId && m.className === 'Message');
            if (!reply || (record.topicId && topicIdOf(reply, !!entity.forum) !== record.topicId)) throw new Error('REPLY_MESSAGE_NOT_FOUND_OR_WRONG_TOPIC');
        }
        record.resolvedPeerId = peerId;
        record.recipientName = entity.title || [entity.firstName, entity.lastName].filter(Boolean).join(' ') || entity.username;
        save('outbox.json', outgoing);
        return entity;
    },
    deliver: async (record, entity) => {
        if (record.deletion) {
            try {
                const outcome = await entity(() => {
                    checkQueuedAction(record);
                    if (status.phase !== 'connected' || record.accountId !== senderAccountId) throw new Error('SENDER_ACCOUNT_CHANGED');
                });
                const partial = outcome.notMoved?.length || outcome.original?.action === 'kept' || outcome.deleted === false;
                audit({type: 'deletion.finished', actorId: senderOf(record), recipientId: record.resolvedPeerId, operationId: record.id, result: partial ? 'partial' : 'ok'});
                return {outcome};
            } catch (e) {
                audit({type: 'deletion.finished', actorId: senderOf(record), recipientId: record.resolvedPeerId, operationId: record.id, result: 'unknown'});
                throw new Error(describe(e), {cause: e});
            }
        }
        try {
            if (record.documentPath && store.mode === 'protected') throw new Error('DOCUMENTS_NOT_SUPPORTED_IN_PROTECTED_MODE');
            const delivery = record.photoPath && store.mode === 'protected' ? {
                ...record,
                photoBytes: contentMedia.read(path.basename(record.photoPath)),
                photoName: path.extname(record.photoPath)
            } : record;
            const sent = await sendOutgoing(client, entity, delivery);
            if (!sent?.id) throw new Error('TELEGRAM_RESPONSE_WITHOUT_MESSAGE_ID');
            audit({type: 'message.sent', actorId: senderOf(record), recipientId: record.resolvedPeerId, operationId: record.id, result: 'ok'});
            return {
                id: sent.id,
                date: sent.date,
                link: entity.className === 'Channel' ? `https://t.me/c/${entity.id}/${record.topicId > 1 ? record.topicId + '/' : ''}${sent.id}` : null
            };
        } catch (e) {
            audit({type: 'message.sent', actorId: senderOf(record), recipientId: record.resolvedPeerId, operationId: record.id, result: 'failed'});
            if (e.seconds) fail(e);
            throw e;
        }
    },
});

async function enqueueOutgoing(input, metadata = {}) {
    const principal = requestContext.getStore();
    const manualAgent = principal && !metadata.commentChannelId;
    const mode = manualAgent ? checkManualSend(agents.active(principal.id)) : 'allow';
    if (status.phase !== 'connected' || !senderAccountId) throw new Error('ACCOUNT_NOT_CONNECTED');
    const accountId = senderAccountId;
    const outgoingInput = {...input, idempotencyKey: principal ? principal.id + ':' + input.idempotencyKey : input.idempotencyKey};
    const details = {...metadata, accountId, source: 'manual', ...(principal ? {originAgentId: principal.id} : {})};
    if (mode === 'ask') {
        const {recipient, photoPath, format, topicId, replyToMessageId} = validateSend(input, Date.now(), validateStoredPhoto);
        if (photoPath || format || topicId || replyToMessageId || input.sendAt != null) {
            throw new Error('Подтверждение поддерживает только немедленную отправку обычного текста.');
        }
        agents.authorize(principal, {operation: 'messages.send', recipient});
        const existing = outgoing.find(r => r.idempotencyKey === outgoingInput.idempotencyKey);
        if (existing && !existing.approvalExpiresAt) throw Object.assign(new Error('Ключ запроса уже использован для отправки без подтверждения.'), {httpStatus: 409});
        if (!existing) {
            await ensureLive();
            const entity = recipient === 'me' ? await client.getMe() : await client.getEntity(recipient);
            const peerId = getPeerId(entity).toString();
            if (entity.deleted || (entity.className !== 'User' && !selection.includes(peerId))) throw new Error('Адресат недоступен.');
            const agent = agents.authorize(principal, {operation: 'messages.send', recipient});
            if (checkManualSend(agent) !== 'ask' || accountId !== senderAccountId) throw new Error('Условия отправки изменились. Повторите запрос.');
            Object.assign(details, {
                approvalExpiresAt: Date.now() + 15 * 60000, accountName: status.user,
                resolvedPeerId: peerId, recipientName: entity.title || [entity.firstName, entity.lastName].filter(Boolean).join(' ') || entity.username
            });
        }
    }
    const record = outbox.enqueue(outgoingInput, details);
    audit({type: 'message.queued', actorId: principal?.id || 'owner', recipientId: record.recipient, result: record.id});
    return record;
}

const contentState = read('content.json', {});
const persistContent = () => save('content.json', contentState);
const contentMedia = createContentMedia(process.env.MONITOR_MEDIA_DIR, {store: store.mode === 'protected' ? store : undefined});
const fileSize = name => {
    try {
        return statSync(path.join(dir, name)).size;
    } catch {
        return 0;
    }
};
const mediaFiles = () => readdirSync(process.env.MONITOR_MEDIA_DIR).filter(id => /^[a-f0-9-]{36}\.(png|jpg|webp)$/.test(id)).map(id => {
    const stat = statSync(path.join(process.env.MONITOR_MEDIA_DIR, id));
    return {id, size: stat.size, mtime: stat.mtimeMs};
});
const retentionState = () => ({jobs, findings, outbox: outgoing, content: contentState, audit: auditState, media: mediaFiles()});
const persistJournal = {
    outbox: () => save('outbox.json', outgoing),
    jobs: () => {
        persistJobs();
        persistFindings();
    },
    content: persistContent,
    media: persistAgents,
    audit: () => save('audit.json', auditState)
};
app.get('/api/security/storage', (req, res) => {
    const state = retentionState();
    res.json(storageUsage(state, {
        outbox: fileSize('outbox.json'),
        jobs: fileSize('jobs.json') + fileSize('findings.json'),
        content: fileSize('content.json'),
        media: state.media.reduce((sum, m) => sum + m.size, 0),
        audit: fileSize('audit.json')
    }));
});
app.post('/api/security/retention/preview', route(async (req, res) => res.json(retentionPreview(retentionState(), req.body))));
app.post('/api/security/retention/apply', route(async (req, res) => {
    const count = applyRetention(retentionState(), req.body, req.body.version, {
        persist: journal => persistJournal[journal](),
        removeMedia: id => {
            unlinkSync(contentMedia.path(id));
            delete agentState.mediaOwners[id];
        }
    });
    audit({type: 'retention.applied', actorId: 'owner', result: req.body.journal});
    res.json({count});
}));
const content = createContent({
    state: contentState, persist: persistContent, selection: () => selection,
    deliveries: () => outgoing, cancel: id => outbox.cancel(id),
    enqueue: async ({post, current, sendAt}) => {
        const principal = requestContext.getStore();
        const mode = checkManualSend(principal);
        if (status.phase !== 'connected' || !senderAccountId) throw new Error('Для публикации подключите Telegram.');
        const accountId = senderAccountId;
        let approval;
        if (mode === 'ask') {
            await ensureLive();
            const resolved = post.recipient === 'me' ? await client.getMe() : await client.getEntity(post.recipient);
            const peerId = getPeerId(resolved).toString();
            if (resolved.deleted || (resolved.className !== 'User' && !selection.includes(peerId))) throw new Error('Адресат недоступен.');
            const agent = agents.authorize(principal, {operation: 'content.publish', recipient: post.recipient});
            authorizePost(agent, post, {agents, policy});
            if (accountId !== senderAccountId || checkManualSend(agent) !== 'ask') throw new Error('Условия публикации изменились.');
            approval = {approvalExpiresAt: Date.now() + 15 * 60000, accountName: status.user,
                resolvedPeerId: peerId, recipientName: describePeer(resolved).title};
        }
        const imageId = current.imageId ? contentMedia.snapshot(current.imageId) : null;
        return outbox.enqueue({
                recipient: post.recipient,
                text: current.text,
                format: 'markdown',
                sendAt,
                ...(imageId ? {photoPath: contentMedia.path(imageId)} : {}),
                idempotencyKey: `content:${post.id}:v${post.version}:${randomUUID()}`
            },
            {
                accountId, ...(principal ? {
                    originAgentId: principal.id,
                    agentOperation: 'content.publish'
                } : {}), source: 'content', contentPostId: post.id, contentVersion: post.version,
                ...approval, ...(approval && imageId ? {approvalImageId: imageId} : {})
            });
    }
});
persistContent();
const contentWorker = createContentWorker({
    content, llm: () => llm, chat: secureChat, policy, agents, media: contentMedia, persist: persistContent, log: logError,
    collectChat: (id, hours) => collectHistory(id, {since: Math.floor(Date.now() / 1000) - hours * 3600, max: 500})
});
installContentRoutes({
    app,
    route,
    content,
    agents,
    selection: () => selection,
    canReadPost: (principal, post) => {
        try {
            authorizePost(principal, post, {agents, policy});
            return true;
        } catch {
            return false;
        }
    },
    media: contentMedia,
    mediaOwners: agentState.mediaOwners,
    persistMediaOwners: persistAgents,
    base: origins[0],
    prepareAgentResult: async (id, input) => {
        const task = contentState.tasks.find(t => t.id === id);
        if (!task || task.status !== 'running' || task.worker !== 'agent' || !input.claimToken || task.claimToken !== input.claimToken || task.generatingImage) {
            const e = new Error('Задача не принадлежит агенту, завершена или картинка уже готовится.');
            e.httpStatus = 409;
            throw e;
        }
        if (task.image !== 'api' || input.noMaterial === true || input.imageId) return input;
        if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 12000) throw new Error('Текст: от 1 до 12000 символов.');
        if (!task.generatedImageId) {
            task.generatingImage = true;
            task.progress = 'Генерируем картинку';
            persistContent();
            try {
                task.generatedImageId = await contentWorker.generateImage(task, input.text);
            } catch (e) {
                logError('content image ' + task.id, e);
                if (task.status === 'running') {
                    task.status = 'failed';
                    task.error = String(e.message).slice(0, 500);
                    task.completedAt = Date.now();
                    delete task.claimToken;
                }
                throw e;
            } finally {
                delete task.generatingImage;
                persistContent();
            }
        }
        return {...input, imageId: task.generatedImageId};
    }
});
// ВКонтакте: ключ сообщества из .env (VK_COMMUNITY_TOKEN) или из интерфейса; хранится только в private.
const vkState = read('vk.json', {});
const vkEnvToken = () => protectedMode ? null : (process.env.VK_COMMUNITY_TOKEN || '').trim() || null;
const vkService = createVk({
    state: vkState, persist: () => save('vk.json', vkState), vk: createVkClient(),
    envToken: vkEnvToken, rssEnvToken: () => protectedMode ? null : (process.env.VK_RSS_GITHUB_TOKEN || '').trim() || null, log: logError
});
installVkRoutes({
    app, route, vk: vkService, audit,
    readsMessages: req => !req.principal || agents.can(req.principal, {operation: 'vk.messages'})
});
if (vkEnvToken() && !vkState.community) vkService.connect().then(() => vkService.start(), e => logError('vk connect', e));
else vkService.start();

// Instagram: ключ и ID аккаунта из .env (INSTAGRAM_ACCESS_TOKEN, INSTAGRAM_USER_ID) или из интерфейса; хранятся только в private.
const instagramState = read('instagram.json', {});
const instagramEnvToken = () => protectedMode ? null : (process.env.INSTAGRAM_ACCESS_TOKEN || '').trim() || null;
const instagramService = createInstagram({
    state: instagramState, persist: () => save('instagram.json', instagramState), ig: createInstagramClient(),
    uploadsDir: path.join(dir, 'instagram-uploads'), envToken: instagramEnvToken,
    envUserId: () => (process.env.INSTAGRAM_USER_ID || '').trim() || null, log: logError
});
installInstagramRoutes({app, route, instagram: instagramService, audit});
if (instagramEnvToken() && !instagramState.account) instagramService.connect().then(() => instagramService.start(), e => logError('instagram connect', e));
else instagramService.start();

// YouTube: OAuth-клиент «Desktop app» из .env (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET) или из интерфейса;
// ключ канала (refresh token) хранится только в private.
const youtubeState = read('youtube.json', {});
const youtubeEnvClient = () => {
    if (protectedMode) return null;
    const clientId = (process.env.YOUTUBE_CLIENT_ID || '').trim(), clientSecret = (process.env.YOUTUBE_CLIENT_SECRET || '').trim();
    return clientId && clientSecret ? {clientId, clientSecret} : null;
};
const youtubeService = createYoutube({
    state: youtubeState, persist: () => save('youtube.json', youtubeState), yt: createYoutubeClient(),
    uploadsDir: path.join(dir, 'youtube-uploads'), envClient: youtubeEnvClient, log: logError,
    onConnected: c => audit({type: 'youtube.connected', actorId: 'owner', result: 'ok', recipientId: c.id})
});
installYoutubeRoutes({app, route, youtube: youtubeService, audit});
youtubeService.start();
const contentTimer = setInterval(() => {
    content.tick();
    void contentWorker.tick();
}, 3000);
app.post('/api/outbox/:id/approval', route(async (req, res) => {
    if (typeof req.body.approved !== 'boolean') throw new Error('Укажите решение по отправке.');
    const record = outbox.decideApproval(req.params.id, req.body.approved, item => {
        checkQueuedAction(item, true);
        if (status.phase !== 'connected' || item.accountId !== senderAccountId) throw new Error('SENDER_ACCOUNT_CHANGED');
    });
    res.json(record);
}));
for (const prefix of ['/api', '/v1']) {
    app.get(prefix + '/outbox', (req, res) => {
        const principal = req.principal;
        const messages = outgoing.filter(r => !principal || (r.originAgentId === principal.id &&
            agents.can(principal, {operation: deliveryOperation(r), groupId: r.commentChannelId || r.deletion?.groupId}))).slice(-500).reverse();
        res.json({messages: principal ? messages.map(agentDelivery) : messages});
    });
    app.get(prefix + '/outbox/:id', (req, res) => {
        const item = outgoing.find(r => r.id === req.params.id);
        if (!item) return res.sendStatus(404);
        res.json(req.principal ? agentDelivery(item) : item);
    });
    app.post(prefix + '/outbox/:id/cancel', route(async (req, res) => {
        const record = outbox.cancel(req.params.id);
        audit({type: 'message.cancelled', actorId: actorOf(req), recipientId: record.recipient, result: record.id});
        res.json(req.principal ? agentDelivery(record) : record);
    }));
    // Сообщение по chatId + messageId в чате, который разрешён ключу как адресат (Избранное — me).
    // validate — проверки входа, которые нужно пройти до обращения к Telegram.
    // Адресат для проверки по ключу: Избранное по своему ID — это me.
    const chatRecipient = input => {
        const chatId = recipientKey(String(input.chatId ?? ''));
        return chatId === senderAccountId ? 'me' : chatId;
    };

    async function chatPeer(req, input, operation = 'messages.send') {
        const chatId = recipientKey(String(input.chatId ?? ''));
        if (!chatId) throw new Error('Укажите chatId (me, @username или ID).');
        // Права проверяем до обращения к Telegram: по ним видно, существует ли адресат.
        if (req.principal) agents.authorize(req.principal, {operation, recipient: chatRecipient(input)});
        if (status.phase !== 'connected' || !senderAccountId) throw new Error('ACCOUNT_NOT_CONNECTED');
        if (Date.now() < cooldown) throw new Error('FLOOD_WAIT_ACTIVE');
        await ensureLive();
        const entity = chatId === 'me' || chatId === senderAccountId ? await client.getMe() : await client.getEntity(chatId);
        const peerId = getPeerId(entity).toString();
        if (req.principal?.tokenless) agents.authorize(req.principal, {operation, groupId: peerId});
        if (entity.className !== 'User' && !selection.includes(peerId)) throw new Error('GROUP_NOT_ALLOWED');
        return {entity, peerId};
    }

    async function chatMessage(req, input, validate = () => {
    }) {
        const messageId = Number(input.messageId);
        if (!input.chatId || !Number.isSafeInteger(messageId) || messageId < 1) throw new Error('Укажите chatId (me, @username или ID) и messageId.');
        validate();
        const {entity, peerId} = await chatPeer(req, input);
        const [message] = await client.getMessages(entity, {ids: [messageId]});
        if (message?.className !== 'Message') throw new Error('Сообщение не найдено.');
        return {entity, peerId, messageId, message};
    }

    // Правка любого своего сообщения, в том числе старых записей в Избранном.
    // Вход правки: ровно одно из text (весь текст) или replace (точечные замены); optional — можно ни одного.
    function editInput(body, optional = false) {
        const replace = body.replace;
        if (replace !== undefined && body.text !== undefined) throw new Error('Передайте либо text (весь новый текст), либо replace (точечные замены).');
        if (replace === undefined && body.text === undefined) {
            if (optional) return null;
            throw new Error('Передайте либо text (весь новый текст), либо replace (точечные замены).');
        }
        const edit = replace !== undefined ? {replace} : {text: validateText(body.text), format: body.format};
        if (edit.format != null && edit.format !== 'markdown') throw new Error('Неизвестный формат текста.');
        return edit;
    }

    // Готовит правку для editOutgoing по оригиналу, не теряя его оформление.
    async function editFor(original, edit) {
        if (edit.replace) {
            const result = replaceInMessage(original.message || '', original.entities, edit.replace);
            // Упоминание по ID Telegram принимает только в input-виде.
            result.entities = await Promise.all(result.entities.map(async e => e.className === 'MessageEntityMentionName' ? new Api.InputMessageEntityMentionName({
                offset: e.offset,
                length: e.length,
                userId: await client.getInputEntity(e.userId)
            }) : e));
            return {...result, linkPreview: original.media?.className === 'MessageMediaWebPage'};
        }
        if (formattingOf(original.entities).length) {
            // Форматирование оригинала не должно пропасть молча.
            if (toMarkdown(original.message || '', original.entities) === null) throw new Error('Оформление сообщения (кастомные эмодзи, упоминания по ID и т.п.) не выражается Markdown: правьте через replace.');
            if (edit.format !== 'markdown') throw new Error('У сообщения есть оформление: передайте text на основе поля markdown из истории и format=markdown или правьте через replace.');
        }
        return {...edit, linkPreview: original.media?.className === 'MessageMediaWebPage'};
    }

    // В Избранном Telegram отдаёт собственные заметки с out=false.
    const ownMessage = (message, peerId) => message.out || peerId === senderAccountId;

    // Правка любого своего сообщения, в том числе старых записей в Избранном.
    app.post(prefix + '/messages/edit', route(async (req, res) => {
        let edit;
        const {entity, peerId, messageId, message: original} = await chatMessage(req, req.body, () => edit = editInput(req.body));
        if (!ownMessage(original, peerId)) throw new Error('Править можно только свои сообщения.');
        if (original.fwdFrom) throw new Error('Пересланные сообщения Telegram не правит: используйте /v1/messages/copy.');
        await editOutgoing(client, entity, messageId, await editFor(original, edit));
        audit({type: 'message.edited', actorId: actorOf(req), recipientId: peerId, result: (edit.replace ? 'replace-' : 'text-') + messageId});
        res.json({ok: true, chatId: peerId, messageId});
    }));
    const messageIdsOf = ids => {
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error('messageIds: от 1 до 100 ID сообщений.');
        return [...new Set(ids)].sort((a, b) => a - b);
    };

    // Свои сообщения среди запрошенных (в Избранном — любые), по возрастанию ID.
    async function ownMessages(entity, peerId, ids) {
        const found = (await client.getMessages(entity, {ids})).filter(m => m?.className === 'Message').sort((a, b) => a.id - b.id);
        const own = found.filter(m => m.out || peerId === senderAccountId);
        return {
            own,
            notFound: ids.filter(id => !found.some(m => m.id === id)),
            notOwn: found.filter(m => !own.includes(m)).map(m => m.id)
        };
    }

    const deletionPlan = ({entity, peerId}, input, target, execute) => ({
        input, target, execute, peerId, recipient: chatRecipient(input),
        recipientName: describePeer(entity).title, selectedChat: entity.className !== 'User'
    });

    // Удаление своих сообщений по ID; в Избранном — любых. Необратимо.
    app.post(prefix + '/messages/delete', deletionRoute('delete', 'messages.delete', async req => {
        const ids = messageIdsOf(req.body.messageIds);
        if (req.body.revoke !== undefined && typeof req.body.revoke !== 'boolean') throw new Error('revoke: true или false.');
        const chat = await chatPeer(req, req.body, 'messages.delete'), {entity, peerId} = chat;
        const {own, notFound, notOwn} = await ownMessages(entity, peerId, ids), deleted = own.map(m => m.id);
        const revoke = req.body.revoke !== false;
        return deletionPlan(chat, {chatId: req.body.chatId, messageIds: ids, revoke}, {messageIds: deleted, revoke}, async () => {
            if (deleted.length) {
                await client.deleteMessages(entity, deleted, {revoke});
                audit({type: 'messages.deleted', actorId: actorOf(req), recipientId: peerId, result: deleted.length + '-by-id'});
            }
            return {chatId: peerId, deleted, notFound, notOwn};
        });
    }));

    // Чат-корзина из ключа (у владельца — из запроса); проверяется до каких-либо действий.
    async function trashOf(req, peerId) {
        const trashId = req.principal && !req.principal.tokenless ? agents.active(req.principal.id)?.trashChatId : req.body.trashChatId;
        if (!trashId) throw new Error('Чат-корзина не задана: владелец выбирает её в настройках ключа.');
        if (!selection.includes(trashId)) throw Object.assign(new Error('Чат-корзина больше не выбран владельцем.'), {httpStatus: 403});
        if (trashId === peerId) throw new Error('Это и есть чат-корзина: удаляйте из неё через /v1/messages/delete.');
        if (!dialogs.has(trashId)) await loadGroups();
        const trash = dialogs.get(trashId);
        if (!trash) throw new Error('GROUP_NOT_FOUND_IN_LOADED_DIALOGS');
        return {trashId, trash};
    }

    // Пересылает сообщения в корзину и удаляет оригиналы, копии которых там появились.
    async function moveToTrash(req, {entity, peerId}, {trashId, trash}, own, source, guard = () => {}) {
        let sourceMessageId = null;
        if (source) {
            const chatTitle = peerId === senderAccountId ? 'Избранное' : entity.title || [entity.firstName, entity.lastName].filter(Boolean).join(' ') || entity.username || peerId;
            const who = req.principal ? 'агент ' + req.principal.name : 'владелец';
            const link = entity.className === 'Channel' ? ` · https://t.me/c/${entity.id}/${own[0].id}` : '';
            sourceMessageId = (await client.sendMessage(trash.inputEntity, {
                message: `🗑 Удалено из «${chatTitle}» (${peerId}) · ${own.length} сообщ. · ID ${own.map(m => m.id).join(', ')} · ${new Date().toLocaleString('ru-RU')} · ${who}${link}`,
                parseMode: false,
                linkPreview: false,
                silent: true
            })).id;
        }
        const sent = (await client.forwardMessages(trash.inputEntity, {messages: own.map(m => m.id), fromPeer: entity, silent: true})).flat();
        const moved = own.map((m, i) => ({from: m.id, to: sent[i]?.id ?? null}));
        const done = moved.filter(m => m.to).map(m => m.from);
        if (done.length) {
            guard();
            await client.deleteMessages(entity, done, {revoke: true});
        }
        audit({type: 'messages.trashed', actorId: actorOf(req), recipientId: peerId, result: done.length + '-to-' + trashId});
        return {sourceMessageId, moved};
    }

    const sourceFlag = body => {
        if (body.source !== undefined && typeof body.source !== 'boolean') throw new Error('source: true или false.');
        return body.source === true;
    };

    // Удаление с возвратом: пересылаем в чат-корзину из ключа, оригиналы удаляем только переслав.
    app.post(prefix + '/messages/trash', deletionRoute('trash', 'messages.trash', async req => {
        const ids = messageIdsOf(req.body.messageIds), source = sourceFlag(req.body);
        const chat = await chatPeer(req, req.body, 'messages.trash'), target = await trashOf(req, chat.peerId);
        const {own, notFound, notOwn} = await ownMessages(chat.entity, chat.peerId, ids);
        const {trashId} = target;
        return deletionPlan(chat, {chatId: req.body.chatId, messageIds: ids, source},
            {messageIds: own.map(m => m.id), trashId, source}, async guard => {
                const {sourceMessageId = null, moved = []} = own.length ? await moveToTrash(req, chat, target, own, source, guard) : {};
                return {chatId: chat.peerId, trashChatId: trashId, sourceMessageId, moved, notMoved: moved.filter(m => !m.to).map(m => m.from), notFound, notOwn};
            });
    }));

    // Копия своего сообщения без пометки «переслано» (с правкой текста или без) — так «правятся» пересланные.
    // Оригинал остаётся (original: keep) или уходит в чат-корзину (original: trash).
    app.post(prefix + '/messages/copy', deletionRoute('copy', 'messages.send', async req => {
        let edit, source;
        const mode = req.body.original ?? 'keep';
        const {entity, peerId, messageId, message: original} = await chatMessage(req, req.body, () => {
            edit = editInput(req.body, true);
            source = sourceFlag(req.body);
            if (!['keep', 'trash'].includes(mode)) throw new Error('original: keep (оставить) или trash (в корзину).');
            // Права на корзину — до того, как что-то будет отправлено.
            if (mode === 'trash' && req.principal) agents.authorize(req.principal, {operation: 'messages.trash', recipient: chatRecipient(req.body)});
        });
        if (!ownMessage(original, peerId)) throw new Error('Копировать можно только свои сообщения.');
        const target = mode === 'trash' ? await trashOf(req, peerId) : null;
        const prepared = edit && await editFor(original, edit);
        const topic = topicIdOf(original, !!entity.forum);
        const input = {chatId: req.body.chatId, messageId, original: mode, source, ...edit};
        if (edit?.replace) input.replace = edit.replace.map(({find, with: replacement}) => ({find, with: replacement}));
        return deletionPlan({entity, peerId}, input, {
            messageIds: [messageId], trashId: target?.trashId, source, topic,
            text: prepared?.text ?? original.message ?? '', editedAt: original.editDate ?? null
        }, async guard => {
            // dropAuthor: Telegram сам переносит любое вложение и оформление, но без «Переслано от».
            const [copy] = (await client.forwardMessages(entity, {
                messages: [messageId], fromPeer: entity, dropAuthor: true, silent: true, ...(topic > 1 ? {topMsgId: topic} : {})
            })).flat();
            if (!copy?.id) throw new Error('Telegram не создал копию: оригинал не тронут.');
            if (prepared) {
                try {
                    await editOutgoing(client, entity, copy.id, prepared);
                } catch (e) {
                    // MESSAGE_NOT_MODIFIED — не сбой: копия уже такая, как нужно.
                    // Иначе неисправленная копия не нужна: убираем её, оригинал на месте.
                    if (e.errorMessage !== 'MESSAGE_NOT_MODIFIED') {
                        await client.deleteMessages(entity, [copy.id], {revoke: true}).catch(err => logError('copy cleanup ' + copy.id, err));
                        throw e;
                    }
                }
            }
            audit({type: 'message.copied', actorId: actorOf(req), recipientId: peerId, result: messageId + '-to-' + copy.id});
            let result = {action: 'kept'};
            if (target) {
                try {
                    const {sourceMessageId, moved} = await moveToTrash(req, {entity, peerId}, target, [original], source, guard);
                    result = moved[0].to ? {action: 'trashed', trashChatId: target.trashId, trashMessageId: moved[0].to, sourceMessageId} : {action: 'kept', error: 'Оригинал не переслался в корзину и не удалён.'};
                } catch (e) {
                    logError('copy trash ' + messageId, e);
                    result = {action: 'kept', error: 'Копия создана, но оригинал не удалось унести в корзину: ' + describe(e)};
                }
            }
            return {chatId: peerId, messageId, copyId: copy.id, original: result};
        });
    }, body => body.original === 'trash'));
    app.post(prefix + '/messages/react', route(async (req, res) => {
        let reaction;
        const {entity, peerId, messageId} = await chatMessage(req, req.body, () => {
            reaction = reactionInput(req.body.reactions);
            if (req.body.big !== undefined && typeof req.body.big !== 'boolean') throw new Error('big: true или false.');
        });
        await client.invoke(new Api.messages.SendReaction({
            peer: await client.getInputEntity(entity),
            msgId: messageId,
            reaction,
            big: req.body.big === true,
            addToRecent: true
        }));
        audit({type: 'message.reacted', actorId: actorOf(req), recipientId: peerId, result: (reaction.length ? 'set-' : 'cleared-') + messageId});
        // Перечитываем, чтобы вернуть то, что Telegram действительно сохранил.
        const [after] = await client.getMessages(entity, {ids: [messageId]});
        res.json({chatId: peerId, messageId, reactions: reactionsOf(after?.reactions)});
    }));
    app.get(prefix + '/messages/reactions', route(async (req, res) => {
        const {peerId, messageId, message} = await chatMessage(req, req.query);
        res.json({chatId: peerId, messageId, reactions: reactionsOf(message.reactions)});
    }));
    app.post(prefix + '/messages/send', route(async (req, res) => {
        const item = await enqueueOutgoing(req.body);
        res.status(202).json(item);
    }));
    app.post(prefix + '/messages/batch', route(async (req, res) => {
        if (req.principal && checkManualSend(agents.active(req.principal.id)) === 'ask') {
            throw Object.assign(new Error('Запрашивайте подтверждение одним сообщением через /v1/messages/send.'), {httpStatus: 403});
        }
        if (!Array.isArray(req.body.messages) || !req.body.messages.length || req.body.messages.length > 100) throw new Error('Нужно от 1 до 100 сообщений.');
        // Проверяем весь запрос до того, как что-то попадёт в очередь.
        const keys = new Map();
        for (const input of req.body.messages) {
            const value = validateSend({
                    ...input,
                    idempotencyKey: req.principal ? req.principal.id + ':' + input.idempotencyKey : input.idempotencyKey
                }, Date.now(), validateStoredPhoto),
                previous = keys.get(value.idempotencyKey) || outgoing.find(r => r.idempotencyKey === value.idempotencyKey);
            if (previous && conflicts(previous, value, input)) throw new Error('Конфликт idempotencyKey в рассылке.');
            keys.set(value.idempotencyKey, value);
        }
        const messages = [];
        for (const input of req.body.messages) messages.push(await enqueueOutgoing(input));
        res.status(202).json({messages});
    }));
}

async function performActions(job, found, context = null) {
    if (!job.ruleId || !job.action || job.action.mode === 'none') return;
    const rule = rules.find(r => r.id === job.ruleId);
    if (!rule?.enabled || JSON.stringify(rule.action) !== JSON.stringify(job.action)) return;
    const verified = [];
    const ids = [...new Set(found.map(f => f.messages?.[0]?.id).filter(Boolean))];
    job.actionResults = [];
    if (!context) {
        const history = await collectHistory(job.groupId, {
            afterId: job.afterId,
            since: job.since,
            max: 50000,
            topicId: job.topicId
        });
        if (history.truncated) throw new Error('Недостаточно контекста для проверки действий.');
        context = history.messages;
    }
    for (const id of ids.slice(0, 200)) {
        try {
            const source = await sourceMessage(job.groupId, id);
            if (!job.topicId || source.record.topicId === job.topicId) verified.push(source.record);
        } catch (e) {
            job.actionResults.push({messageId: id, status: 'skipped', reason: String(e.message).slice(0, 200)});
        }
    }
    const candidates = actionCandidates({
        action: job.action,
        findings: found,
        messages: verified,
        afterId: job.afterId,
        since: job.since,
        selfId: senderAccountId
    });
    let contacts = 0;
    for (const m of candidates) {
        const key = `rule:${job.ruleId}:${job.groupId}:${m.id}`;
        const finding = found.find(f => f.messages?.[0]?.id === m.id);
        let review = {relevant: true, eligible: true, message: job.action.text};
        const worker = effectiveWorker(job) === 'agent' ? llm.defaultWorker : effectiveWorker(job);
        if (!['ollama', 'api'].includes(worker)) {
            job.actionResults.push({messageId: m.id, status: 'skipped', reason: 'Нет модели для проверки находки'});
            continue;
        }
        // Сбой проверки одной находки не валит задачу: иначе находки уже сохранены, а курсор не сдвинут — дубли.
        try {
            review = parseReview((await secureChat(llm, worker, reviewMessages({
                message: m,
                context,
                prompt: job.prompt,
                action: job.action,
                purpose: 'notification'
            }), {
                schema: REVIEW_SCHEMA,
                model: job.model,
                agentId: job.agentId,
                provenance: {groupIds: [job.groupId], unknown: false}
            })).text);
        } catch (e) {
            logError('review model', e);
            review = {
                relevant: false,
                eligible: false,
                reason: 'Проверяющая модель не ответила: ' + String(e.message).slice(0, 150)
            };
        }
        if (!review.relevant) {
            job.actionResults.push({
                messageId: m.id,
                status: 'skipped',
                reason: review.reason || 'Не подтверждено проверкой'
            });
            continue;
        }
        const metadata = {
            accountId: senderAccountId,
            source: 'rule', ...(job.agentId ? {originAgentId: job.agentId} : {}),
            ruleId: job.ruleId,
            jobId: job.id,
            action: job.action,
            sourceGroupId: job.groupId,
            sourceMessageId: m.id,
            sourceDate: m.date,
            sourceSenderId: m.senderId,
            sourceLink: m.link,
            reviewReason: String(review.reason || '').slice(0, 500)
        };
        if (job.action.mode === 'notify' && !outgoing.some(r => r.idempotencyKey === key)) {
            const text = `${job.action.text}\n${finding?.title || ''}\n${review.reason || finding?.summary || ''}\n\n${m.senderName || m.senderId}${m.senderUsername ? ' @' + m.senderUsername : ''} · ${new Date(m.date * 1000).toLocaleString('ru-RU')}\n${m.text.slice(0, 1000)}\n${m.link || ''}`.slice(0, 4096);
            const notification = outbox.enqueue({recipient: job.action.recipient, text, idempotencyKey: key}, metadata);
            job.actionResults.push({messageId: m.id, status: notification.status, outboxId: notification.id});
        }
        const contactKey = job.action.mode === 'notify' ? key + ':contact' : key;
        const wantsContact = job.action.mode !== 'notify' || !!job.action.contactText;
        if (!wantsContact || review.intent !== 'buyer' || finding?.importance !== 'high' || m.date * 1000 <= job.action.enabledAt || m.date * 1000 < Date.now() - 86400000) continue;
        if (outgoing.filter(r => r.source === 'rule' && modeOf(r) !== 'notify' && r.status !== 'cancelled' && r.createdAt > Date.now() - 86400000).length >= 20) {
            job.actionResults.push({messageId: m.id, status: 'skipped', reason: 'Лимит 20 автоконтактов за 24 часа'});
            continue;
        }
        if (contacts >= job.action.maxPerRun) {
            job.actionResults.push({messageId: m.id, status: 'skipped', reason: 'Лимит контактов за запуск'});
            continue;
        }
        if (outgoing.some(r => r.idempotencyKey === contactKey || (r.source === 'rule' && modeOf(r) !== 'notify' && r.sourceSenderId === m.senderId && r.status !== 'cancelled' && r.createdAt > Date.now() - job.action.cooldownHours * 3600000))) continue;
        let contactReview;
        try {
            contactReview = parseReview((await secureChat(llm, worker, reviewMessages({
                message: m, context, prompt: job.prompt, action: job.action, purpose: 'contact'
            }), {
                schema: REVIEW_SCHEMA, model: job.model, agentId: job.agentId,
                provenance: {groupIds: [job.groupId], unknown: false}
            })).text);
        } catch (e) {
            contactReview = {eligible: false, reason: 'Проверяющая модель не ответила: ' + String(e.message).slice(0, 150)};
        }
        if (!contactReview.eligible) {
            job.actionResults.push({messageId: m.id, status: 'skipped', reason: 'Автоконтакт: ' + (contactReview.reason || 'Не подтверждено проверкой')});
            continue;
        }
        const text = job.action.personalize ? contactReview.message : (job.action.contactText || job.action.text);
        if (typeof text !== 'string' || !text.trim() || text.length > 1500 || /https?:\/\//i.test(text) || (job.action.personalize && injectedContact(text))) {
            job.actionResults.push({messageId: m.id, status: 'skipped', reason: 'Некорректный текст первого контакта'});
            continue;
        }
        const mode = job.action.mode === 'reply' ? 'reply' : 'dm';
        const contact = outbox.enqueue({
            recipient: mode === 'dm' ? m.senderId : job.groupId, text, idempotencyKey: contactKey,
            topicId: mode === 'reply' ? (m.topicId || 0) : 0, replyToMessageId: mode === 'reply' ? m.id : 0
        }, {...metadata, deliveryMode: mode});
        contacts++;
        job.actionResults.push({messageId: m.id, status: contact.status, outboxId: contact.id});
    }
}

// ---- ИИ-исполнители ----
const effectiveWorker = job => job.worker === 'default' || !job.worker ? llm.defaultWorker : job.worker;
app.get('/api/llm', (req, res) => res.json(publicLlm(llm)));
app.post('/api/llm', route(async (req, res) => {
    llm = validateLlm(req.body, llm);
    save('llm.json', llm);
    audit({type: 'llm.changed', actorId: 'owner', result: 'ok'});
    res.json(publicLlm(llm));
}));
app.get('/api/llm/models', route(async (req, res) => {
    const worker = req.query.worker === 'api' ? 'api' : 'ollama';
    try {
        res.json({models: await listModels(llm, worker)});
    } catch (e) {
        logError('llm models ' + worker, e);
        res.status(502).json({error: worker === 'ollama' ? 'Ollama не отвечает по адресу ' + llm.ollama.baseUrl + '. Запущена ли она?' : 'Сервис не отдал список моделей: ' + String(e.message).slice(0, 120)});
    }
}));

// ---- Правила, задачи, находки ----
const httpError = (httpStatus, message) => Object.assign(new Error(message), {httpStatus});
// Агент не назначает исполнителя правила: это решает владелец.
const agentRuleUpdate = (rule, input) => validateRule({...input, agentId: rule.agentId}, selection, rule);

function updateRule(rule, updated, actor) {
    if (updated.agentId) agents.authorize({id: updated.agentId}, {operation: 'analysis.run', groupId: updated.groupId});
    rules[rules.indexOf(rule)] = updated;
    persistJobs();
    audit({type: 'rule.changed', actorId: actor, recipientId: updated.id, result: 'updated'});
    return updated;
}

function setRuleEnabled(rule, enabled, actor) {
    rule.enabled = enabled;
    if (rule.enabled && rule.action?.enabledAt) rule.action = {...rule.action, enabledAt: Date.now()};
    rule.nextRun = Date.now() + rule.intervalMinutes * 60000;
    persistJobs();
    audit({type: 'rule.changed', actorId: actor, recipientId: rule.id, result: rule.enabled ? 'enabled' : 'disabled'});
    return rule;
}

function runRule(rule) {
    const job = enqueueRule(rule, jobs);
    persistJobs();
    return {added: !!job};
}

function deleteRule(id, actor) {
    rules = rules.filter(r => r.id !== id);
    jobs = jobs.filter(j => j.ruleId !== id || j.status !== 'pending');
    persistJobs();
    audit({type: 'rule.changed', actorId: actor, recipientId: id, result: 'deleted'});
    return {ok: true};
}

// Любое изменение правил агентом — только предложение; владелец принимает его в «Безопасности».
function propose(req) {
    const target = proposalKind(req.path);
    if (!target) throw httpError(404, unknownMethod);
    const proposal = {
        id: randomUUID(),
        agentId: req.principal.id,
        path: req.path,
        kind: target.kind,
        input: req.body,
        status: 'pending',
        createdAt: Date.now()
    };
    if (target.kind === 'create') validateRule({...req.body, agentId: null}, selection);
    else {
        const rule = rules.find(r => r.id === target.ruleId);
        if (!rule || !agents.can(req.principal, {operation: 'rules.manage', groupId: rule.groupId})) throw httpError(404, 'Правило не найдено.');
        Object.assign(proposal, {ruleId: rule.id, ruleName: rule.name, ruleStamp: ruleStamp(rule)});
        if (target.kind === 'update') {
            proposal.changes = ruleChanges(rule, agentRuleUpdate(rule, req.body));
            if (!proposal.changes.length) throw httpError(400, 'Предложение ничего не меняет в правиле.');
        }
        if (target.kind === 'toggle') proposal.enable = !rule.enabled;
        if (target.kind === 'run') proposal.actionMode = rule.action?.mode || 'none';
    }
    agentState.proposals.push(proposal);
    persistAgents();
    audit({type: 'rule.proposed', actorId: req.principal.id, recipientId: proposal.id, result: 'pending'});
    return proposal;
}

// null — предложение ещё можно принять; иначе причина, почему только отклонить.
function staleReason(p) {
    if ((p.kind || proposalKind(p.path)?.kind) === 'create') return null;
    const rule = rules.find(r => r.id === (p.ruleId || proposalKind(p.path)?.ruleId));
    if (!rule) return 'Правило уже удалено.';
    if (!selection.includes(rule.groupId)) return 'Чат правила больше не выбран.';
    if (p.ruleStamp !== ruleStamp(rule)) return 'Правило изменилось после предложения.';
    return null;
}

app.use('/v1/rules', (req, res, next) => {
    if (req.method === 'GET') return next();
    try {
        res.status(202).json(propose(req));
    } catch (e) {
        res.status(e.httpStatus || 400).json({error: e.message});
    }
});
app.get('/v1/rules/proposals', (req, res) => res.json({proposals: agentState.proposals.filter(p => p.agentId === req.principal.id).slice(-100).reverse()}));
app.get('/v1/rules/proposals/:id', (req, res) => {
    const p = agentState.proposals.find(p => p.id === req.params.id && p.agentId === req.principal.id);
    if (!p) return res.status(404).json({error: 'Предложение не найдено.'});
    res.json(p);
});
app.get('/api/rule-proposals', (req, res) => res.json({
    proposals: agentState.proposals.map(p => ({
        ...p,
        agentName: agents.list().find(a => a.id === p.agentId)?.name || null,
        stale: p.status === 'pending' ? staleReason(p) : null
    }))
}));
app.post('/api/rule-proposals/:id/accept', route(async (req, res) => {
    const p = agentState.proposals.find(p => p.id === req.params.id && p.status === 'pending');
    if (!p) throw new Error('Предложение не найдено.');
    const stale = staleReason(p);
    if (stale) throw httpError(409, stale + ' Отклоните предложение.');
    const kind = p.kind || proposalKind(p.path)?.kind, rule = rules.find(r => r.id === p.ruleId);
    let result;
    if (kind === 'create') {
        result = validateRule({...p.input, agentId: null}, selection);
        rules.push(result);
        persistJobs();
        audit({type: 'rule.changed', actorId: 'owner', recipientId: result.id, result: 'accepted'});
    } else if (kind === 'update') result = updateRule(rule, agentRuleUpdate(rule, p.input), 'owner');
    else if (kind === 'toggle') result = setRuleEnabled(rule, p.enable, 'owner');
    else if (kind === 'run') result = runRule(rule);
    else if (kind === 'delete') result = deleteRule(rule.id, 'owner');
    else throw new Error('Неизвестное предложение.');
    Object.assign(p, {status: 'accepted', decidedAt: Date.now()}, kind === 'run' ? {result} : {});
    persistAgents();
    res.json(result);
}));
app.post('/api/jobs/:id/assign', route(async (req, res) => {
    const job = jobs.find(j => j.id === req.params.id);
    if (!job || job.status !== 'pending') throw new Error('Задача не ожидает назначения.');
    agents.authorize({id: req.body.agentId}, {operation: 'analysis.run', groupId: job.groupId});
    job.agentId = req.body.agentId;
    persistJobs();
    res.json(publicJob(job));
}));
const publicJob = j => {
    const {prompt, claimToken, ...rest} = j;
    return {...rest, effectiveWorker: effectiveWorker(j), groupTitle: dialogs.get(j.groupId)?.title || null};
};
app.get(['/api/rules', '/v1/rules'], (req, res) => res.json({
    rules: rules.filter(r => !req.principal || agents.can(req.principal, {
        operation: 'rules.manage',
        groupId: r.groupId
    })),
    jobs: jobs.filter(j => !req.principal || j.agentId === req.principal.id).slice(-100).reverse().map(publicJob),
    defaultWorker: llm.defaultWorker
}));
app.post(['/api/rules', '/v1/rules'], route(async (req, res) => {
    const rule = validateRule(req.body, selection);
    if (rule.agentId) agents.authorize({id: rule.agentId}, {operation: 'analysis.run', groupId: rule.groupId});
    rules.push(rule);
    persistJobs();
    audit({type: 'rule.changed', actorId: actorOf(req), recipientId: rule.id, result: 'created'});
    res.json(rule);
}));
app.post(['/api/rules/:id', '/v1/rules/:id'], route(async (req, res) => {
    const rule = rules.find(r => r.id === req.params.id);
    if (!rule) return res.sendStatus(404);
    res.json(updateRule(rule, validateRule(req.body, selection, rule), actorOf(req)));
}));
app.post(['/api/rules/:id/toggle', '/v1/rules/:id/toggle'], route(async (req, res) => {
    const rule = rules.find(r => r.id === req.params.id);
    if (!rule) return res.sendStatus(404);
    res.json(setRuleEnabled(rule, !rule.enabled, actorOf(req)));
}));
app.post(['/api/rules/:id/run', '/v1/rules/:id/run'], route(async (req, res) => {
    const rule = rules.find(r => r.id === req.params.id);
    if (!rule || !selection.includes(rule.groupId)) return res.sendStatus(404);
    res.json(runRule(rule));
}));
app.post(['/api/rules/:id/delete', '/v1/rules/:id/delete'], route(async (req, res) => res.json(deleteRule(req.params.id, actorOf(req)))));
app.post('/api/analyze', route(async (req, res) => {
    if (req.body.agentId) agents.authorize({id: req.body.agentId}, {
        operation: 'analysis.run',
        groupId: req.body.groupId
    });
    const job = adHocJob({...req.body, source: 'manual'}, selection);
    jobs.push(job);
    persistJobs();
    res.json(publicJob(job));
}));
app.post('/api/jobs/:id/cancel', route(async (req, res) => {
    const job = jobs.find(j => j.id === req.params.id);
    if (!job) return res.sendStatus(404);
    if (job.status === 'pending') {
        job.status = 'cancelled';
        job.completedAt = Date.now();
        persistJobs();
    }
    res.json(publicJob(job));
}));
function findingWithActions(finding) {
  const job=jobs.find(j=>j.id===finding.jobId);
  const id=finding.messages?.[0]?.id;
  const actions=(job?.actionResults||[]).filter(a=>a.messageId===id).map(a=>{
    const delivery=outgoing.find(o=>o.id===a.outboxId);
    return {...a,status:delivery?.status||a.status,mode:delivery?.deliveryMode||delivery?.action?.mode,reason:delivery?.error||a.reason};
  });
  return {...finding,actions,actionJobStatus:job?.status,hasAction:!!job?.action&&job.action.mode!=='none'};
}
app.get('/api/findings', (req, res) => res.json({findings: findings.slice(-300).reverse().map(findingWithActions)}));
app.post('/api/findings/:id/delete', route(async (req, res) => {
    findings = findings.filter(f => f.id !== req.params.id);
    persistFindings();
    audit({type: 'findings.deleted', actorId: 'owner', recipientId: req.params.id, result: 'ok'});
    res.json({ok: true});
}));
app.post('/api/findings/clear', route(async (req, res) => {
    audit({type: 'findings.deleted', actorId: 'owner', result: findings.length + '-all'});
    findings = [];
    persistFindings();
    res.json({ok: true});
}));

// ---- API для внешних ИИ-агентов ----
app.get('/v1/help', (req, res) => res.type('text/markdown; charset=utf-8').send(agentHelp(`http://${req.headers.host}`, {tokenlessAccess: agents.tokenlessEnabled()})));
app.get('/v1/groups', route(async (req, res) => {
    if (!dialogs.size) await loadGroups();
    res.json({
        groups: selectedGroups().filter(g => !req.principal || agents.can(req.principal, {
            operation: 'history.read',
            groupId: g.id
        }))
    });
}));
// Агенту: можно ли этим ключом читать найденный чат и писать в него.
app.get('/v1/resolve', route(async (req, res) => res.json({
    results: await resolveInputs(req.query.q, peer => ({
        canRead: agents.can(req.principal, {operation: 'history.read', groupId: peer.chatId}),
        canSend: [peer.chatId === senderAccountId ? 'me' : peer.chatId, peer.username].some(recipient => recipient && agents.can(req.principal, {operation: 'messages.send', recipient}))
    }), {phone: false})
})));
app.get('/v1/groups/:id/topics', route(async (req, res) => res.json(await getTopics(req.params.id, req.query))));
// Управление топиками. Права администратора в группе проверяет сам Telegram.
async function forumGroup(id) {
    const group = await allowedGroup(id, 'topics.manage');
    if (!group.entity?.forum) throw new Error('GROUP_HAS_NO_TOPICS');
    return group;
}

const topicsChanged = req => audit({type: 'topics.changed', actorId: req.principal.id, recipientId: req.params.id, result: 'ok'});
app.post('/v1/groups/:id/topics', route(async (req, res) => {
    const input = topicCreate(req.body), group = await forumGroup(req.params.id);
    const updates = await client.invoke(new Api.messages.CreateForumTopic({
        peer: group.inputEntity,
        title: input.title,
        randomId: generateRandomBigInt()
    }));
    // ID топика — это ID служебного сообщения о его создании.
    const id = updates.updates?.find(u => u.message?.action?.className === 'MessageActionTopicCreate')?.message.id;
    if (!id) throw new Error('TELEGRAM_RESPONSE_WITHOUT_TOPIC_ID');
    namesOf(req.params.id).set(id, input.title);
    topicsChanged(req);
    res.json({topic: {id, title: input.title}});
}));
app.post('/v1/groups/:id/topics/:topicId', route(async (req, res) => {
    const id = topicId(req.params.topicId), {pinned, ...edit} = topicEdit(req.body),
        group = await forumGroup(req.params.id);
    if (Object.keys(edit).length) await client.invoke(new Api.messages.EditForumTopic({peer: group.inputEntity, topicId: id, ...edit}));
    if (pinned !== undefined) await client.invoke(new Api.messages.UpdatePinnedForumTopic({peer: group.inputEntity, topicId: id, pinned}));
    if (edit.title) namesOf(req.params.id).set(id, edit.title);
    topicsChanged(req);
    res.json({ok: true});
}));
// В Telegram нет переноса между топиками: пересылаем в целевой топик с сохранением автора,
// оригиналы удаляем, только если переслались все.
app.post('/v1/groups/:id/topics/:topicId/move', deletionRoute('move', 'topics.manage', async req => {
    const target = topicId(req.params.topicId), {messageIds, deleteOriginals} = topicMove(req.body),
        group = await forumGroup(req.params.id);
    const found = (await client.getMessages(group.inputEntity, {ids: messageIds}))
        .filter(m => m?.className === 'Message' && topicIdOf(m, true) !== target).map(m => m.id).sort((a, b) => a - b);
    if (!found.length) throw new Error('Нет сообщений для переноса: не найдены, служебные или уже в этом топике.');
    const {id} = req.params;
    return {
        input: {messageIds, deleteOriginals}, params: {id, topicId: String(target)},
        groupId: id, peerId: id, recipient: id, recipientName: group.title, selectedChat: true,
        target: {messageIds: found, topic: target},
        execute: async (guard = () => {}) => {
            const sent = (await client.forwardMessages(group.inputEntity, {
                messages: found,
                fromPeer: group.inputEntity,
                silent: true,
                ...(target > 1 ? {topMsgId: target} : {})
            })).flat();
            const moved = found.map((from, i) => ({from, to: sent[i]?.id ?? null}));
            const deleted = deleteOriginals && moved.every(m => m.to);
            if (deleted) {
                guard();
                await client.deleteMessages(group.inputEntity, found, {revoke: true});
                audit({type: 'messages.deleted', actorId: req.principal.id, recipientId: id, result: found.length + '-moved'});
            }
            topicsChanged(req);
            return {moved, skipped: messageIds.filter(id => !found.includes(id)), deleted};
        }
    };
}, body => body.deleteOriginals === true));
app.get('/v1/groups/:id/messages', route(async (req, res) => res.json(await getMessages(req.params.id, req.query))));
app.get('/v1/groups/:id/messages/:msg/comments', route(async (req, res) => {
    res.json(await readComments({client, allowedGroup}, req.params.id, req.params.msg, req.query));
}));
app.post('/v1/groups/:id/messages/:msg/comments', route(async (req, res) => {
    const {input, metadata} = await prepareComment({client, allowedGroup}, req.params.id, req.params.msg, req.body);
    res.status(202).json(await enqueueOutgoing(input, metadata));
}));
app.get('/v1/groups/:id/messages/:msg/voice', route(async (req, res) => {
    await allowedGroup(req.params.id);
    const {bytes, mimeType, fileName} = await voiceReader.download(req.params.id, req.params.msg);
    res.set('Cache-Control', 'no-store').set('Content-Disposition', `attachment; filename="${fileName}"`).type(mimeType).send(bytes);
}));
app.post('/v1/groups/:id/messages/:msg/transcription', route(async (req, res) => {
    await allowedGroup(req.params.id);
    const result = await voiceReader.transcribe(req.params.id, req.params.msg);
    if (result.status === 'pending') res.set('Retry-After', '3');
    res.set('Cache-Control', 'no-store').status(result.status === 'pending' ? 202 : 200).json(result);
}));
app.get('/v1/groups/:id/messages/:msg/photo', route(async (req, res) => {
    const msgId = Number(req.params.msg);
    if (!Number.isSafeInteger(msgId) || msgId < 1) throw new Error('INVALID_MESSAGE_ID');
    const group = await allowedGroup(req.params.id);
    const [message] = await client.getMessages(group.inputEntity, {ids: [msgId]});
    const pick = mediaPhoto(message?.media);
    if (!pick) return res.status(404).json({error: 'В сообщении нет фото или превью.'});
    const image = await client.downloadMedia(message, pick.thumb ? {thumb: pick.thumb} : {});
    if (!image?.length) return res.status(404).json({error: 'Фото не скачалось.'});
    res.set('X-Photo-Variant', pick.full ? 'full' : 'thumb').type(imageType(image)).send(image);
}));
app.get('/v1/groups/:id/history', route(async (req, res) => {
    const p = historyParams(req.query);
    const {group, messages, truncated} = await collectHistory(req.params.id, p);
    res.json({
        group: {id: req.params.id, title: group.title, forum: !!group.entity?.forum}, messages, truncated,
        lastMessageId: messages.at(-1)?.id || p.afterId || null, order: 'oldest_first'
    });
}));
app.post('/v1/analyze', route(async (req, res) => {
    const job = adHocJob({...req.body, source: 'agent'}, selection);
    if (effectiveWorker(job) === 'agent') throw new Error('Для разбора внутри программы укажите worker: ollama или api.');
    job.agentId = req.principal.id;
    jobs.push(job);
    persistJobs();
    res.status(202).json(publicJob(job));
}));
app.get('/v1/jobs', (req, res) => {
    const all = req.query.status === 'all';
    res.json({
        jobs: jobs.filter(j => selection.includes(j.groupId) && j.agentId === req.principal.id &&
            agents.can(req.principal, {operation: 'analysis.run', groupId: j.groupId}) &&
            (all || (j.status === 'pending' && effectiveWorker(j) === 'agent'))).slice(-100).map(j => ({
            ...publicJob(j),
            prompt: j.prompt
        }))
    });
});
app.get('/v1/jobs/:id', (req, res) => {
    const job = jobs.find(j => j.id === req.params.id && selection.includes(j.groupId));
    if (!job) return res.sendStatus(404);
    res.json({...publicJob(job), prompt: job.prompt, findings: findings.filter(f => f.jobId === job.id)});
});
app.post('/v1/jobs/:id/claim', route(async (req, res) => {
    const job = jobs.find(j => j.id === req.params.id && selection.includes(j.groupId));
    if (!job) return res.sendStatus(404);
    if (job.status !== 'pending' || effectiveWorker(job) !== 'agent') return res.status(409).json({error: 'Job is not waiting for an external agent'});
    job.claimToken = randomUUID();
    job.status = 'running';
    job.claimedBy = typeof req.body?.agent === 'string' ? req.body.agent.slice(0, 80) : 'agent';
    job.startedAt = Date.now();
    persistJobs();
    res.json({...publicJob(job), prompt: job.prompt, claimToken: job.claimToken});
}));
app.post('/v1/jobs/:id/result', route(async (req, res) => {
    const job = jobs.find(j => j.id === req.params.id && selection.includes(j.groupId));
    if (!job) return res.sendStatus(404);
    if (!req.body.claimToken || req.body.claimToken !== job.claimToken || job.agentId !== req.principal.id || effectiveWorker(job) !== 'agent' || job.completing || !['pending', 'running'].includes(job.status)) return res.status(409).json({error: 'Job already completed'});
    if (typeof req.body.result !== 'string' || !req.body.result.trim() || req.body.result.length > 100000) return res.status(400).json({error: 'result must be a nonempty string, max 100000 characters'});
    const lastMessageId = Number(req.body.lastMessageId || 0);
    const added = agentFindings(job, dialogs.get(job.groupId), Array.isArray(req.body.findings) ? req.body.findings : []);
    job.result = req.body.result;
    job.status = 'running';
    job.findingsCount = added;
    if (Number.isSafeInteger(lastMessageId) && lastMessageId > 0) job.maxMessageId = lastMessageId;
    job.completing = true;
    persistJobs();
    // Действия могут идти минутами (история + проверка моделью) — агент не держит запрос, итог в GET /v1/jobs/{id}.
    res.status(202).json({ok: true, findings: added, status: job.status});
    try {
        await performActions(job, findings.filter(f => f.jobId === job.id));
        job.status = 'done';
    } catch (e) {
        logError('job ' + job.id, e);
        job.status = 'failed';
        job.error = String(e.message).slice(0, 300);
    } finally {
        job.completedAt = Date.now();
        advanceRule(job);
        delete job.completing;
        persistJobs();
    }
}));
app.get('/v1/findings', (req, res) => {
    const since = Number(req.query.since || 0);
    res.json({
        findings: findings.filter(f => selection.includes(f.groupId) && agents.can(req.principal, {
            operation: 'analysis.run',
            groupId: f.groupId
        }) && jobs.find(j => j.id === f.jobId)?.agentId === req.principal.id && f.createdAt >= since).slice(-300).reverse()
    });
});

function agentFindings(job, group, list) {
    const channelId = group?.entity?.className === 'Channel' ? group.entity.id.toString() : null;
    let added = 0;
    for (const f of list.slice(0, 200)) {
        if (!f || typeof f.title !== 'string' || !f.title.trim()) continue;
        const ids = (Array.isArray(f.messageIds) ? f.messageIds : []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0).slice(0, 50);
        findings.push({
            id: randomUUID(),
            jobId: job.id,
            ruleId: job.ruleId,
            ruleName: job.name,
            groupId: job.groupId,
            groupTitle: group?.title || null,
            createdAt: Date.now(),
            worker: 'agent',
            title: f.title.trim().slice(0, 200),
            summary: typeof f.summary === 'string' ? f.summary.trim().slice(0, 2000) : '',
            importance: ['high', 'medium', 'low'].includes(f.importance) ? f.importance : 'medium',
            messages: ids.map(id => ({id, link: channelId ? `https://t.me/c/${channelId}/${id}` : null}))
        });
        added++;
    }
    if (added) persistFindings();
    return added;
}

function advanceRule(job) {
    const rule = job.ruleId && rules.find(r => r.id === job.ruleId);
    if (!rule) return;
    rule.lastRunAt = Date.now();
    rule.lastError = job.status === 'failed' ? job.error : null;
    if (job.status === 'done' && job.maxMessageId) rule.lastMessageId = Math.max(rule.lastMessageId || 0, job.maxMessageId);
}

// ---- Локальный исполнитель: одна задача за раз ----
let working = false;
const AGENT_JOB_TIMEOUT_MS = 60 * 60 * 1000;

async function runJob(job) {
    const worker = effectiveWorker(job);
    job.status = 'running';
    job.startedAt = Date.now();
    job.progress = 'Собираем сообщения';
    job.model_used = job.model || (worker === 'ollama' ? llm.ollama.model : llm.api.model);
    persistJobs();
    try {
        if (job.agentId) agents.authorize({id: job.agentId}, {operation: 'analysis.run', groupId: job.groupId});
        const {group, messages, truncated} = await collectHistory(job.groupId, {
            afterId: job.afterId,
            since: job.since,
            max: 50000,
            topicId: job.topicId
        }, n => {
            job.progress = `Собрано сообщений: ${n}`;
        });
        job.messagesCount = messages.length;
        job.truncated = truncated;
        if (truncated) throw new Error('История превышает лимит 50000: уменьшите окно или выберите топик. Курсор не сдвинут, отправка не выполнялась.');
        job.maxMessageId = messages.at(-1)?.id || job.afterId || 0;
        const withText = messages.filter(m => m.text.trim());
        const found = [];
        if (withText.length) {
            const byId = new Map(messages.map(m => [m.id, m]));
            const chunks = chunkMessages(withText, chunkBudget(worker, llm.ollama.numCtx));
            for (const [i, chunk] of chunks.entries()) {
                job.progress = `Разбор ${i + 1} из ${chunks.length} (${worker === 'ollama' ? 'локальная модель' : 'API'})`;
                const reply = await secureChat(llm, worker, buildMessages({
                    prompt: job.prompt,
                    groupTitle: group.title,
                    lines: chunk.map(c => c.line)
                }), {
                    schema: FINDINGS_SCHEMA,
                    model: job.model,
                    agentId: job.agentId,
                    provenance: {groupIds: [job.groupId], unknown: false}
                });
                job.tokensIn = (job.tokensIn || 0) + reply.tokensIn;
                job.tokensOut = (job.tokensOut || 0) + reply.tokensOut;
                found.push(...parseFindings(reply.text, byId));
            }
        }
        const now = Date.now();
        for (const f of found) findings.push({
            id: randomUUID(),
            jobId: job.id,
            ruleId: job.ruleId,
            ruleName: job.name,
            groupId: job.groupId,
            groupTitle: group.title,
            createdAt: now,
            worker, ...f
        });
        if (found.length) persistFindings();
        job.findingsCount = found.length;
        job.result = messages.length ? findingsToText(found) : 'Новых сообщений нет.';
        job.progress = 'Проверяем находки и готовим уведомления';
        await performActions(job, found, messages);
        job.status = 'done';
    } catch (e) {
        logError('job ' + job.id, e);
        job.status = 'failed';
        job.error = /FLOOD|seconds/.test(String(e.errorMessage || '')) || e.seconds ? (fail(e), status.error) : String(e.message || e).slice(0, 300);
    } finally {
        delete job.progress;
        job.completedAt = Date.now();
        advanceRule(job);
        persistJobs();
    }
}

const worker = setInterval(async () => {
    if (working || status.phase !== 'connected' || Date.now() < cooldown) return;
    const job = jobs.find(j => j.status === 'pending' && effectiveWorker(j) !== 'agent' && selection.includes(j.groupId));
    if (!job) return;
    working = true;
    try {
        await runJob(job);
    } finally {
        working = false;
    }
}, 3000);
const reconnectWorker = setInterval(() => {
    if (status.phase === 'idle' && !busy && !deadline && read('session.json', '')) void restoreSession();
}, 60000);
const sendWorker = setInterval(() => {
    outbox.expireApprovals();
    if (status.phase === 'connected' && Date.now() >= cooldown) void outbox.tick();
}, 1000);
const scheduler = setInterval(() => {
    let changed = false;
    for (const rule of rules) if (rule.enabled && selection.includes(rule.groupId) && Date.now() >= rule.nextRun) {
        enqueueRule(rule, jobs);
        rule.nextRun = Date.now() + rule.intervalMinutes * 60000;
        changed = true;
    }
    // Агент взял задачу и пропал: без этого правило больше никогда не запустится (enqueueRule ждёт завершения).
    for (const job of jobs) if (job.status === 'running' && job.claimedBy && !job.completing && Date.now() - job.startedAt > AGENT_JOB_TIMEOUT_MS) {
        job.status = 'failed';
        job.error = 'Агент не вернул результат за час.';
        job.completedAt = Date.now();
        advanceRule(job);
        changed = true;
    }
    if (changed) persistJobs();
}, 10000);
app.use('/v1', (req, res) => res.status(404).json({error: unknownMethod}));
app.use(express.static(path.join(root, 'public')));
app.use((err, req, res, next) => res.status(400).json({error: 'Некорректный запрос.'}));
const server = app.listen(port, '127.0.0.1', () => {
    console.log(`AIANT Monitor: ${origins[0]}`);
    void restoreSession();
});
timer = setInterval(() => void tick(), 5000);

async function stop() {
    clearInterval(timer);
    clearInterval(scheduler);
    clearInterval(worker);
    clearInterval(sendWorker);
    clearInterval(reconnectWorker);
    clearInterval(contentTimer);
    vkService.stop();
    instagramService.stop();
    youtubeService.stop();
    deadline = 0;
    server.close();
    if (client) await client.disconnect();
    process.exit(0);
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
