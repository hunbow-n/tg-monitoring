const types = new Set(['owner.paired', 'owner.login', 'owner.password','owner.logout', 'owner.revoked', 'agent.issued', 'agent.updated', 'agent.reissued','agent.revoked', 'agent.tokenless', 'policy.granted', 'policy.revoked', 'retention.applied', 'topics.changed',
    'owner.denied', 'agent.denied', 'telegram.connected', 'telegram.config', 'selection.changed', 'llm.changed',
    'rule.changed', 'rule.proposed', 'message.queued', 'message.sent', 'message.cancelled', 'message.edited',
    'message.approved', 'message.rejected', 'message.expired',
    'messages.deleted', 'deletion.queued', 'deletion.approved', 'deletion.rejected', 'deletion.expired', 'deletion.finished',
    'findings.deleted', 'message.reacted', 'messages.trashed', 'message.copied',
    'vk.connected', 'vk.disconnected', 'vk.post', 'vk.comment', 'vk.message',
    'instagram.connected', 'instagram.disconnected', 'instagram.upload', 'instagram.publish', 'instagram.comment', 'instagram.comments_toggle',
    'instagram.reply', 'instagram.hide', 'instagram.comment_delete', 'instagram.private_reply', 'instagram.message',
    'youtube.connected', 'youtube.disconnected', 'youtube.upload', 'youtube.publish']);

export function createAudit({state, persist, now = Date.now}) {
    return input => {
        if (!types.has(input.type)) throw new Error('Неизвестное событие аудита.');
        const record = {type: input.type, time: now()};
        for (const name of ['actorId', 'recipientId', 'agentId', 'operationId', 'result']) if (typeof input[name] === 'string' && /^[a-zA-Z0-9:._-]{1,80}$/.test(input[name])) record[name] = input[name];
        state.push(record);
        if (state.length > 2000) state.splice(0, state.length - 2000);
        persist();
        return record;
    };
}
