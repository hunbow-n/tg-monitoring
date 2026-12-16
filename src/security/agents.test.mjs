import test from 'node:test';
import assert from 'node:assert/strict';

test('Tokenless access follows live selection and stops immediately when disabled', async () => {
    const {createAgents} = await import('./agents.mjs');
    const state = {};
    let selected = ['-100123', '42'];
    const registry = createAgents({state, persist() {}, selection: () => selected,
        selectedRecipients: () => selected.includes('42') ? ['me', '@Boss'] : []});
    assert.equal(registry.authenticate(), null);
    registry.setTokenlessAccess(true);
    const principal = registry.authenticate();
    assert.ok(principal);
    for (const operation of ['history.read', 'messages.send', 'messages.delete', 'topics.manage', 'messages.trash', 'content.publish']) {
        registry.authorize(principal, {operation, groupId: '-100123', recipient: '-100123'});
    }
    registry.authorize(principal, {operation: 'messages.send', recipient: '@Boss'});
    registry.authorize(principal, {operation: 'messages.send', recipient: 'me'});
    assert.throws(() => registry.authorize(principal, {operation: 'messages.send', recipient: '99'}));
    assert.equal(registry.authenticate('bad-key'), null);
    selected = ['-100999'];
    assert.throws(() => registry.authorize(principal, {operation: 'history.read', groupId: '-100123'}));
    assert.throws(() => registry.authorize(principal, {operation: 'messages.send', recipient: '@Boss'}));
    registry.authorize(principal, {operation: 'messages.send', recipient: '-100999'});
    const restored = createAgents({state: structuredClone(state), persist() {}, selection: () => selected});
    assert.ok(restored.authenticate());
    registry.setTokenlessAccess(false);
    assert.equal(registry.authenticate(), null);
    assert.throws(() => registry.authorize(principal, {operation: 'messages.send', recipient: '-100999'}));
    assert.throws(() => registry.setTokenlessAccess('true'));
});

test('Перевыпуск сохраняет настройки и ID, отключает старый ключ и сохраняет только хэш', async () => {
    const {createAgents} = await import('./agents.mjs');
    const state = {};
    let saved, now = 1000, selected = ['1', '2'];
    const options = {state, persist: () => { saved = structuredClone(state); }, selection: () => selected, now: () => now};
    const registry = createAgents(options);
    const original = registry.issue({
        name: 'Agent', permissions: ['history.read', 'messages.send', 'messages.trash'],
        groupIds: ['1'], recipients: ['me', '@Boss'], trashChatId: '2', expiresAt: 5000
    });
    // A later selection change must not force the owner to rebuild the saved scope.
    selected = [];
    now = 2000;
    const replacement = registry.reissue(original.agent.id);
    assert.notEqual(replacement.key, original.key);
    assert.deepEqual(replacement.agent, {...original.agent, updatedAt: now});
    assert.equal(registry.list().length, 1);
    assert.equal(registry.authenticate(original.key), null);
    assert.equal(registry.authenticate(replacement.key).id, original.agent.id);
    registry.authorize(replacement.agent, {operation: 'messages.send', recipient: '@Boss'});
    assert.throws(() => registry.authorize(replacement.agent, {operation: 'history.read', groupId: '1'}));
    assert.ok(!JSON.stringify(saved).includes(replacement.key));
    assert.ok(!('keyHash' in replacement.agent));
    const restored = createAgents({...options, state: saved});
    assert.equal(restored.authenticate(original.key), null);
    assert.equal(restored.authenticate(replacement.key).id, original.agent.id);
    now = 5000;
    const before = structuredClone(state);
    assert.throws(() => registry.reissue(original.agent.id), /Срок ключа истёк/);
    assert.deepEqual(state, before);
    registry.revoke(original.agent.id);
    assert.throws(() => registry.reissue(original.agent.id), /отозван/);
    assert.throws(() => registry.reissue('missing'), /не найден/);
});

