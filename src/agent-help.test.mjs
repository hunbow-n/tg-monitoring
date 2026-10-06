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
