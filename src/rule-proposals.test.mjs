import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {issuePairing} from './security/pairing.mjs';
import {proposalKind, ruleChanges, ruleStamp} from './rule-proposals.mjs';

test('Путь предложения определяет действие с правилом', () => {
    assert.deepEqual(proposalKind('/'), {kind: 'create'});
    assert.deepEqual(proposalKind('/r1'), {kind: 'update', ruleId: 'r1'});
    assert.deepEqual(proposalKind('/r1/toggle'), {kind: 'toggle', ruleId: 'r1'});
    assert.deepEqual(proposalKind('/r1/run'), {kind: 'run', ruleId: 'r1'});
    assert.deepEqual(proposalKind('/r1/delete'), {kind: 'delete', ruleId: 'r1'});
    assert.equal(proposalKind('/r1/rename'), null);
    assert.equal(proposalKind('/proposals'), null);
});

test('Разница правила выделяет отправку и не реагирует на ход работы правила', () => {
    const rule = {name: 'A', prompt: 'p', nextRun: 1, lastMessageId: 5, action: {mode: 'none', enabledAt: 1}};
    assert.equal(ruleStamp(rule), ruleStamp({...rule, nextRun: 99, lastMessageId: 7, action: {mode: 'none', enabledAt: 2}}));
    assert.notEqual(ruleStamp(rule), ruleStamp({...rule, prompt: 'q'}));
    assert.deepEqual(ruleChanges(rule, {...rule, prompt: 'q', action: {mode: 'dm', text: 'Привет'}}), [
        {field: 'action.mode', before: 'none', after: 'dm', risky: true},
        {field: 'action.text', before: null, after: 'Привет', risky: true},
        {field: 'prompt', before: 'p', after: 'q', risky: false}
    ]);
});

test('Владелец принимает предложения агента по существующим правилам, устаревшие — только отклоняет', async () => {
    const port = 17375, base = `http://127.0.0.1:${port}`, chat = '-100500';
    const privateDir = mkdtempSync(path.join(tmpdir(), 'aiant-proposals-test-'));
    writeFileSync(path.join(privateDir, 'selection.json'), JSON.stringify([chat]));
    const child = spawn(process.execPath, ['server.mjs'], {
        cwd: import.meta.dirname,
        env: {...process.env, PORT: String(port), MONITOR_PRIVATE_DIR: privateDir, TELEGRAM_API_ID: '', TELEGRAM_API_HASH: ''},
        stdio: ['ignore', 'pipe', 'pipe']
    });
    try {
        await Promise.race([once(child.stdout, 'data'), new Promise((_, reject) => setTimeout(() => reject(new Error('Startup timeout')), 5000).unref())]);
        const paired = await fetch(base + '/api/auth/pair', {
            method: 'POST',
            headers: {Origin: base, 'Content-Type': 'application/json'},
            body: JSON.stringify({code: issuePairing(privateDir).code})
        });
        const cookie = paired.headers.get('set-cookie').split(';')[0], {csrf} = await paired.json();
        const owner = async (url, body) => {
            const r = await fetch(base + '/api/' + url, {
                method: body ? 'POST' : 'GET',
                headers: {Cookie: cookie, 'X-Monitor-Token': csrf, 'Content-Type': 'application/json'},
                ...(body ? {body: JSON.stringify(body)} : {})
            });
            return {status: r.status, body: await r.json().catch(() => null)};
        };
        const {body: {key, agent}} = await owner('agents', {
            name: 'Rules', permissions: ['rules.manage'], groupIds: [chat], recipients: [], expiresAt: Date.now() + 86400000
        });
        const agentCall = async (url, body) => {
            const r = await fetch(base + '/v1/rules' + url, {
                method: body ? 'POST' : 'GET',
                headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
                ...(body ? {body: JSON.stringify(body)} : {})
            });
            return {status: r.status, body: await r.json()};
        };
        const rule = (await owner('rules', {name: 'Заявки', prompt: 'Ищи заявки', groupId: chat, intervalMinutes: 60, enabled: false})).body;
        const decide = async (proposal, method = 'accept') => owner('rule-proposals/' + proposal.id + '/' + method, {});

        assert.equal((await agentCall('/' + rule.id, {})).status, 400);
        assert.equal((await agentCall('/' + rule.id + '/rename', {})).status, 404);
        assert.equal((await agentCall('/missing/run', {})).status, 404);

        const update = await agentCall('/' + rule.id, {prompt: 'Ищи заказы', action: {mode: 'dm', text: 'Здравствуйте'}, agentId: agent.id});
        assert.equal(update.status, 202);
        assert.equal(update.body.kind, 'update');
        assert.deepEqual(update.body.changes.map(c => [c.field, c.risky]), [['action.cooldownHours', true], ['action.maxPerRun', true], ['action.minImportance', true], ['action.mode', true], ['action.text', true], ['prompt', false]]);
        const toggle = (await agentCall('/' + rule.id + '/toggle', {})).body;
        assert.equal(toggle.enable, true);

        assert.equal((await decide(update.body)).status, 200);
        const updated = (await owner('rules')).body.rules[0];
        assert.equal(updated.prompt, 'Ищи заказы');
        assert.equal(updated.agentId, null);
        assert.equal((await agentCall('/proposals/' + update.body.id, null)).body.status, 'accepted');

        // Правило изменилось после предложения включить его: принять нельзя, только отклонить.
        const listed = (await owner('rule-proposals')).body.proposals.find(p => p.id === toggle.id);
        assert.equal(listed.stale, 'Правило изменилось после предложения.');
        assert.equal(listed.agentName, 'Rules');
        assert.equal((await decide(toggle)).status, 409);
        assert.equal((await decide(toggle, 'reject')).status, 200);

        const enable = (await agentCall('/' + rule.id + '/toggle', {})).body;
        assert.equal((await decide(enable)).status, 200);
        assert.equal((await owner('rules')).body.rules[0].enabled, true);

        const run = (await agentCall('/' + rule.id + '/run', {})).body;
        assert.equal(run.actionMode, 'dm');
        assert.deepEqual((await decide(run)).body, {added: true});
        assert.deepEqual((await agentCall('/proposals/' + run.id, null)).body.result, {added: true});

        const remove = (await agentCall('/' + rule.id + '/delete', {})).body;
        assert.equal((await decide(remove)).status, 200);
        assert.deepEqual((await owner('rules')).body.rules, []);
        assert.deepEqual((await agentCall('/proposals', null)).body.proposals.map(p => p.status), ['accepted', 'accepted', 'accepted', 'rejected', 'accepted']);
    } finally {
        child.kill('SIGTERM');
        if (child.exitCode === null) await once(child, 'exit');
        rmSync(privateDir, {recursive: true, force: true});
    }
});
