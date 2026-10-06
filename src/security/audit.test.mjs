import test from 'node:test';
import assert from 'node:assert/strict';
import {createAudit} from './audit.mjs';

test('Audit persists only whitelisted event metadata', () => {
    const state = [];
    const audit = createAudit({
        state, persist: () => {
        }, now: () => 10
    });
    audit({
        type: 'agent.revoked',
        actorId: 'owner',
        result: 'ok',
        text: 'fixture-message',
        key: 'fixture-key',
        error: 'fixture-provider-response'
    });
    assert.equal(state.length, 1);
    for (const secret of ['fixture-message', 'fixture-key', 'fixture-provider-response']) assert.ok(!JSON.stringify(state).includes(secret));
    assert.throws(() => audit({type: 'fixture-message'}));
});
