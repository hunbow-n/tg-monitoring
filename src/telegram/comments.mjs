import {Api} from 'telegram';
import {getInputPeer, getPeerId} from 'telegram/Utils.js';
import {messageRecord, pageParams} from './data.mjs';
import {validateSend} from '../outbox.mjs';

const error = (message, httpStatus = 400) => Object.assign(new Error(message), {httpStatus});
const peerId = message => message.peerId ? getPeerId(message.peerId).toString() : null;
const postIdOf = value => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) throw error('INVALID_MESSAGE_ID');
    return id;
};

// The channel grant covers only this post's thread, never arbitrary discussion history.
async function commentThread({client, allowedGroup}, channelId, postId, operation = 'history.read') {
    const channel = await allowedGroup(channelId, operation);
    if (!channel.entity?.broadcast) throw error('COMMENTS_REQUIRE_CHANNEL');
    const [post] = await client.getMessages(channel.inputEntity, {ids: [postId]});
    if (post?.className !== 'Message') throw error('MESSAGE_NOT_FOUND', 404);
    await allowedGroup(channelId, operation);
    if (!post.replies?.comments || !post.replies.channelId) return null;
    const groupId = getPeerId(new Api.PeerChannel({channelId: post.replies.channelId})).toString();
    const discussion = await client.invoke(new Api.messages.GetDiscussionMessage({peer: channel.inputEntity, msgId: postId}));
    await allowedGroup(channelId, operation);
    const entity = discussion.chats.find(c => c.className === 'Channel' && getPeerId(c).toString() === groupId);
    // Telegram returns initial messages newest first; the last in this peer is the root.
    const root = discussion.messages.filter(m => m.className === 'Message' && peerId(m) === groupId).at(-1);
    if (!entity || !root) throw error('DISCUSSION_MESSAGE_NOT_FOUND', 404);
    return {group: {id: groupId, title: entity.title, entity, inputEntity: getInputPeer(entity)}, root};
}

export async function readComments(deps, channelId, messageId, query = {}) {
    const postId = postIdOf(messageId);
    const {limit, before, topicId} = pageParams(query);
    if (topicId) throw error('Для комментариев используйте ID поста в пути, а не topicId.');
    const base = {channelId, postId, order: 'newest_first', scope: 'post_comments'};
    const thread = await commentThread(deps, channelId, postId);
    if (!thread) return {...base, discussion: null, messages: [], nextBefore: null, hasMore: false};
    const {group, root} = thread;
    const raw = await deps.client.getMessages(group.inputEntity, {replyTo: root.id, limit, offsetId: before});
    await deps.allowedGroup(channelId);
    const messages = raw.filter(m => m.className === 'Message' && m.id !== root.id && peerId(m) === group.id
        && (m.replyTo?.replyToTopId || m.replyTo?.replyToMsgId) === root.id)
        .map(m => ({...messageRecord(m, group), replyToTopId: root.id}));
    const hasMore = raw.length === limit;
    return {
        ...base, discussion: {groupId: group.id, title: group.title, rootMessageId: root.id},
        messages, nextBefore: hasMore ? raw.at(-1).id : null, hasMore
    };
}

async function checkReply(client, thread, replyId) {
    if (replyId === thread.root.id) return;
    const [reply] = await client.getMessages(thread.group.inputEntity, {ids: [replyId]});
    if (reply?.className !== 'Message' || peerId(reply) !== thread.group.id
        || (reply.replyTo?.replyToTopId || reply.replyTo?.replyToMsgId) !== thread.root.id) throw error('REPLY_MESSAGE_NOT_IN_COMMENT_THREAD');
}

export async function prepareComment(deps, channelId, messageId, body = {}) {
    const postId = postIdOf(messageId);
    // Whitelist fields: callers cannot choose the discussion peer, sender or queue metadata.
    const input = validateSend({recipient: '-1001', text: body.text, format: body.format,
        idempotencyKey: body.idempotencyKey, sendAt: body.sendAt, replyToMessageId: body.replyToMessageId});
    const thread = await commentThread(deps, channelId, postId, 'comments.send');
    if (!thread) throw error('POST_HAS_NO_COMMENTS', 404);
    input.recipient = thread.group.id;
    input.replyToMessageId ||= thread.root.id;
    await checkReply(deps.client, thread, input.replyToMessageId);
    await deps.allowedGroup(channelId, 'comments.send');
    return {input, metadata: {commentChannelId: channelId, commentPostId: postId,
        commentRootMessageId: thread.root.id, agentOperation: 'comments.send', sendAsSelf: true}};
}

export function authorizeQueuedComment(record, {agents, selection}) {
    if (!record.originAgentId || !record.commentChannelId || !selection.includes(record.commentChannelId)
        || record.agentOperation !== 'comments.send' || record.sendAsSelf !== true || record.topicId !== 0) throw error('INVALID_COMMENT_QUEUE_RECORD', 403);
    agents.authorize({id: record.originAgentId}, {operation: 'comments.send', groupId: record.commentChannelId});
}

export async function resolveCommentDelivery(deps, record) {
    const thread = await commentThread(deps, record.commentChannelId, postIdOf(record.commentPostId), 'comments.send');
    if (!thread || thread.group.id !== record.recipient || thread.root.id !== record.commentRootMessageId) throw error('COMMENT_THREAD_CHANGED');
    await checkReply(deps.client, thread, record.replyToMessageId);
    await deps.allowedGroup(record.commentChannelId, 'comments.send');
    return thread.group.entity;
}
