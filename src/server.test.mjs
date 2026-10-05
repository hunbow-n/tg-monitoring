import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('Локальный API закрывает секреты и не начинает авторизацию при чтении статуса',async()=>{
 const port=17373,base=`http://127.0.0.1:${port}`;
 // Отдельная пустая папка: тест не должен видеть настоящую сессию и подключаться к Telegram.
 const privateDir=mkdtempSync(path.join(tmpdir(),'aiant-monitor-test-'));
 const child=spawn(process.execPath,['server.mjs'],{cwd:import.meta.dirname,env:{...process.env,PORT:String(port),MONITOR_PRIVATE_DIR:privateDir,TELEGRAM_API_ID:'',TELEGRAM_API_HASH:''},stdio:['ignore','pipe','pipe']});
 try {
  await Promise.race([once(child.stdout,'data'),new Promise((_,reject)=>setTimeout(()=>reject(new Error('Startup timeout')),5000).unref())]);
  const status=await (await fetch(base+'/api/status')).json();
  assert.equal(status.phase,'idle');assert.equal(status.qr,null);assert.ok(status.token);assert.equal(status.apiHash,undefined);
  assert.equal((await fetch(base+'/private/credentials.json')).status,404);
  assert.equal((await fetch(base+'/api/groups')).status,401);
  assert.equal((await fetch(base+'/api/messages/123')).status,403);
  assert.equal((await fetch(base+'/api/connect',{method:'POST'})).status,403);
  assert.equal((await fetch(base+'/api/status',{headers:{Origin:'https://evil.example'}})).status,403);
  assert.equal(await new Promise((resolve,reject)=>{const r=request(base+'/api/status',{headers:{Host:'evil.example'}},res=>{res.resume();resolve(res.statusCode);});r.on('error',reject);r.end();}),403);
  assert.equal((await fetch(base+'/api/selection',{method:'POST',headers:{'Content-Type':'application/json','X-Monitor-Token':status.token},body:JSON.stringify({ids:['123']})})).status,400);
  assert.equal((await (await fetch(base+'/api/status')).json()).phase,'idle');
  assert.equal((await fetch(base+'/v1/groups')).status,401);
  // Регистр пути не должен обходить проверку ключа и токена.
  assert.notEqual((await fetch(base+'/V1/outbox')).status,200);
  assert.notEqual((await fetch(base+'/API/agent-key/reveal',{method:'POST'})).status,200);
  assert.equal((await fetch(base+'/v1/messages/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({recipient:'me',text:'test',idempotencyKey:'no-auth'})})).status,401);
  assert.equal((await fetch(base+'/api/messages/send',{method:'POST'})).status,403);
  assert.equal((await fetch(base+'/v1/help')).status,200);
  const {key}=await (await fetch(base+'/api/agent-key',{method:'POST',headers:{'X-Monitor-Token':status.token}})).json();
  assert.equal((await fetch(base+'/v1/groups/1/history',{headers:{Authorization:'Bearer '+key}})).status,403);
  assert.equal((await fetch(base+'/v1/jobs',{headers:{Authorization:'Bearer '+key}})).status,200);
  assert.equal((await fetch(base+'/v1/rules',{headers:{Authorization:'Bearer '+key}})).status,200);
  assert.equal((await fetch(base+'/v1/outbox',{headers:{Authorization:'Bearer '+key}})).status,200);
  assert.equal((await fetch(base+'/v1/messages/send',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify({recipient:'me',text:'test',idempotencyKey:'disconnected'})})).status,400);
  const outbox=await(await fetch(base+'/v1/outbox',{headers:{Authorization:'Bearer '+key}})).json();assert.deepEqual(outbox.messages,[]);
  const llm=await (await fetch(base+'/api/llm',{method:'POST',headers:{'Content-Type':'application/json','X-Monitor-Token':status.token},body:JSON.stringify({api:{apiKey:'sk-secret'}})})).json();
  assert.equal(llm.api.apiKey,undefined);assert.equal(llm.api.hasKey,true);
  assert.equal((await fetch(base+'/api/rules',{method:'POST',headers:{'Content-Type':'application/json','X-Monitor-Token':status.token},body:JSON.stringify({name:'x',prompt:'y',groupId:'1',intervalMinutes:60})})).status,400);
 } finally {child.kill('SIGTERM');if(child.exitCode===null)await once(child,'exit');rmSync(privateDir,{recursive:true,force:true});}
});
