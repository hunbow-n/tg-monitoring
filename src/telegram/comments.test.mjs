import test from 'node:test';
import assert from 'node:assert/strict';
import {Api} from 'telegram';
import {createOutbox} from '../outbox.mjs';
import {createAgents} from '../security/agents.mjs';
import {operationFor, authorizeResource} from '../security/agent-routes.mjs';

const channel = {id: '-100123', title: 'Channel', entity: {className: 'Channel', id: 123n, broadcast: true}, inputEntity: new Api.InputPeerChannel({channelId: 123n, accessHash: 1n})};
const group = {id: '-100456', title: 'Discussion', entity: new Api.Channel({id: 456n, accessHash: 2n, title: 'Discussion', megagroup: true, photo: new Api.ChatPhotoEmpty(), date: 0}), inputEntity: new Api.InputPeerChannel({channelId: 456n, accessHash: 2n})};
const message = (id, extra = {}) => ({className: 'Message', id, date: 1700000000, peerId: new Api.PeerChannel({channelId: 456n}), message: `Comment ${id}`, entities: [], replyTo: {replyToMsgId: 100}, ...extra});
const post = message(659, {peerId: new Api.PeerChannel({channelId: 123n}), replies: {comments: true, channelId: 456n, replies: 3}});
const root = message(100, {fwdFrom: {channelPost: 659, fromId: new Api.PeerChannel({channelId: 123n})}});

async function fixture({selected = ['-100123', '-100456'], permitted = selected, channelPost = post, pages = [[message(103), message(102)], [message(101)]], discussion = [post, root], onReplies = () => {}, replyRoot = 100, permissions = ['history.read']} = {}) {
    const {readComments, prepareComment, resolveCommentDelivery, authorizeQueuedComment} = await import('./comments.mjs');
    const agents = createAgents({state: {}, persist() {}, selection: () => selected});
    const {agent} = agents.issue({name: 'Reader', permissions, groupIds: permitted, expiresAt: Date.now() + 86400000});
    const calls = [];
    const allowedGroup = async (id, operation = 'history.read') => {
        agents.authorize(agent, {operation, groupId: id});
        return id === channel.id ? channel : group;
    };
    const client = {
        async getMessages(peer, options) {
            calls.push({kind: 'messages', peer, options});
            if (options.ids) return peer === channel.inputEntity ? (channelPost ? [channelPost] : []) : [message(options.ids[0], {replyTo: {replyToTopId: replyRoot, replyToMsgId: 102}})];
            assert.deepEqual(peer, group.inputEntity);
            assert.equal(options.replyTo, 100);
            onReplies(() => agents.revoke(agent.id));
            return options.offsetId ? pages[1] : pages[0];
        },
        async invoke(request) {
            calls.push({kind: 'discussion', request});
            assert.equal(request.className, 'messages.GetDiscussionMessage');
            assert.equal(request.msgId, 659);
            return {messages: discussion, chats: [group.entity, channel.entity], users: [], unreadCount: 0};
        }
    };
    return {read: (query = {}, id = 659) => readComments({client, allowedGroup}, channel.id, id, query),
        prepare: input => prepareComment({client, allowedGroup}, channel.id, 659, input),
        resolve: record => resolveCommentDelivery({client, allowedGroup}, record),
        authorize: record => authorizeQueuedComment(record, {agents, selection: selected}), agent, agents, calls};
}

test('Comments route uses history.read and rejects a channel outside the key scope', () => {
    const req = {method: 'GET', path: '/v1/groups/-100123/messages/659/comments', body: {}, principal: {id: 'a'}};
    assert.equal(operationFor(req), 'history.read');
    const agents = createAgents({state: {}, persist() {}, selection: () => ['-100123', '-100456']});
    req.principal = agents.issue({name: 'Reader', permissions: ['history.read'], groupIds: ['-100456'], expiresAt: Date.now() + 86400000}).agent;
    assert.throws(() => authorizeResource(req, {agents}), e => e.httpStatus === 403);
});

test('Channel access includes its comment threads without selecting the discussion group', async () => {
    const f = await fixture({selected: ['-100123']});
    const result = await f.read();
    assert.deepEqual(result.messages.map(m => m.id), [103, 102]);
    assert.equal(result.discussion.groupId, '-100456');
});

