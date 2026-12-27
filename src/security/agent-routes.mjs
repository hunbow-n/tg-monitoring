import {mergeProvenance} from './policy.mjs';
import {vkOperation} from '../vk/routes.mjs';
import {instagramOperation} from '../instagram/routes.mjs';
import {youtubeOperation} from '../youtube/routes.mjs';

const deny = () => {
    throw Object.assign(new Error('Объект не найден или назначен другому агенту.'), {httpStatus: 403});
};
export const unknownMethod = 'Нет такого метода API. Описание: GET /v1/help.';
export const deliveryOperation = record => record.agentOperation || (record.commentChannelId ? 'comments.send' : 'messages.send');

export function operationFor(req) {
    const p = req.path, m = req.method;
    const vk = vkOperation(p, m);
    if (vk) return vk;
    if (vk === undefined) throw Object.assign(new Error(unknownMethod), {httpStatus: 404});
    const instagram = instagramOperation(p, m);
    if (instagram) return instagram;
    if (instagram === undefined) throw Object.assign(new Error(unknownMethod), {httpStatus: 404});
    const youtube = youtubeOperation(p, m);
    if (youtube) return youtube;
    if (youtube === undefined) throw Object.assign(new Error(unknownMethod), {httpStatus: 404});
    if (/^\/v1\/groups\/[^/]+\/messages\/\d+\/transcription$/.test(p) && m === 'POST') return 'history.read';
    if (/^\/v1\/groups\/[^/]+\/messages\/\d+\/comments$/.test(p) && m === 'POST') return 'comments.send';
    if (/^\/v1\/groups\/[^/]+\/topics(?:\/[^/]+(?:\/move)?)?$/.test(p) && m === 'POST') return 'topics.manage';
    if (/^\/v1\/groups(?:\/[^/]+\/(?:messages(?:\/\d+\/(?:photo|comments|voice))?|history|topics))?$/.test(p) && m === 'GET') return 'history.read';
    if (p === '/v1/resolve' && m === 'GET') return 'peers.resolve';
    if (p === '/v1/messages/delete' && m === 'POST') return 'messages.delete';
    if (p === '/v1/messages/trash' && m === 'POST') return 'messages.trash';
    if (/^\/v1\/content\/posts\/[^/]+\/publish$/.test(p) && m === 'POST') return 'content.publish';
    if (p.startsWith('/v1/content/')) return 'content.prepare';
    if (p === '/v1/analyze' || p.startsWith('/v1/jobs') || p === '/v1/findings') return 'analysis.run';
    if (p.startsWith('/v1/rules')) return 'rules.manage';
    if (p.startsWith('/v1/outbox') && req.principal?.permissions?.includes('comments.send') && !req.principal.permissions.includes('messages.send')) return 'comments.send';
    if (p.startsWith('/v1/messages/') || p.startsWith('/v1/outbox')) return 'messages.send';
    // Иначе опечатка в пути выглядит как отказ в правах.
    throw Object.assign(new Error(unknownMethod), {httpStatus: 404});
}

export function installAgentRoutes({
                                       app, route, agents, state, persist, audit = () => {
    }
                                   }) {
    app.get('/api/agents', (req, res) => res.json({agents: agents.list()}));
    app.post('/api/agents', route(async (req, res) => {
        const result = agents.issue(req.body);
        audit({type: 'agent.issued', actorId: 'owner', result: 'ok'});
        res.json(result);
    }));
    app.post('/api/agents/:id', route(async (req, res) => {
        const agent = agents.update(req.params.id, req.body);
        audit({type: 'agent.updated', actorId: 'owner', result: 'ok'});
        res.json({agent});
    }));
    app.post('/api/agents/:id/revoke', route(async (req, res) => {
        agents.revoke(req.params.id);
        audit({type: 'agent.revoked', actorId: 'owner', result: 'ok'});
        res.json({ok: true});
    }));
    app.post('/api/agents/:id/reissue', route(async (req, res) => {
        const result = agents.reissue(req.params.id);
        audit({type: 'agent.reissued', actorId: 'owner', recipientId: result.agent.id, result: 'ok'});
        res.json(result);
    }));
    app.post('/api/rule-proposals/:id/reject', route(async (req, res) => {
        const p = state.proposals?.find(p => p.id === req.params.id);
        if (!p) deny();
        p.status = 'rejected';
        p.decidedAt = Date.now();
        persist();
        res.json({ok: true});
    }));
}

