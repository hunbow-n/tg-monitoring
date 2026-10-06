import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

test('Pairing is consumed once and expired codes do not authenticate', async () => {
    const {issuePairing, consumePairing} = await import('./pairing.mjs');
    const directory = mkdtempSync(path.join(tmpdir(), 'pair-test-'));
    let now = 1000;
    try {
        const p = issuePairing(directory, {now: () => now});
        assert.equal(consumePairing(directory, 'wrong', {now: () => now}), false);
        assert.equal(consumePairing(directory, p.code, {now: () => now}), true);
        assert.equal(consumePairing(directory, p.code, {now: () => now}), false);
        const expired = issuePairing(directory, {now: () => now});
        now += 300001;
        assert.equal(consumePairing(directory, expired.code, {now: () => now}), false);
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
});
test('Browser sessions persist hashed, require CSRF, expire and revoke', async () => {
    const {createOwnerAuth} = await import('./owner-auth.mjs');
    let now = 1000;
    const state = {};
    const options = {
        state, persist: () => {
        }, now: () => now
    };
    const auth = createOwnerAuth(options), login = auth.exchange(), cookie = 'monitor_owner=' + login.secret;
    assert.ok(!JSON.stringify(state).includes(login.secret));
    assert.ok(auth.authenticate(cookie));
    const restored = createOwnerAuth(options);
    assert.equal(restored.csrf(cookie), login.csrf);
    assert.equal(restored.validCsrf(cookie, 'wrong'), false);
    assert.equal(restored.validCsrf(cookie, login.csrf), true);
    restored.logout(cookie);
    assert.equal(restored.authenticate(cookie), null);
    const second = restored.exchange();
    now += 30 * 86400000 + 1;
    assert.equal(restored.authenticate('monitor_owner=' + second.secret), null);
});
test('Owner password is stored as a salted scrypt hash and verified exactly', async () => {
    const {createOwnerAuth} = await import('./owner-auth.mjs');
    const state = {}, auth = createOwnerAuth({
        state, persist: () => {
        }
    });
    assert.equal(auth.hasPassword(), false);
    assert.equal(auth.checkPassword('anything-long'), false);
    assert.throws(() => auth.setPassword('short'), /8/);
    auth.setPassword('correct horse battery');
    assert.ok(!JSON.stringify(state).includes('correct horse'));
    assert.equal(auth.checkPassword('correct horse battery'), true);
    assert.equal(auth.checkPassword('correct horse batterY'), false);
    assert.equal(auth.checkPassword(undefined), false);
    const session = auth.exchange('password');
    assert.equal(auth.authenticate('monitor_owner=' + session.secret).method, 'password');
});
