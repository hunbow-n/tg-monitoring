import test from 'node:test';
import assert from 'node:assert/strict';
import { createOutbox, validateSend, validateAction, actionCandidates } from './outbox.mjs';
const request = (extra={}) => ({recipient:'@TrueRuslan',text:'Тест',idempotencyKey:'test:1',...extra});
test('Адресаты, время и идемпотентность валидируются',()=>{
 assert.equal(validateSend(request()).recipient,'trueruslan');
 assert.equal(validateSend(request({recipient:'me'})).recipient,'me');
 assert.equal(validateSend(request({recipient:'https://t.me/TrueRuslan'})).recipient,'trueruslan');
 for(const value of ['https://evil.example','t.me/user/123','', 'user?start=1']) assert.throws(()=>validateSend(request({recipient:value})));
 assert.throws(()=>validateSend(request({sendAt:'invalid'})));
 assert.throws(()=>validateSend(request({idempotencyKey:''})));
});
test('Повтор ключа не отправляет дважды, конфликт отклоняется, расписание соблюдается',async()=>{
 let clock=1000,calls=0;const records=[];
 const box=createOutbox({records,persist(){},resolve:async()=>({}),deliver:async()=>{calls++;return{id:7,date:1};},now:()=>clock});
 const first=box.enqueue(request({sendAt:5000}));
 assert.equal(box.enqueue(request({sendAt:5000})),first);
 assert.throws(()=>box.enqueue(request({text:'Другой текст'})),/idempotencyKey/);
 await box.tick();assert.equal(calls,0);clock=5000;
 await Promise.all([box.tick(),box.tick(),box.tick()]);assert.equal(calls,1);assert.equal(first.status,'sent');
 clock=10000;await box.tick();assert.equal(calls,1);
});
test('Отмена во время lookup не отправляет сообщение',async()=>{
 let release;const lookup=new Promise(r=>release=r),records=[];let calls=0;
 const box=createOutbox({records,persist(){},resolve:()=>lookup,deliver:async()=>{calls++;}});
 const item=box.enqueue(request());const tick=box.tick();await new Promise(r=>setImmediate(r));
 box.cancel(item.id);release({});await tick;assert.equal(calls,0);assert.equal(item.status,'cancelled');
});
test('Сбой сети после начала отправки и рестарт не вызывают повтор',async()=>{
 const records=[];let calls=0;
 const deps={records,persist(){},resolve:async()=>({}),deliver:async()=>{calls++;throw new Error('network');}};
 const box=createOutbox(deps);const item=box.enqueue(request());await box.tick();assert.equal(item.status,'unknown');
 item.status='sending';const restored=createOutbox(deps);assert.equal(item.status,'unknown');await restored.tick();assert.equal(calls,1);
});
test('Telegram RPC отказ явно отмечен failed',async()=>{
 const records=[];const box=createOutbox({records,persist(){},resolve:async()=>({}),deliver:async()=>{throw Object.assign(new Error('denied'),{errorMessage:'USER_IS_BLOCKED'});}});
 const item=box.enqueue(request());await box.tick();assert.equal(item.status,'failed');assert.equal(item.error,'USER_IS_BLOCKED');
});
test('Автоконтакты: только новые реальные авторы; уведомления могут включать историю',()=>{
 const now=100000,action=validateAction({mode:'dm',text:'Здравствуйте'},null,now);
 const messages=[{id:1,date:50,senderId:'10',senderIsUser:true},{id:2,date:101,senderId:'20',senderIsUser:true},{id:3,date:101,senderId:'self',senderIsUser:true},{id:4,date:101,senderId:'30',senderIsUser:true,senderBot:true}];
 const findings=[1,2,3,4,999].map(id=>({importance:'high',messages:[{id}]}));
 assert.deepEqual(actionCandidates({action,findings,messages,selfId:'self',now:102000}).map(m=>m.id),[2]);
 const notify=validateAction({mode:'notify'},null,now);
 assert.deepEqual(actionCandidates({action:notify,findings,messages,selfId:'self',now:102000}).map(m=>m.id),[1,2]);
 assert.equal(validateAction(action,action,now+1000).enabledAt,now);
 assert.equal(validateAction({...action,text:'Изменён'},action,now+1000).enabledAt,now+1000);
 assert.throws(()=>validateAction({mode:'notify',contactText:'Привет'}),/Текст/);
});