export function authorizePost(principal, post, {agents, policy}) {
    if (!post || post.agentId !== principal.id) deny();
    const provenance = mergeProvenance(...post.versions.map(v => v.provenance || {unknown: true}));
    for (const id of provenance.groupIds) agents.authorize(principal, {operation: 'content.prepare', groupId: id});
    // Unknown owner/legacy material cannot be disclosed by assignment alone.
    if (provenance.unknown && !post.versions.every(v => v.provenance?.agentIds?.includes(principal.id))) deny();
    // A post without versions (fresh scenario run) discloses nothing yet.
    if (!provenance.unknown && post.versions.length) policy.check({provenance, recipient: principal.id, kind: 'agent'});
}

export function authorizeResource(req, {agents, content, jobs, outgoing, mediaOwners, policy}) {
    const principal = req.principal;
    if (!principal) return;
    let operation = operationFor(req);
    const outgoingId = /^\/v1\/outbox\/([^/]+)/.exec(req.path)?.[1];
    const queued = outgoingId && outgoing.find(r => r.id === outgoingId);
    if (outgoingId) {
        if (queued?.originAgentId !== principal.id) deny();
        operation = deliveryOperation(queued);
    }
    agents.authorize(principal, {operation, groupId: queued?.commentChannelId || queued?.deletion?.groupId});
    const group = /^\/v1\/groups\/([^/]+)\//.exec(req.path)?.[1] || req.body?.groupId;
    if (group) agents.authorize(principal, {operation, groupId: decodeURIComponent(group)});
    const postId = /^\/v1\/content\/posts\/([^/]+)/.exec(req.path)?.[1];
    const taskId = /^\/v1\/content\/tasks\/([^/]+)/.exec(req.path)?.[1];
    const task = taskId && content.tasks.find(t => t.id === taskId);
    if (taskId && task?.agentId !== principal.id) deny();
    // authorizePost denies a missing post or one assigned to another agent.
    const post = postId || task ? content.posts.find(p => p.id === (postId || task.postId)) : null;
    if (postId || task) authorizePost(principal, post, {agents, policy});
    const scenarioId = /^\/v1\/content\/scenarios\/([^/]+)/.exec(req.path)?.[1];
    if (scenarioId) {
        const scenario = content.scenarios.find(s => s.id === scenarioId);
        if (scenario?.agentId !== principal.id) deny();
        for (const source of scenario.sources) if (source.type === 'chat') agents.authorize(principal, {
            operation: 'history.read',
            groupId: source.groupId
        });
    }
    const postsWithMedia = id => content.posts.filter(p => p.agentId === principal.id && p.versions.some(v => v.imageId === id));
    for (const id of [/^\/v1\/content\/media\/([^/]+)/.exec(req.path)?.[1], req.body?.imageId].filter(Boolean)) {
        const owned = postsWithMedia(id);
        if (!owned.length && mediaOwners[id] !== principal.id) deny();
        for (const p of owned) authorizePost(principal, p, {agents, policy});
    }
    for (const source of task?.sources || []) if (source.type === 'chat') agents.authorize(principal, {
        operation: 'history.read',
        groupId: source.groupId
    });
    if (operation === 'content.publish') agents.authorize(principal, {operation, recipient: post?.recipient});
    const jobId = /^\/v1\/jobs\/([^/]+)/.exec(req.path)?.[1];
    if (jobId) {
        const job = jobs.find(j => j.id === jobId);
        if (!job || job.agentId !== principal.id) deny();
        agents.authorize(principal, {operation, groupId: job.groupId});
    }

    if (req.path.startsWith('/v1/messages/')) for (const input of (req.body?.messages || [req.body])) agents.authorize(principal, {
        operation,
        recipient: input?.recipient
    });
}
