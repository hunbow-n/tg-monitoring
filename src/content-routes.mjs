import {contentHelp} from './agent-help.mjs';

export function installContentRoutes({
                                         app,
                                         route,
                                         content,
                                         media,
                                         base,
                                         agents,
                                         selection,
                                         canReadPost,
                                         mediaOwners,
                                         persistMediaOwners,
                                         prepareAgentResult
                                     }) {
    const checked = input => {
        media.verify(input.imageId);
        return input;
    };
    app.get('/api/content', (req, res) => res.json(content.list()));
    app.get('/v1/content/help', (req, res) => res.type('text/markdown; charset=utf-8').send(contentHelp(base)));
    for (const prefix of ['/api/content', '/v1/content']) {
        app.get(prefix + '/posts', (req, res) => res.json({posts: content.list().posts.filter(p => !req.principal || canReadPost(req.principal, p))}));
        // Агент видит только сценарии, назначенные ему: так же, как посты и задачи.
        app.get(prefix + '/scenarios', (req, res) => res.json({scenarios: content.list().scenarios.filter(s => !req.principal || s.agentId === req.principal.id)}));
        app.get(prefix + '/posts/:id', route(async (req, res) => res.json(content.publicPost(content.getPost(req.params.id)))));
        app.post(prefix + '/posts', route(async (req, res) => res.json(content.createPost(checked({
            ...req.body,
            agentId: req.principal?.id || null,
            provenance: req.principal ? {
                groupIds: req.principal.groupIds,
                agentIds: [req.principal.id],
                unknown: true
            } : {unknown: true}
        })))));
        app.post(prefix + '/posts/:id/revise', route(async (req, res) => {
            if (prefix.startsWith('/v1/') && req.body.worker && req.body.worker !== 'agent') throw new Error('Контентный агент может заказать доработку только внешнему агенту.');
            res.json(content.revise(req.params.id, req.body));
        }));
        app.post(prefix + '/media', route(async (req, res) => {
            const imageId = media.upload(req.body.base64);
            if (req.principal) {
                mediaOwners[imageId] = req.principal.id;
                persistMediaOwners();
            }
            res.json({imageId});
        }));
        app.get(prefix + '/media/:id', route(async (req, res) => {
            const bytes = media.read(req.params.id);
            res.type(req.params.id.endsWith('.jpg') ? 'image/jpeg' : req.params.id.endsWith('.png') ? 'image/png' : 'image/webp').send(bytes);
        }));
        app.get(prefix + '/tasks', (req, res) => res.json({
            tasks: content.state.tasks.filter(t => t.worker === 'agent' && t.status === 'pending' && (!req.principal || canReadPost(req.principal, content.getPost(t.postId)))).map(t => ({
                ...t,
                claimToken: undefined,
                post: content.publicPost(content.getPost(t.postId))
            }))
        }));
        app.get(prefix + '/tasks/:id', route(async (req, res) => {
            const task = content.state.tasks.find(t => t.id === req.params.id);
            if (!task) return res.sendStatus(404);
            res.json({...task, claimToken: undefined, post: content.publicPost(content.getPost(task.postId))});
        }));
        app.post(prefix + '/tasks/:id/claim', route(async (req, res) => res.json(content.claim(req.params.id, req.body.agent))));
        app.post(prefix + '/tasks/:id/result', route(async (req, res) => {
            const input = await prepareAgentResult(req.params.id, checked(req.body));
            if (req.principal) agents.authorize(req.principal, {operation: 'content.prepare'});
            res.json(content.complete(req.params.id, input, req.body.claimToken));
        }));
        app.post(prefix + '/tasks/:id/fail', route(async (req, res) => {
            const task = content.state.tasks.find(t => t.id === req.params.id);
            if (!task || task.status !== 'running' || task.worker !== 'agent' || !req.body.claimToken || task.claimToken !== req.body.claimToken) return res.sendStatus(409);
            content.cancelTask(task.id);
            task.status = 'failed';
            task.error = String(req.body.error || 'Агент не смог подготовить пост.').slice(0, 500);
            content.persist();
            res.json({ok: true});
        }));
    }
    app.post('/api/content/posts/:id/edit', route(async (req, res) => res.json(content.edit(req.params.id, checked(req.body)))));
    app.post('/api/content/posts/:id/assign', route(async (req, res) => {
        const post = content.getPost(req.params.id);
        if (req.body.agentId) {
            const a = agents.active(req.body.agentId);
            if (!a || !a.permissions.includes('content.prepare')) throw new Error('Агент не активен или не имеет права готовить посты.');
        }
        if (post.version !== req.body.version) throw new Error('Версия изменилась.');
        post.agentId = req.body.agentId || null;
        for (const task of content.state.tasks.filter(t => t.postId === post.id && ['pending', 'running'].includes(t.status))) {
            task.agentId = post.agentId;
            if (task.status === 'running') content.cancelTask(task.id);
        }
        content.persist();
        res.json(content.publicPost(post));
    }));
    app.post('/api/content/posts/:id/confirm-origin', route(async (req, res) => {
        const post = content.getPost(req.params.id);
        if (post.version !== req.body.version) throw new Error('Версия изменилась.');
        if (!Array.isArray(req.body.groupIds) || req.body.groupIds.some(id => !selection().includes(id))) throw new Error('Укажите выбранные источники.');
        for (const version of post.versions) version.provenance = {
            groupIds: [...new Set([...(version.provenance?.groupIds || []), ...req.body.groupIds])],
            agentIds: version.provenance?.agentIds || [],
            unknown: false
        };
        content.persist();
        res.json(content.publicPost(post));
    }));
    app.post('/api/content/posts/:id/restore', route(async (req, res) => res.json(content.restore(req.params.id, req.body))));
    app.post('/api/content/posts/:id/archive', route(async (req, res) => res.json(content.archive(req.params.id, req.body))));
    app.post('/api/content/posts/:id/publish', route(async (req, res) => res.json(await content.publish(req.params.id, req.body))));
    app.post('/v1/content/posts/:id/publish', route(async (req, res) => res.json(await content.publish(req.params.id, req.body))));
    app.post('/api/content/posts/:id/cancel-delivery', route(async (req, res) => res.json(content.cancelDelivery(req.params.id, req.body))));
    app.post('/api/content/tasks/:id/cancel', route(async (req, res) => res.json(content.cancelTask(req.params.id))));
    app.post('/api/content/scenarios', route(async (req, res) => {
        if (req.body.worker === 'agent' && !agents.active(req.body.agentId)) throw new Error('Выберите активного агента.');
        return res.json(content.saveScenario(req.body));
    }));
    app.post('/api/content/scenarios/:id', route(async (req, res) => res.json(content.saveScenario(req.body, req.params.id))));
    // Назначение существующего сценария проверено authorizeResource до вызова маршрута.
    const saveAgentScenario = (req, res) => {
        const previous = req.params.id ? content.state.scenarios.find(s => s.id === req.params.id) : null;
        const input = {...previous, ...req.body};
        if ((input.worker && input.worker !== 'agent') || (Object.hasOwn(req.body, 'agentId') && req.body.agentId !== req.principal.id)) {
            throw Object.assign(new Error('Агент может сохранять сценарии только для себя с исполнителем agent.'), {httpStatus: 403});
        }
        input.worker = 'agent';
        input.agentId = req.principal.id;
        for (const source of Array.isArray(input.sources) ? input.sources : []) if (source?.type === 'chat') agents.authorize(req.principal, {
            operation: 'history.read', groupId: source.groupId
        });
        res.json(content.saveScenario(input, req.params.id));
    };
    app.post('/v1/content/scenarios', route(saveAgentScenario));
    app.post('/v1/content/scenarios/:id', route(saveAgentScenario));
    app.post('/api/content/scenarios/:id/run', route(async (req, res) => res.json(content.runScenario(req.params.id))));
    // Право и назначение сценария агенту проверяет authorizeResource; запускать — только по поручению владельца.
    app.post('/v1/content/scenarios/:id/run', route(async (req, res) => res.json(content.runScenario(req.params.id, 'agent'))));
}