test('Agent scopes intersect owner selection; revocation and expiry stop existing principals', async () => {
    const {createAgents} = await import('./agents.mjs');
    let now = 1000;
    const state = {};
    let selected = ['1', '2'];
    const registry = createAgents({
        state, persist: () => {
        }, selection: () => selected, now: () => now
    });
    const issued = registry.issue({name: 'Reader', permissions: ['history.read'], groupIds: ['1'], expiresAt: 5000});
    assert.ok(!JSON.stringify(state).includes(issued.key));
    const principal = registry.authenticate(issued.key);
    registry.authorize(principal, {operation: 'history.read', groupId: '1'});
    assert.throws(() => registry.authorize(principal, {operation: 'history.read', groupId: '2'}));
    assert.throws(() => registry.authorize(principal, {operation: 'messages.send'}));
    selected = [];
    assert.throws(() => registry.authorize(principal, {operation: 'history.read', groupId: '1'}));
    selected = ['1'];
    registry.revoke(principal.id);
    assert.ok(!registry.list().some(a => a.id === principal.id));
    assert.equal(registry.authenticate(issued.key), null);
    assert.throws(() => registry.authorize(principal, {operation: 'history.read', groupId: '1'}));
    const other = registry.issue({name: 'Expired', permissions: ['content.prepare'], groupIds: [], expiresAt: 2000});
    now = 2001;
    assert.equal(registry.authenticate(other.key), null);
});
test('Read chats are not send targets unless listed as recipients', async () => {
    const {createAgents} = await import('./agents.mjs');
    const registry = createAgents({
        state: {}, persist: () => {
        }, selection: () => ['-100123', '-100456']
    });
    const {agent} = registry.issue({
        name: 'Sender', permissions: ['messages.send'], groupIds: ['-100123'],
        recipients: ['-100456'], expiresAt: Date.now() + 86400000
    });
    registry.authorize(agent, {operation: 'messages.send', recipient: '-100456'});
    assert.throws(() => registry.authorize(agent, {operation: 'messages.send', recipient: '-100123'}));
});
test('Recipient allow-list uses the same normalization as the outbox', async () => {
    const {createAgents} = await import('./agents.mjs');
    const state = {};
    const registry = createAgents({
        state, persist: () => {
        }
    });
    const {agent} = registry.issue({
        name: 'Sender', permissions: ['messages.send'], groupIds: [],
        recipients: ['https://t.me/Foo'], expiresAt: Date.now() + 86400000
    });
    assert.deepEqual(agent.recipients, ['foo']);
    for (const recipient of ['foo', '@foo ', 't.me/FOO']) registry.authorize(agent, {operation: 'messages.send', recipient});
    assert.throws(() => registry.authorize(agent, {operation: 'messages.send', recipient: 'bar'}));
    // Allow-lists stored before normalization still match.
    state.agents[0].recipients = ['https://t.me/foo'];
    registry.authorize(agent, {operation: 'messages.send', recipient: 'foo'});
});
test('Editing a key changes its scope immediately and keeps the same key', async () => {
    const {createAgents} = await import('./agents.mjs');
    const registry = createAgents({
        state: {}, persist: () => {
        }, selection: () => ['1', '2']
    });
    const expiresAt = Date.now() + 86400000;
    const {agent, key} = registry.issue({name: 'Editor', permissions: ['history.read'], groupIds: ['1'], expiresAt});
    assert.throws(() => registry.authorize(agent, {operation: 'history.read', groupId: '2'}));
    const updated = registry.update(agent.id, {name: 'Editor 2', permissions: ['history.read', 'messages.send'], groupIds: ['2'], recipients: ['@Boss'], expiresAt});
    assert.equal(updated.name, 'Editor 2');
    assert.ok(!('keyHash' in updated));
    assert.equal(registry.authenticate(key).id, agent.id);
    registry.authorize(agent, {operation: 'history.read', groupId: '2'});
    registry.authorize(agent, {operation: 'messages.send', recipient: 'boss'});
    assert.throws(() => registry.authorize(agent, {operation: 'history.read', groupId: '1'}));
    // Invalid input leaves the previous scope untouched.
    assert.throws(() => registry.update(agent.id, {name: 'X', permissions: ['root'], groupIds: [], expiresAt}));
    registry.authorize(agent, {operation: 'messages.send', recipient: 'boss'});
    registry.revoke(agent.id);
    assert.throws(() => registry.update(agent.id, {name: 'Again', permissions: ['history.read'], groupIds: [], expiresAt}), /отозван/);
});
test('An assigned post without versions is visible to its agent without a manual grant', async () => {
    const {authorizePost} = await import('./agent-routes.mjs');
    const {createPolicy} = await import('./policy.mjs');
    const policy = createPolicy({
        state: {}, persist: () => {
        }
    });
    const agents = {authorize: () => {
        }};
    authorizePost({id: 'a'}, {agentId: 'a', versions: []}, {agents, policy});
    assert.throws(() => authorizePost({id: 'b'}, {agentId: 'a', versions: []}, {agents, policy}));
    assert.throws(() => authorizePost({id: 'a'}, {agentId: 'a', versions: [{provenance: {groupIds: [], unknown: false}}]}, {agents, policy}), /не разрешил/);
});

