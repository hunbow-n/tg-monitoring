import test from 'node:test';
import assert from 'node:assert/strict';

test('Every source and previous version needs a recipient grant; revocation is immediate', async () => {
    const {createPolicy, mergeProvenance} = await import('./policy.mjs');
    const state = {};
    const p = createPolicy({
        state, persist: () => {
        }, selection: () => ['1', '2']
    });
    const provenance = mergeProvenance({groupIds: ['1'], unknown: false}, {groupIds: ['2'], unknown: false});
    p.check({provenance, recipient: 'http://127.0.0.1:11434', kind: 'model'});
    assert.throws(() => p.check({provenance, recipient: 'https://model.example/v1', kind: 'model'}));
    p.grant({groupId: '1', recipient: 'https://model.example/v1', kind: 'model'});
    assert.throws(() => p.check({provenance, recipient: 'https://model.example/v1', kind: 'model'}));
    p.grant({groupId: '2', recipient: 'https://model.example/v1', kind: 'model'});
    p.check({provenance, recipient: 'https://model.example/v1', kind: 'model'});
    assert.throws(() => p.check({provenance, recipient: 'https://model.example/v1', kind: 'image'}));
    p.revoke({groupId: '1', recipient: 'https://model.example/v1', kind: 'model'});
    assert.throws(() => p.check({provenance, recipient: 'https://model.example/v1', kind: 'model'}));
    assert.equal(mergeProvenance({unknown: true}, {groupIds: ['1'], unknown: false}).unknown, true);
});
test('A grant stays revocable after its chat is deselected and does not return on reselection', async () => {
    const {createPolicy} = await import('./policy.mjs');
    let selected = ['1'];
    const p = createPolicy({
        state: {}, persist: () => {
        }, selection: () => selected
    });
    const grant = {groupId: '1', recipient: 'https://model.example/v1', kind: 'model'};
    const provenance = {groupIds: ['1'], unknown: false};
    p.grant(grant);
    selected = [];
    p.revoke(grant);
    selected = ['1'];
    assert.throws(() => p.check({provenance, recipient: grant.recipient, kind: 'model'}), /не разрешил/);
});
test('Chats in an agent key need no separate grant; other chats and manual text still do', async () => {
    const {createPolicy} = await import('./policy.mjs');
    const p = createPolicy({
        state: {}, persist: () => {
        }, selection: () => ['1', '2'], agentGroups: id => id === 'a' ? ['1'] : []
    });
    p.check({provenance: {groupIds: ['1'], unknown: false}, recipient: 'a', kind: 'agent'});
    assert.throws(() => p.check({provenance: {groupIds: ['1'], unknown: false}, recipient: 'b', kind: 'agent'}), /не разрешил/);
    assert.throws(() => p.check({provenance: {groupIds: ['1', '2'], unknown: false}, recipient: 'a', kind: 'agent'}), /не разрешил/);
    assert.throws(() => p.check({provenance: {groupIds: [], unknown: false}, recipient: 'a', kind: 'agent'}), /не разрешил/);
});
test('Model transport does not forward credentials or payload across redirects', async () => {
    const {requestModel} = await import('./transport.mjs');
    const {createServer} = await import('node:http');
    const server = createServer((req, res) => {
        res.writeHead(302, {Location: 'http://127.0.0.1:1/leak'});
        res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        await assert.rejects(requestModel({url: 'http://example.com/v1', method: 'POST', body: 'secret'}), /HTTPS/);
        await assert.rejects(requestModel({
            url: `http://127.0.0.1:${server.address().port}`,
            method: 'POST',
            headers: {Authorization: 'Bearer fixture'},
            body: 'secret'
        }), /перенаправ/);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});