test('Comments pagination uses discussion IDs and retains nested replies, authors and links', async () => {
    const f = await fixture({pages: [[message(103, {replyTo: {replyToTopId: 100, replyToMsgId: 102}, sender: {firstName: 'Alice', username: 'alice'}, senderId: 9n}), message(102, {replyTo: {replyToMsgId: 100}})], [message(101, {replyTo: {replyToMsgId: 100}})]]});
    const first = await f.read({limit: 2});
    assert.deepEqual(first.messages.map(m => m.id), [103, 102]);
    assert.equal(first.messages[0].replyToMessageId, 102);
    assert.equal(first.messages[0].senderName, 'Alice');
    assert.equal(first.messages[0].senderUsername, 'alice');
    assert.equal(first.messages[0].link, 'https://t.me/c/456/103');
    assert.equal(first.nextBefore, 102);
    assert.equal(first.hasMore, true);
    assert.deepEqual(first.discussion, {groupId: '-100456', title: 'Discussion', rootMessageId: 100});
    const last = await f.read({limit: 2, before: first.nextBefore});
    assert.deepEqual(last.messages.map(m => m.id), [101]);
    assert.equal(last.hasMore, false);
    assert.equal(last.nextBefore, null);
});

test('Absent or non-comment posts do not fetch a discussion', async () => {
    const missing = await fixture({channelPost: null});
    await assert.rejects(missing.read(), e => e.httpStatus === 404);
    const noComments = await fixture({channelPost: message(659, {replies: {comments: false, replies: 1}})});
    const result = await noComments.read();
    assert.deepEqual(result.messages, []);
    assert.equal(result.discussion, null);
    assert.equal(result.hasMore, false);
    assert.equal(noComments.calls.length, 1);
});

test('Invalid IDs and comment cursors fail before fetching Telegram data', async () => {
    const f = await fixture();
    for (const id of [0, -1, 2147483648, 'garbage']) await assert.rejects(f.read({}, id), /INVALID_MESSAGE_ID/);
    for (const query of [{limit: 101}, {limit: 0}, {before: -1}, {before: 1.5}, {topicId: 5}]) await assert.rejects(f.read(query));
    assert.equal(f.calls.length, 0);
});

test('Missing discussion root fails without querying arbitrary group history', async () => {
    const f = await fixture({discussion: [post, message(100, {peerId: new Api.PeerChannel({channelId: 999n})})]});
    await assert.rejects(f.read(), /DISCUSSION_MESSAGE_NOT_FOUND/);
    assert.deepEqual(f.calls.map(c => c.kind), ['messages', 'discussion']);
});


test('Revoking a key while replies are being fetched prevents disclosure', async () => {
    const f = await fixture({onReplies: revoke => revoke()});
    await assert.rejects(f.read(), e => e.httpStatus === 403);
});

test('Thread root and messages from other peers are excluded, cursor follows the raw page', async () => {
    const f = await fixture({pages: [[message(103), message(102, {peerId: new Api.PeerChannel({channelId: 999n})}), root], []]});
    const first = await f.read({limit: 3});
    assert.deepEqual(first.messages.map(m => m.id), [103]);
    assert.equal(first.nextBefore, 100);
    assert.equal(first.hasMore, true);
    assert.deepEqual((await f.read({limit: 3, before: 100})).messages, []);
});


test('Sending comments has a separate permission and channel scope', async () => {
    const req = {method: 'POST', path: '/v1/groups/-100123/messages/659/comments', body: {text: 'x'}};
    assert.equal(operationFor(req), 'comments.send');
    const reader = await fixture({selected: ['-100123'], permissions: ['history.read', 'messages.send']});
    await assert.rejects(reader.prepare({text: 'Hello', idempotencyKey: 'comment-1'}), e => e.httpStatus === 403);
    assert.equal(reader.calls.length, 0);
    const sender = await fixture({selected: ['-100123'], permissions: ['comments.send']});
    const {input, metadata} = await sender.prepare({text: 'Hello', idempotencyKey: 'comment-1', recipient: '-100999', sendAsSelf: false});
    assert.equal(input.recipient, '-100456');
    assert.equal(input.replyToMessageId, 100);
    assert.equal(metadata.commentChannelId, '-100123');
    assert.equal(metadata.commentPostId, 659);
    assert.equal(metadata.commentRootMessageId, 100);
    assert.equal(metadata.sendAsSelf, true);
    assert.equal(metadata.agentOperation, 'comments.send');
});