test('Удаление в корзину требует чат-корзину из выбранных владельцем', async () => {
    const {createAgents} = await import('./agents.mjs');
    const registry = createAgents({
        state: {}, persist: () => {
        }, selection: () => ['-100123', '-100999']
    });
    const base = {name: 'Cleaner', permissions: ['messages.trash'], groupIds: [], recipients: ['me'], expiresAt: Date.now() + 86400000};
    assert.throws(() => registry.issue(base), /чат-корзину/);
    assert.throws(() => registry.issue({...base, trashChatId: '-100555'}), /выбранных/);
    const {agent} = registry.issue({...base, trashChatId: '-100999'});
    assert.equal(agent.trashChatId, '-100999');
    assert.equal(registry.issue({...base, permissions: ['messages.send']}).agent.trashChatId, null);
});

test('allChats key follows the live selection for reading and sending', async () => {
    const {createAgents} = await import('./agents.mjs');
    let selected = ['1'];
    const state = {};
    const registry = createAgents({state, persist() {}, selection: () => selected,
        selectedRecipients: () => selected.includes('1') ? ['me'] : []});
    const issued = registry.issue({name: 'Helper', permissions: ['history.read', 'messages.send'], allChats: true,
        groupIds: ['1'], recipients: ['@friend'], expiresAt: Date.now() + 86400000});
    assert.equal(issued.agent.allChats, true);
    assert.deepEqual(issued.agent.groupIds, []);
    let principal = registry.authenticate(issued.key);
    registry.authorize(principal, {operation: 'history.read', groupId: '1'});
    registry.authorize(principal, {operation: 'messages.send', recipient: '1'});
    registry.authorize(principal, {operation: 'messages.send', recipient: 'me'});
    registry.authorize(principal, {operation: 'messages.send', recipient: '@friend'});
    selected = ['1', '2'];
    registry.authorize(principal, {operation: 'messages.send', recipient: '2'});
    assert.deepEqual(registry.authenticate(issued.key).groupIds, ['1', '2']);
    selected = ['2'];
    assert.throws(() => registry.authorize(principal, {operation: 'history.read', groupId: '1'}));
    assert.throws(() => registry.authorize(principal, {operation: 'messages.send', recipient: 'me'}));
    assert.throws(() => registry.authorize(principal, {operation: 'messages.delete', groupId: '2'}));
    registry.update(issued.agent.id, {name: 'Helper', permissions: ['history.read'], allChats: false, groupIds: ['2'], expiresAt: Date.now() + 86400000});
    principal = registry.authenticate(issued.key);
    assert.throws(() => registry.authorize(principal, {operation: 'messages.send', recipient: '2'}));
    assert.throws(() => registry.issue({name: 'x', permissions: ['history.read'], allChats: 'yes', groupIds: [], expiresAt: Date.now() + 1000}));
});

test('«Все чаты» разрешает писать любому, но не расширяет чтение', async () => {
    const {createAgents} = await import('./agents.mjs');
    const state = {};
    const registry = createAgents({state, persist() {}, selection: () => ['-100123'], now: () => 1000});
    const base = {permissions: ['history.read', 'messages.send'], allChats: true, expiresAt: 1000 + 86400000};
    const any = registry.issue({...base, name: 'Any', anyRecipient: true});
    const marked = registry.issue({...base, name: 'Marked'});
    const anyAgent = registry.authenticate(any.key), markedAgent = registry.authenticate(marked.key);
    assert.equal(any.agent.anyRecipient, true);
    assert.equal(marked.agent.anyRecipient, false);
    registry.authorize(anyAgent, {operation: 'messages.send', recipient: '@olia'});
    registry.authorize(anyAgent, {operation: 'messages.send', recipient: '5656997726'});
    assert.throws(() => registry.authorize(markedAgent, {operation: 'messages.send', recipient: '@olia'}));
    assert.throws(() => registry.authorize(anyAgent, {operation: 'history.read', groupId: '-100999'}));
    assert.throws(() => registry.authorize(anyAgent, {operation: 'messages.delete', recipient: '@olia'}));
    assert.throws(() => registry.issue({...base, name: 'Bad', anyRecipient: 'yes'}));
});
