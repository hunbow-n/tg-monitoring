import {isIP} from 'node:net';

export function recipientId(value) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Получатель: HTTP(S) без credentials/query/fragment.');
    return url.href.replace(/\/+$/, '');
}

export function localRecipient(value) {
    const u = new URL(value), host = u.hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
}

export function secureRecipient(value) {
    const recipient = recipientId(value);
    if (!localRecipient(recipient) && new URL(recipient).protocol !== 'https:') throw new Error('Внешний получатель требует HTTPS.');
    return recipient;
}

export function mergeProvenance(...values) {
    return {
        groupIds: [...new Set(values.flatMap(v => v?.groupIds || []))],
        agentIds: [...new Set(values.flatMap(v => v?.agentIds || []))],
        unknown: values.some(v => !v || v.unknown === true)
    };
}

// agentGroups: chats chosen in an agent's key count as the owner's consent to show them to that agent.
export function createPolicy({state, persist, selection = () => [], agentGroups = () => []}) {
    state.grants ||= [];
    state.revision ||= 0;
    const entry = input => {
        if (!['model', 'image', 'agent'].includes(input.kind) || typeof input.recipient !== 'string' || !input.recipient) throw new Error('Укажите тип получателя и адрес.');
        if (input.groupId !== 'manual' && !selection().includes(input.groupId)) throw new Error('Чат не выбран владельцем.');
        const recipient = input.kind === 'agent' ? input.recipient : secureRecipient(input.recipient);
        return {groupId: input.groupId, recipient, kind: input.kind};
    };
    const same = (a, b) => a.groupId === b.groupId && a.recipient === b.recipient && a.kind === b.kind;
    return {
        grant(input) {
            const value = entry(input);
            if (!state.grants.some(g => same(g, value))) state.grants.push(value);
            state.revision++;
            persist();
        },
        // Matches stored grants as-is: a grant must stay revocable after its chat is deselected.
        revoke(input) {
            state.grants = state.grants.filter(g => !same(g, input));
            state.revision++;
            persist();
        },
        check({provenance, recipient, kind = 'model'}) {
            const target = kind === 'agent' ? recipient : recipientId(recipient);
            for (const id of provenance?.groupIds || []) if (!selection().includes(id)) throw new Error('Чат больше не выбран.');
            if (kind !== 'agent' && localRecipient(target)) return;
            if (!provenance || provenance.unknown) throw new Error('Происхождение материалов не подтверждено владельцем.');
            const own = kind === 'agent' ? agentGroups(target) : [];
            const ids = (provenance.groupIds?.length ? provenance.groupIds : ['manual']).filter(id => !own.includes(id));
            // Selection of every groupId was already checked above.
            for (const groupId of ids) if (!state.grants.some(g => same(g, {
                groupId,
                recipient: target,
                kind
            }))) throw new Error('Владелец не разрешил передачу материалов этому получателю.');
        },
    };
}
