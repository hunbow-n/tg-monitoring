import express from 'express';
import { clientOptions } from './telegram-options.mjs';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import QRCode from 'qrcode';
import { messageRecord, topicIdOf, pageParams, historyParams } from './telegram-data.mjs';
import { validateRule, enqueueRule, adHocJob, trimJobs } from './jobs.mjs';
import { mergeLlm, publicLlm, validateLlm, listModels, chat } from './llm.mjs';
import { FINDINGS_SCHEMA, chunkMessages, chunkBudget, buildMessages, parseFindings, findingsToText } from './analysis.mjs';
import { agentHelp } from './agent-help.mjs';
import { timingSafeEqual, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
// .env читаем сами: без зависимостей и без флагов запуска, чтобы работало и на Node 20.
function loadEnvFile(file) {
  let text; try { text = readFileSync(file, 'utf8'); } catch { return; }
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim(), value = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnvFile(path.join(root, '.env'));
const dir = process.env.MONITOR_PRIVATE_DIR || path.join(root, 'private');
mkdirSync(dir, { recursive: true, mode: 0o700 });
chmodSync(dir, 0o700);
const read = (name, fallback) => { try { return JSON.parse(readFileSync(path.join(dir, name), 'utf8')); } catch (e) { if(e.code === 'ENOENT') return fallback; throw e; } };
function save(name, value) { const p = path.join(dir, name); writeFileSync(p + '.tmp', JSON.stringify(value), {mode:0o600}); renameSync(p + '.tmp', p); chmodSync(p, 0o600); }
// Реквизиты приложения: сначала .env, иначе то, что ввели в интерфейсе.
function envCredentials() {
  const apiId = Number(process.env.TELEGRAM_API_ID || 0), apiHash = (process.env.TELEGRAM_API_HASH || '').trim();
  return Number.isSafeInteger(apiId) && apiId > 0 && /^[a-fA-F0-9]{32}$/.test(apiHash) ? { apiId, apiHash } : null;
}
const fromEnv = envCredentials();
const credentials = fromEnv || read('credentials.json', {});
let client, dialogs = new Map(), busy = false, deadline = 0, timer, cooldown = 0;
let status = { phase:'idle', error:'', qr:null, user:null };
let selection = read('selection.json', []);
let rules = read('rules.json', []), jobs = read('jobs.json', []), findings = read('findings.json', []);
let llm = mergeLlm(read('llm.json', {}));
let agentKey = read('agent-key.json', '');
const topicNames = new Map();
// Прерванные падением процесса локальные задачи возвращаем в очередь.
for (const j of jobs) if (j.status === 'running' && !j.claimedBy) { j.status = 'pending'; delete j.progress; }
const persistJobs = () => { jobs = trimJobs(jobs); save('rules.json', rules); save('jobs.json', jobs); };
const persistFindings = () => { findings = findings.slice(-2000); save('findings.json', findings); };
const token = randomBytes(32).toString('hex');
const port = Number(process.env.PORT || 7373);
const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
const origins = hosts.map(h => 'http://' + h);
const origin = origins[0];
const app = express();
app.use((req,res,next) => {
  res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'"});
  if(!hosts.includes(req.headers.host)) return res.sendStatus(403);
  if(req.headers.origin && !origins.includes(req.headers.origin)) return res.sendStatus(403);
  if(req.headers['sec-fetch-site'] === 'cross-site') return res.sendStatus(403);
  if(req.path.startsWith('/v1/') && req.path !== '/v1/help') {
    const supplied = Buffer.from((req.headers.authorization || '').replace(/^Bearer /, ''));
    const expected = Buffer.from(agentKey);
    if(!expected.length || supplied.length !== expected.length || !timingSafeEqual(supplied,expected)) return res.status(401).json({error:'Bearer token required. See GET /v1/help'});
  }
  if(req.path.startsWith('/api/') && req.method !== 'GET' && req.headers['x-monitor-token'] !== token) return res.sendStatus(403);
  next();
});
app.use(express.json({limit:'1mb'}));
const route = fn => async (req,res) => { try { await fn(req,res); } catch(e) { const message = describe(e); if(!res.headersSent) res.status(e.httpStatus || 400).json({error:message}); } };
// Ошибки валидации (русский текст) отдаём как есть, ошибки Telegram — через fail().
function describe(e) {
  if (/[а-яё]/i.test(e.message || '') && !e.errorMessage) return e.message;
  if (e.seconds || e.errorMessage === 'PASSWORD_HASH_INVALID') { fail(e); return status.error; }
  return errorText(e);
}
function fail(e) {
  const seconds = Number(e.seconds || 0);
  if(seconds) cooldown = Date.now()+seconds*1000;
  status.error = seconds ? `Telegram просит подождать ${seconds} секунд. Повторные запросы приостановлены.` : (e.errorMessage === 'PASSWORD_HASH_INVALID' ? 'Неверный пароль 2FA. Повторите ввод.' : errorText(e));
}
const errorText = e => 'Не удалось выполнить запрос. Проверьте сеть и статус сессии. Код: ' + String(e.errorMessage || e.code || e.message || 'UNKNOWN').replace(/[^A-Za-z0-9_ .:-]/g,'').slice(0,120);
async function connect() {
  if(Date.now()<cooldown) throw new Error('FLOOD_WAIT_ACTIVE');
  if(!credentials.apiId || !credentials.apiHash) throw new Error('API_CREDENTIALS_MISSING');
  if(!client) { client = new TelegramClient(new StringSession(read('session.json','')), credentials.apiId, credentials.apiHash, clientOptions); client.setLogLevel('none'); client.addEventHandler(update=>{if(update instanceof Api.UpdateLoginToken) void tick();}); }
  if(!client.connected) await client.connect();
}
async function authorized(user) {
  save('session.json',client.session.save());
  status = {phase:'connected', error:'', qr:null,user:user.firstName || user.username || 'Аккаунт подключён', connectedAt:Date.now()};
  deadline = 0;
  // Сразу подтягиваем группы: интерфейсу и правилам нужны названия выбранных источников.
  try { await loadGroups(); } catch(e) { fail(e); }
}
async function tick() {
  if(busy || !deadline) return;
  if(Date.now()>deadline) {deadline=0; status.phase='idle';status.qr=null;status.error='Время QR-входа истекло. Новый вход запускается только кнопкой.';return;}
  busy=true;
  try {
    let result=await client.invoke(new Api.auth.ExportLoginToken({apiId:credentials.apiId,apiHash:credentials.apiHash,exceptIds:[]}));
    if(result instanceof Api.auth.LoginTokenMigrateTo) { await client._switchDC(result.dcId); result=await client.invoke(new Api.auth.ImportLoginToken({token:result.token})); }
    if(!deadline) return;
    if(result instanceof Api.auth.LoginTokenSuccess) await authorized(result.authorization.user);
    else if(result instanceof Api.auth.LoginToken) {status.qr=await QRCode.toDataURL('tg://login?token='+result.token.toString('base64url'),{width:280,margin:2});status.phase='qr';}
    else throw new Error('UNEXPECTED_LOGIN_RESPONSE');
  } catch(e) {deadline=0;status.qr=null;if(e.errorMessage==='SESSION_PASSWORD_NEEDED') {status.phase='password';status.error='';}else {status.phase='idle';fail(e);}}
  finally {busy=false;}
}
// Восстановление уже сохранённой сессии. Никогда не запускает QR и не запрашивает коды.
async function restoreSession() {
  if(busy || status.phase==='connected' || !credentials.apiHash || !read('session.json','')) return;
  busy=true; status.phase='connecting';
  try { await connect(); if(await client.checkAuthorization()) await authorized(await client.getMe()); else {status.phase='idle';status.error='Сохранённая сессия больше не действует. Подключите Telegram заново.';} }
  catch(e) { status.phase='idle'; fail(e); }
  finally { busy=false; }
}
app.get('/api/status', (req,res)=>res.json({...status, token, configured:!!credentials.apiHash, credentialsFromEnv:!!fromEnv, selection, selectedGroups:selectedGroups(), cooldownUntil:cooldown}));
app.post('/api/config', route(async(req,res)=>{
  if(fromEnv) return res.status(409).json({error:'Реквизиты заданы в файле .env. Измените их там и перезапустите программу.'});
  const apiId=Number(req.body.apiId), apiHash=req.body.apiHash;
  if(!Number.isSafeInteger(apiId)||apiId<=0||typeof apiHash!=='string'||!/^[a-fA-F0-9]{32}$/.test(apiHash)) return res.status(400).json({error:'Нужны числовой api_id и api_hash из 32 шестнадцатеричных символов.'});
  if(busy||deadline||status.phase==='password'||status.phase==='connected'||read('session.json','')) return res.status(409).json({error:'Нельзя менять приложение во время входа или при сохранённой сессии. Для другого аккаунта используйте отдельную копию программы без папки private.'});
  if(client) {await client.disconnect();client=undefined;}
  Object.assign(credentials,{apiId,apiHash});save('credentials.json',credentials);status.error='';res.json({ok:true});
}));
app.post('/api/connect', route(async(req,res)=>{
  if(busy || deadline || status.phase==='password') return res.status(409).json({error:'Подключение уже выполняется.'});
  busy=true; status.error='';status.phase='connecting';
  res.json({ok:true});
  try {await connect();if(await client.checkAuthorization()) await authorized(await client.getMe());else {deadline=Date.now()+120000;status.phase='qr';}}
  catch(e) {status.phase='idle';fail(e);} finally {busy=false;}
  await tick();
}));
app.post('/api/cancel',route(async(req,res)=>{if(busy) return res.status(409).json({error:'Дождитесь завершения текущего запроса.'});deadline=0;status.qr=null;if(status.phase!=='connected') status.phase='idle';res.json({ok:true});}));
app.post('/api/password',route(async(req,res)=>{
  if(status.phase!=='password'||busy) return res.status(409).json({error:'Пароль сейчас не ожидается.'});
  if(typeof req.body.password!=='string'||!req.body.password) return res.status(400).json({error:'Введите пароль.'});
  busy=true;
  try { const user=await client.signInWithPassword(credentials,{password:async()=>req.body.password,onError:async(e)=>{throw e;}});await authorized(user);res.json({ok:true}); }
  finally {req.body.password='';busy=false;}
}));
app.get('/api/groups',route(async(req,res)=>{
  await loadGroups();
  res.json({groups:[...dialogs].map(([id,d])=>({id,title:d.title,forum:!!d.entity?.forum,kind:d.entity?.broadcast?'channel':'group'})),limited:dialogsLimited});
}));
app.post('/api/selection',route(async(req,res)=>{
  if(!Array.isArray(req.body.ids)||req.body.ids.some(id=>!dialogs.has(id))) return res.status(400).json({error:'Выберите группы из загруженного списка.'});
  selection=[...new Set(req.body.ids)];save('selection.json',selection);res.json({ok:true});
}));
let dialogsLimited=false;
function selectedGroups() {
  return selection.map(id=>{const d=dialogs.get(id);return {id,title:d?.title||null,forum:!!d?.entity?.forum,kind:d?.entity?.broadcast?'channel':'group'};});
}
async function loadGroups() {
  if(status.phase!=='connected') throw Object.assign(new Error('ACCOUNT_NOT_CONNECTED'),{httpStatus:401});
  if(Date.now()<cooldown) throw new Error('FLOOD_WAIT_ACTIVE');
  const list=await client.getDialogs({limit:500});
  dialogsLimited=list.length>=500;
  dialogs=new Map(list.filter(d=>d.isGroup || d.isChannel).map(d=>[d.id.toString(),d]));
}
async function allowedGroup(id) {
  if(!selection.includes(id)) throw Object.assign(new Error('GROUP_NOT_ALLOWED'),{httpStatus:403});
  if(status.phase!=='connected') throw Object.assign(new Error('ACCOUNT_NOT_CONNECTED'),{httpStatus:401});
  if(Date.now()<cooldown) throw new Error('FLOOD_WAIT_ACTIVE');
  if(!dialogs.has(id)) await loadGroups();
  if(!dialogs.has(id)) throw new Error('GROUP_NOT_FOUND_IN_LOADED_DIALOGS');
  return dialogs.get(id);
}
async function getTopics(id, query={}) {
  const group=await allowedGroup(id);
  if(!group.entity?.forum) return {topics:[],hasMore:false};
  const offsetTopic=Number(query.offsetTopic||0),offsetId=Number(query.offsetId||0),offsetDate=Number(query.offsetDate||0);
  if([offsetTopic,offsetId,offsetDate].some(n=>!Number.isSafeInteger(n)||n<0)) throw new Error('INVALID_TOPIC_CURSOR');
  const result=await client.invoke(new Api.messages.GetForumTopics({peer:group.inputEntity,offsetDate,offsetId,offsetTopic,limit:100}));
  const topics=(result.topics||[]).filter(t=>t.title).map(t=>({id:t.id,title:t.title,closed:!!t.closed,date:t.date,topMessage:t.topMessage}));
  const names=topicNames.get(id)||new Map(); topics.forEach(t=>names.set(t.id,t.title));topicNames.set(id,names);
  const last=topics.at(-1), lastMessage=result.messages?.find(m=>m.id===last?.topMessage);
  return {topics,hasMore:topics.length===100,next:topics.length===100?{offsetTopic:last.id,offsetId:last.topMessage,offsetDate:result.orderByCreateDate?last.date:(lastMessage?.date||last.date)}:null};
}
// Одна страница истории (новые → старые). Для «Общей» (id 1) у Telegram нет отдельной ветки:
// читаем всю группу и фильтруем по топику сами.
async function fetchPage(id, group, {limit, before, topicId}) {
  const forum=!!group.entity?.forum;
  if(topicId&&!forum) throw new Error('GROUP_HAS_NO_TOPICS');
  const thread=topicId&&topicId!==1?{replyTo:topicId}:{};
  const raw=await client.getMessages(group.inputEntity,{limit,offsetId:before,...thread});
  const names=topicNames.get(id)||new Map();
  const missing=[...new Set(raw.map(m=>topicIdOf(m,forum)).filter(t=>t&&t!==1&&!names.has(t)))];
  if(missing.length) {
    const result=await client.invoke(new Api.messages.GetForumTopicsByID({peer:group.inputEntity,topics:missing}));
    for(const t of result.topics||[]) if(t.title) names.set(t.id,t.title);
    topicNames.set(id,names);
  }
  const records=raw.filter(m=>m.className==='Message').map(m=>messageRecord(m,group,names));
  return {records:topicId===1?records.filter(r=>r.topicId===1):records,rawCount:raw.length,lastId:raw.at(-1)?.id||0,oldestDate:raw.at(-1)?.date||0};
}
async function getMessages(id,query={}) {
  const group=await allowedGroup(id),p=pageParams(query);
  const page=await fetchPage(id,group,{limit:p.limit,before:p.before,topicId:p.topicId});
  const more=page.rawCount===p.limit;
  return {messages:page.records,nextBefore:more?page.lastId:null,hasMore:more,scope:'accessible_history',order:'newest_first'};
}
// Вся история после afterId и/или после момента since, от старых к новым. Страницы по 100
// с паузой, чтобы не упираться в лимиты Telegram.
async function collectHistory(id,{afterId=0,since=0,max=500,topicId=0},onProgress) {
  const group=await allowedGroup(id);
  const out=[];let before=0,truncated=false,done=false;
  while(!done) {
    const page=await fetchPage(id,group,{limit:100,before,topicId});
    for(const r of page.records) {
      if(r.id<=afterId||(since&&r.date<since)) {done=true;break;}
      out.push(r);
      if(out.length>=max) {truncated=true;done=true;break;}
    }
    if(page.rawCount<100||!page.lastId||(afterId&&page.lastId<=afterId)||(since&&page.oldestDate<since)) done=true;
    if(!done) {before=page.lastId;onProgress?.(out.length);await sleep(700);}
  }
  return {group,messages:out.reverse(),truncated};
}
app.get('/api/messages/:id',route(async(req,res)=>res.json(await getMessages(req.params.id,req.query))));
app.get('/api/topics/:id',route(async(req,res)=>res.json(await getTopics(req.params.id,req.query))));

// ---- ИИ-исполнители ----
const effectiveWorker = job => job.worker==='default'||!job.worker ? llm.defaultWorker : job.worker;
app.get('/api/llm',(req,res)=>res.json(publicLlm(llm)));
app.post('/api/llm',route(async(req,res)=>{llm=validateLlm(req.body,llm);save('llm.json',llm);res.json(publicLlm(llm));}));
app.get('/api/llm/models',route(async(req,res)=>{
  const worker=req.query.worker==='api'?'api':'ollama';
  try { res.json({models:await listModels(llm,worker)}); }
  catch(e) { res.status(502).json({error:worker==='ollama'?'Ollama не отвечает по адресу '+llm.ollama.baseUrl+'. Запущена ли она?':'Сервис не отдал список моделей: '+String(e.message).slice(0,120)}); }
}));

// ---- Правила, задачи, находки ----
const publicJob = j => { const {prompt,...rest}=j; return {...rest,effectiveWorker:effectiveWorker(j),groupTitle:dialogs.get(j.groupId)?.title||null}; };
app.get('/api/rules',(req,res)=>res.json({rules,jobs:jobs.slice(-100).reverse().map(publicJob),defaultWorker:llm.defaultWorker,agentApiEnabled:!!agentKey}));
app.post('/api/rules',route(async(req,res)=>{const rule=validateRule(req.body,selection);rules.push(rule);persistJobs();res.json(rule);}));
app.post('/api/rules/:id',route(async(req,res)=>{
  const i=rules.findIndex(r=>r.id===req.params.id);if(i<0) return res.sendStatus(404);
  rules[i]=validateRule(req.body,selection,rules[i]);persistJobs();res.json(rules[i]);
}));
app.post('/api/rules/:id/toggle',route(async(req,res)=>{const rule=rules.find(r=>r.id===req.params.id);if(!rule) return res.sendStatus(404);rule.enabled=!rule.enabled;rule.nextRun=Date.now()+rule.intervalMinutes*60000;persistJobs();res.json(rule);}));
app.post('/api/rules/:id/run',route(async(req,res)=>{const rule=rules.find(r=>r.id===req.params.id);if(!rule||!selection.includes(rule.groupId)) return res.sendStatus(404);const job=enqueueRule(rule,jobs);persistJobs();res.json({added:!!job});}));
app.post('/api/rules/:id/delete',route(async(req,res)=>{rules=rules.filter(r=>r.id!==req.params.id);jobs=jobs.filter(j=>j.ruleId!==req.params.id||!['pending'].includes(j.status));persistJobs();res.json({ok:true});}));
app.post('/api/analyze',route(async(req,res)=>{const job=adHocJob({...req.body,source:'manual'},selection);jobs.push(job);persistJobs();res.json(publicJob(job));}));
app.post('/api/jobs/:id/cancel',route(async(req,res)=>{const job=jobs.find(j=>j.id===req.params.id);if(!job) return res.sendStatus(404);if(job.status==='pending'){job.status='cancelled';job.completedAt=Date.now();persistJobs();}res.json(publicJob(job));}));
app.get('/api/findings',(req,res)=>res.json({findings:findings.slice(-300).reverse()}));
app.post('/api/findings/:id/delete',route(async(req,res)=>{findings=findings.filter(f=>f.id!==req.params.id);persistFindings();res.json({ok:true});}));
app.post('/api/findings/clear',route(async(req,res)=>{findings=[];persistFindings();res.json({ok:true});}));
app.post('/api/agent-key',route(async(req,res)=>{agentKey=randomBytes(32).toString('hex');save('agent-key.json',agentKey);res.json({key:agentKey});}));
app.post('/api/agent-key/reveal',route(async(req,res)=>res.json({key:agentKey||null})));
app.post('/api/agent-key/revoke',route(async(req,res)=>{agentKey='';save('agent-key.json','');res.json({ok:true});}));

// ---- API для внешних ИИ-агентов ----
app.get('/v1/help',(req,res)=>res.type('text/markdown; charset=utf-8').send(agentHelp(`http://${req.headers.host}`)));
app.get('/v1/groups',route(async(req,res)=>{if(!dialogs.size) await loadGroups();res.json({groups:selectedGroups()});}));
app.get('/v1/groups/:id/topics',route(async(req,res)=>res.json(await getTopics(req.params.id,req.query))));
app.get('/v1/groups/:id/messages',route(async(req,res)=>res.json(await getMessages(req.params.id,req.query))));
app.get('/v1/groups/:id/history',route(async(req,res)=>{
  const p=historyParams(req.query);
  const {group,messages,truncated}=await collectHistory(req.params.id,p);
  res.json({group:{id:req.params.id,title:group.title,forum:!!group.entity?.forum},messages,truncated,
    lastMessageId:messages.at(-1)?.id||p.afterId||null,order:'oldest_first'});
}));
app.post('/v1/analyze',route(async(req,res)=>{const job=adHocJob({...req.body,source:'agent'},selection);if(effectiveWorker(job)==='agent') throw new Error('Для разбора внутри программы укажите worker: ollama или api.');jobs.push(job);persistJobs();res.status(202).json(publicJob(job));}));
app.get('/v1/jobs',(req,res)=>{
  const all=req.query.status==='all';
  res.json({jobs:jobs.filter(j=>selection.includes(j.groupId)&&(all||(j.status==='pending'&&effectiveWorker(j)==='agent'))).slice(-100).map(j=>({...publicJob(j),prompt:j.prompt}))});
});
app.get('/v1/jobs/:id',(req,res)=>{const job=jobs.find(j=>j.id===req.params.id&&selection.includes(j.groupId));if(!job) return res.sendStatus(404);res.json({...publicJob(job),prompt:job.prompt,findings:findings.filter(f=>f.jobId===job.id)});});
app.post('/v1/jobs/:id/claim',route(async(req,res)=>{
  const job=jobs.find(j=>j.id===req.params.id&&selection.includes(j.groupId));
  if(!job) return res.sendStatus(404);
  if(job.status!=='pending'||effectiveWorker(job)!=='agent') return res.status(409).json({error:'Job is not waiting for an external agent'});
  job.status='running';job.claimedBy=typeof req.body?.agent==='string'?req.body.agent.slice(0,80):'agent';job.startedAt=Date.now();persistJobs();
  res.json({...publicJob(job),prompt:job.prompt});
}));
app.post('/v1/jobs/:id/result',route(async(req,res)=>{
  const job=jobs.find(j=>j.id===req.params.id&&selection.includes(j.groupId));
  if(!job)return res.sendStatus(404);
  if(!['pending','running'].includes(job.status))return res.status(409).json({error:'Job already completed'});
  if(typeof req.body.result!=='string'||!req.body.result.trim()||req.body.result.length>100000)return res.status(400).json({error:'result must be a nonempty string, max 100000 characters'});
  const lastMessageId=Number(req.body.lastMessageId||0);
  const group=dialogs.get(job.groupId);
  const added=agentFindings(job,group,Array.isArray(req.body.findings)?req.body.findings:[]);
  job.result=req.body.result;job.status='done';job.completedAt=Date.now();job.findingsCount=added;
  if(Number.isSafeInteger(lastMessageId)&&lastMessageId>0) job.maxMessageId=lastMessageId;
  advanceRule(job);
  persistJobs();res.json({ok:true,findings:added});
}));
app.get('/v1/findings',(req,res)=>{
  const since=Number(req.query.since||0);
  res.json({findings:findings.filter(f=>selection.includes(f.groupId)&&f.createdAt>=since).slice(-300).reverse()});
});
function agentFindings(job,group,list) {
  const channelId=group?.entity?.className==='Channel'?group.entity.id.toString():null;
  let added=0;
  for(const f of list.slice(0,200)) {
    if(!f||typeof f.title!=='string'||!f.title.trim()) continue;
    const ids=(Array.isArray(f.messageIds)?f.messageIds:[]).map(Number).filter(n=>Number.isSafeInteger(n)&&n>0).slice(0,50);
    findings.push({id:randomUUID(),jobId:job.id,ruleId:job.ruleId,ruleName:job.name,groupId:job.groupId,groupTitle:group?.title||null,
      createdAt:Date.now(),worker:'agent',title:f.title.trim().slice(0,200),summary:typeof f.summary==='string'?f.summary.trim().slice(0,2000):'',
      importance:['high','medium','low'].includes(f.importance)?f.importance:'medium',
      messages:ids.map(id=>({id,link:channelId?`https://t.me/c/${channelId}/${id}`:null}))});
    added++;
  }
  if(added) persistFindings();
  return added;
}
function advanceRule(job) {
  const rule=job.ruleId&&rules.find(r=>r.id===job.ruleId);
  if(!rule) return;
  rule.lastRunAt=Date.now();rule.lastError=job.status==='failed'?job.error:null;
  if(job.status==='done'&&job.maxMessageId) rule.lastMessageId=Math.max(rule.lastMessageId||0,job.maxMessageId);
}

// ---- Локальный исполнитель: одна задача за раз ----
let working=false;
async function runJob(job) {
  const worker=effectiveWorker(job);
  job.status='running';job.startedAt=Date.now();job.progress='Собираем сообщения';job.worker_used=worker;job.model_used=job.model||(worker==='ollama'?llm.ollama.model:llm.api.model);persistJobs();
  try {
    const {group,messages,truncated}=await collectHistory(job.groupId,{afterId:job.afterId,since:job.since,max:1500,topicId:job.topicId},n=>{job.progress=`Собрано сообщений: ${n}`;});
    job.messagesCount=messages.length;job.truncated=truncated;
    job.maxMessageId=messages.at(-1)?.id||job.afterId||0;
    const withText=messages.filter(m=>m.text.trim());
    const found=[];
    if(withText.length) {
      const byId=new Map(messages.map(m=>[m.id,m]));
      const chunks=chunkMessages(withText,chunkBudget(worker,llm.ollama.numCtx));
      for(const [i,chunk] of chunks.entries()) {
        job.progress=`Разбор ${i+1} из ${chunks.length} (${worker==='ollama'?'локальная модель':'API'})`;
        const reply=await chat(llm,worker,buildMessages({prompt:job.prompt,groupTitle:group.title,lines:chunk.map(c=>c.line)}),{schema:FINDINGS_SCHEMA,model:job.model});
        job.tokensIn=(job.tokensIn||0)+reply.tokensIn;job.tokensOut=(job.tokensOut||0)+reply.tokensOut;
        found.push(...parseFindings(reply.text,byId));
      }
    }
    const now=Date.now();
    for(const f of found) findings.push({id:randomUUID(),jobId:job.id,ruleId:job.ruleId,ruleName:job.name,groupId:job.groupId,groupTitle:group.title,createdAt:now,worker,...f});
    if(found.length) persistFindings();
    job.findingsCount=found.length;
    job.result=messages.length?findingsToText(found):'Новых сообщений нет.';
    job.status='done';
  } catch(e) {
    job.status='failed';
    job.error=/FLOOD|seconds/.test(String(e.errorMessage||''))||e.seconds?(fail(e),status.error):String(e.message||e).slice(0,300);
  } finally {
    delete job.progress;job.completedAt=Date.now();advanceRule(job);persistJobs();
  }
}
const worker=setInterval(async()=>{
  if(working||status.phase!=='connected'||Date.now()<cooldown) return;
  const job=jobs.find(j=>j.status==='pending'&&effectiveWorker(j)!=='agent'&&selection.includes(j.groupId));
  if(!job) return;
  working=true;
  try { await runJob(job); } finally { working=false; }
},3000);
const scheduler=setInterval(()=>{
  let changed=false;
  for(const rule of rules) if(rule.enabled&&selection.includes(rule.groupId)&&Date.now()>=rule.nextRun) {enqueueRule(rule,jobs);rule.nextRun=Date.now()+rule.intervalMinutes*60000;changed=true;}
  if(changed)persistJobs();
},10000);
app.use(express.static(path.join(root,'public')));
app.use((err,req,res,next)=>res.status(400).json({error:'Некорректный запрос.'}));
const server=app.listen(port,'127.0.0.1',()=>{console.log(`AIANT Monitor: ${origin}`);void restoreSession();});
timer=setInterval(()=>void tick(),5000);
async function stop(){clearInterval(timer);clearInterval(scheduler);clearInterval(worker);deadline=0;server.close();if(client) await client.disconnect();process.exit(0);}
process.on('SIGINT',stop);process.on('SIGTERM',stop);
