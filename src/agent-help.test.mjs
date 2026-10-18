import test from 'node:test';
import assert from 'node:assert/strict';
import {agentHelp} from './agent-help.mjs';

test('Справка API документирует Markdown-форматирование сообщений', () => {
    const help = agentHelp('http://localhost:7373');
    assert.match(help, /format=markdown/);
    assert.match(help, /\[текст\]\(https:\/\/example\.com\)/);
    assert.match(help, /~~зачёркнутый~~/);
    assert.match(help, /__подчёркнутый__/);
    assert.match(help, /\|\|спойлер\|\|/);
    assert.match(help, />! текст/);
});

test('Справка API описывает контент, сценарии и видимость по назначению', () => {
    const help = agentHelp('http://localhost:7373');
    assert.match(help, /GET  \/scenarios/);
    assert.match(help, /POST \/posts\/\{id\}\/publish/);
    assert.match(help, /назначил ему/);
    assert.match(help, /POST \/scenarios\/\{id\}\/run/);
    assert.match(help, /POST \/scenarios — создать сценарий только по прямой просьбе владельца/);
    assert.match(help, /POST \/scenarios\/\{id\} — изменить/);
    assert.doesNotMatch(help, /Менять сценарии может только владелец/);
    assert.match(help, /GET  \/v1\/rules\/proposals/);
    assert.doesNotMatch(help, /Последние задачи всех исполнителей/);
});

test('Справка объясняет голосовые, pending и ограничения Telegram', () => {
    const help = agentHelp('http://localhost:7373');
    assert.match(help, /GET  \/v1\/groups\/\{id\}\/messages\/\{messageId\}\/voice/);
    assert.match(help, /POST \/v1\/groups\/\{id\}\/messages\/\{messageId\}\/transcription/);
    assert.match(help, /Retry-After: 3/);
    assert.match(help, /PREMIUM_ACCOUNT_REQUIRED/);
    assert.match(help, /history.read/);
});
