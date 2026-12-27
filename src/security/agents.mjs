import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {recipientKey} from '../outbox.mjs';

export const AGENT_PERMISSIONS = ['history.read', 'analysis.run', 'content.prepare', 'rules.manage', 'messages.send', 'comments.send', 'content.publish', 'topics.manage', 'messages.delete', 'messages.trash', 'peers.resolve', 'vk.read', 'vk.publish', 'vk.messages', 'instagram.read', 'instagram.publish', 'instagram.comments', 'instagram.messages', 'youtube.read', 'youtube.publish'];
export const TOKENLESS_AGENT_ID = 'local-tokenless';
const hash = key => createHash('sha256').update(key).digest('hex');
const denied = () => {
    throw Object.assign(new Error('Полномочия агента не разрешают эту операцию.'), {httpStatus: 403});
};

export function createAgents({state, persist, selection = () => [], selectedRecipients = () => [], now = Date.now}) {
    // Revoked keys are deleted; also drop ones revoked before that rule existed.
    state.agents = (state.agents || []).filter(a => !a.revokedAt);
    const tokenlessAgent = () => state.tokenlessAccess === true ? {
        id: TOKENLESS_AGENT_ID, name: 'Локальный агент без токена', tokenless: true,
        permissions: [...AGENT_PERMISSIONS], groupIds: [...selection()],
        recipients: [...new Set([...selection(), ...selectedRecipients()].map(recipientKey))],
        trashChatId: null, expiresAt: now() + 365 * 86400000
    } : null;
    // allChats: the key follows the owner's live selection, so a newly selected chat needs no key change.
    const expand = agent => agent && agent.allChats ? {
        ...agent, groupIds: [...selection()],
        recipients: [...new Set([...selection(), ...selectedRecipients(), ...agent.recipients].map(recipientKey))]
    } : agent;
    const active = id => id === TOKENLESS_AGENT_ID ? tokenlessAgent() : expand(state.agents.find(a => a.id === id && a.expiresAt > now()));
    const publicAgent = ({keyHash, ...agent}) => agent;

    function scope(input) {
        if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80) throw new Error('Укажите имя агента до 80 символов.');
        if (!Array.isArray(input.permissions) || !input.permissions.length || input.permissions.some(p => !AGENT_PERMISSIONS.includes(p))) throw new Error('Укажите допустимые полномочия.');
        if (input.allChats !== undefined && typeof input.allChats !== 'boolean') throw new Error('allChats: true или false.');
        if (input.anyRecipient !== undefined && typeof input.anyRecipient !== 'boolean') throw new Error('anyRecipient: true или false.');
        const allChats = input.allChats === true, groupIds = allChats ? [] : input.groupIds;
        if (!Array.isArray(groupIds) || groupIds.some(id => !selection().includes(id))) throw new Error('Выберите разрешённые чаты.');
        if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now() || input.expiresAt > now() + 366 * 86400000) throw new Error('Срок ключа: не позднее года.');
        const recipients = input.recipients || [];
        if (!Array.isArray(recipients) || recipients.some(r => !recipientKey(r))) throw new Error('Некорректные адресаты.');
        if (input.sendMode !== undefined && !['deny', 'ask', 'allow'].includes(input.sendMode)) throw new Error('Некорректный режим отправки.');
        // Корзина задаётся владельцем в ключе: агент не выбирает, куда уносить удалённое.
        const trashChatId = input.trashChatId || null;
        if (trashChatId !== null && !selection().includes(trashChatId)) throw new Error('Чат-корзина должен быть среди выбранных чатов.');
        if (input.permissions.includes('messages.trash') && !trashChatId) throw new Error('Для «Удалять в корзину» выберите чат-корзину.');
        return {
            trashChatId,
            name: input.name.trim(),
            permissions: [...new Set(input.permissions)],
            allChats,
            // «Все чаты»: писать и править можно любому чату и человеку (по username, ID или телефону),
            // не только отмеченным. Чтение по-прежнему только в разрешённых чатах; режим отправки действует.
            anyRecipient: input.anyRecipient === true,
            groupIds: [...new Set(groupIds)],
            recipients: [...new Set(recipients.map(recipientKey))],
            sendMode: input.sendMode ?? 'allow',
            expiresAt: input.expiresAt
        };
    }

    function authorize(principal, {operation, groupId, recipient} = {}) {
        const current = principal && active(principal.id);
        if (!current || !current.permissions.includes(operation)) denied();
        if (groupId && (!current.groupIds.includes(groupId) || !selection().includes(groupId))) denied();
        // Both sides normalized: also covers allow-lists stored before recipientKey existed.
        if (recipient && !current.anyRecipient && !current.recipients.map(recipientKey).includes(recipientKey(recipient))) denied();
        return current;
    }

    return {
        active, authorize, list: () => [...state.agents.map(publicAgent), ...[tokenlessAgent()].filter(Boolean)],
        tokenlessEnabled: () => state.tokenlessAccess === true,
        setTokenlessAccess(enabled) {
            if (typeof enabled !== 'boolean') throw new Error('enabled: true или false.');
            state.tokenlessAccess = enabled;
            persist();
        },
        authenticate(key) {
            if (key === undefined) return tokenlessAgent();
            if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) return null;
            const digest = hash(key);
            const found = state.agents.find(a => active(a.id) && a.keyHash.length === digest.length && timingSafeEqual(Buffer.from(a.keyHash), Buffer.from(digest)));
            return found ? active(found.id) : null;
        },
        issue(input) {
            const key = randomBytes(32).toString('hex'),
                agent = {id: randomUUID(), keyHash: hash(key), ...scope(input), createdAt: now()};
            state.agents.push(agent);
            persist();
            return {agent: publicAgent(agent), key};
        },
        // Narrows or widens an active key in place; the agent keeps using the same key.
        update(id, input) {
            const agent = state.agents.find(a => a.id === id);
            if (!agent) throw new Error('Агент не найден или ключ отозван.');
            Object.assign(agent, scope({sendMode: agent.sendMode, ...input}), {updatedAt: now()});
            persist();
            return publicAgent(agent);
        },
        reissue(id) {
            const agent = state.agents.find(a => a.id === id);
            if (!agent) throw new Error('Агент не найден или ключ отозван.');
            if (agent.expiresAt <= now()) throw new Error('Срок ключа истёк. Сначала продлите его через «Изменить».');
            const key = randomBytes(32).toString('hex');
            Object.assign(agent, {keyHash: hash(key), updatedAt: now()});
            persist();
            return {agent: publicAgent(agent), key};
        },
        revoke(id) {
            const i = state.agents.findIndex(a => a.id === id);
            if (i < 0) throw new Error('Агент не найден.');
            state.agents.splice(i, 1);
            persist();
        },
        can(principal, context) {
            try {
                authorize(principal, context);
                return true;
            } catch {
                return false;
            }
        },
    };
}
