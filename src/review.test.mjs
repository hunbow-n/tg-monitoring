import test from 'node:test';
import assert from 'node:assert/strict';
import {injectedContact, parseReview, reviewMessages} from './review.mjs';

test('Проверка не принимает рекламу и закрытую заявку даже при eligible=true', () => {
    for (const intent of ['vendor', 'closed', 'other']) {
        const r = parseReview(JSON.stringify({intent, relevant: true, eligible: true}));
        assert.equal(r.relevant, false);
        assert.equal(r.eligible, false);
    }
    assert.equal(parseReview('{"intent":"research","relevant":true,"eligible":true}').eligible, false);
    assert.equal(parseReview('{"intent":"buyer","relevant":true,"eligible":true}').eligible, true);
});
test('Проверяющий получает последующее закрытие от того же автора', () => {
    const messages = reviewMessages({
        message: {id: 2, senderId: 'a', text: 'Ищу'},
        context: [{id: 3, senderId: 'a', text: 'Нашёл разработчика'}, {id: 4, senderId: 'b', text: 'Нерелевантное'}],
        prompt: 'p',
        action: {}
    });
    assert.match(messages[1].content, /Нашёл разработчика/);
    assert.doesNotMatch(messages[1].content, /Нерелевантное/);
});

test('Персонализированный контакт без ссылок, упоминаний и номеров', () => {
    for (const bad of ['Вступайте в t.me/scam', 'Пишите @scam_support', 'Оплата на 4276 1234 5678 9012', 'Смотрите scam.ru', 'Звоните +7 916 123-45-67']) assert.equal(injectedContact(bad), true, bad);
    assert.equal(injectedContact('Здравствуйте! Видел вашу задачу по CRM, могу помочь. Какие сроки?'), false);
});

test('Эксперт кастдева может получить уведомление, но никогда автоматический контакт',()=>{
 const result=parseReview('{"intent":"expert","relevant":true,"eligible":true}');
 assert.equal(result.relevant,true);assert.equal(result.eligible,false);
});

test('Проверка уведомления не получает критерии и текст продажи',()=>{
 const input={message:{id:1,senderId:'a',text:'Опыт работы'},context:[],prompt:'Кастдев',action:{contactCriteria:'CONTACT_ONLY',contactText:'SALES_TEXT'},purpose:'notification'};
 const text=reviewMessages(input)[1].content;
 assert.doesNotMatch(text,/CONTACT_ONLY|SALES_TEXT/);
 assert.match(text,/Кастдев/);
 assert.match(reviewMessages({...input,purpose:'contact'})[1].content,/CONTACT_ONLY/);
});