test('Comment delivery rejects altered destination and revocation before delivery', async () => {
    const f = await fixture({selected: ['-100123'], permissions: ['comments.send']});
    const {input, metadata} = await f.prepare({text: 'Hello', idempotencyKey: 'c'});
    const record = {...input, ...metadata, originAgentId: f.agent.id};
    f.authorize(record);
    assert.deepEqual(await f.resolve(record), group.entity);
    await assert.rejects(f.resolve({...record, recipient: '-100999'}), /COMMENT_THREAD_CHANGED/);
    await assert.rejects(f.resolve({...record, commentRootMessageId: 999}), /COMMENT_THREAD_CHANGED/);
    f.agents.revoke(f.agent.id);
    assert.throws(() => f.authorize(record), e => e.httpStatus === 403);
});

test('A reply to a different thread cannot be queued as a comment', async () => {
    const f = await fixture({selected: ['-100123'], permissions: ['comments.send']});
    const {input} = await f.prepare({text: 'Hello', idempotencyKey: 'c', replyToMessageId: 102});
    assert.equal(input.replyToMessageId, 102);
    const wrong = await fixture({selected: ['-100123'], permissions: ['comments.send'], replyRoot: 999});
    await assert.rejects(wrong.prepare({text: 'Hello', idempotencyKey: 'c', replyToMessageId: 102}), /REPLY_MESSAGE_NOT_IN_COMMENT_THREAD/);
});


test('Revocation during queue resolution prevents the send and marks the comment failed', async () => {
    const f = await fixture({selected: ['-100123'], permissions: ['comments.send']});
    const {input, metadata} = await f.prepare({text: 'Hello', idempotencyKey: 'queued'});
    const records = [];
    let delivered = false;
    const queue = createOutbox({records, persist() {},
        canSend: record => f.authorize(record),
        resolve: async record => {const entity = await f.resolve(record); f.agents.revoke(f.agent.id); return entity;},
        deliver: async () => {delivered = true; return {id: 1};}
    });
    queue.enqueue(input, {...metadata, originAgentId: f.agent.id});
    await queue.tick();
    assert.equal(delivered, false);
    assert.equal(records[0].status, 'failed');
});

test('A comments-only key can read and cancel its own queued comments, not ordinary sends', async () => {
    const f = await fixture({selected: ['-100123'], permissions: ['comments.send']});
    const outgoing = [{id: 'comment', originAgentId: f.agent.id, commentChannelId: '-100123', agentOperation: 'comments.send'},
        {id: 'regular', originAgentId: f.agent.id}];
    for (const method of ['GET', 'POST']) {
        const req = {method, path: '/v1/outbox/comment' + (method === 'POST' ? '/cancel' : ''), principal: f.agent, body: {}};
        assert.doesNotThrow(() => authorizeResource(req, {agents: f.agents, outgoing}));
        assert.throws(() => authorizeResource({...req, path: req.path.replace('comment', 'regular')}, {agents: f.agents, outgoing}), e => e.httpStatus === 403);
    }
});

test('Reusing a send idempotency key with another comment origin is rejected', () => {
    const queue = createOutbox({records: [], persist() {}, resolve() {}, deliver() {}});
    const input = {recipient: '-100456', text: 'Hello', replyToMessageId: 100, idempotencyKey: 'same'};
    queue.enqueue(input, {commentChannelId: '-100123', commentPostId: 659, commentRootMessageId: 100, sendAsSelf: true, agentOperation: 'comments.send'});
    assert.throws(() => queue.enqueue(input, {commentChannelId: '-100999', commentPostId: 659, commentRootMessageId: 100, sendAsSelf: true, agentOperation: 'comments.send'}), /idempotencyKey/);
});
