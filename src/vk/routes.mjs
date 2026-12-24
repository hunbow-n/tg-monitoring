// Маршруты ВКонтакте: /api/vk — интерфейс владельца, /v1/vk — агенты по ключу (права vk.read, vk.publish, vk.messages).
export function installVkRoutes({app, route, vk, audit = () => {}, readsMessages = () => true}) {
    const actor = req => req.principal?.id || 'owner';
    const record = (req, type, extra = {}) => audit({type, actorId: actor(req), result: 'ok', ...extra});

    app.post('/api/vk/connect', route(async (req, res) => {
        const status = await vk.connect(req.body);
        vk.start();
        record(req, 'vk.connected');
        res.json(status);
    }));
    app.post('/api/vk/disconnect', route(async (req, res) => {
        res.json(vk.disconnect());
        record(req, 'vk.disconnected');
    }));
    app.post('/api/vk/rss', route(async (req, res) => res.json(await vk.configureRss(req.body))));
    app.post('/api/vk/photos/:id/delete', route(async (req, res) => {
        vk.removePhoto(req.params.id);
        res.json({ok: true});
    }));

    for (const prefix of ['/api/vk', '/v1/vk']) {
        app.get(prefix, (req, res) => res.json(vk.status()));
        app.get(prefix + '/posts', (req, res) => res.json({posts: vk.listPosts()}));
        app.post(prefix + '/posts', route(async (req, res) => {
            const post = await vk.createPost(req.body, actor(req));
            record(req, 'vk.post', {recipientId: String(post.postId)});
            res.json(post);
        }));
        app.post(prefix + '/posts/:postId/comments', route(async (req, res) => {
            const comment = await vk.comment(req.params.postId, req.body);
            record(req, 'vk.comment', {recipientId: String(comment.postId)});
            res.json(comment);
        }));
        app.get(prefix + '/rss', (req, res) => res.json(vk.rss()));
        app.post(prefix + '/rss/posts', route(async (req, res) => {
            const item = await vk.publishRss(req.body, actor(req));
            record(req, 'vk.post', {recipientId: 'rss'});
            res.json(item);
        }));
        app.get(prefix + '/photos', (req, res) => res.json({photos: vk.photos()}));
        app.post(prefix + '/photos', route(async (req, res) => res.json(vk.addPhoto(req.body))));
        app.get(prefix + '/photos/:id/image', route(async (req, res) => {
            const {bytes, type} = await vk.photoBytes(req.params.id);
            res.type(type).send(bytes);
        }));
        // Сообщения в событиях — переписка людей: агенту без права «ВК: переписка» отдаём только посты, комментарии и фото.
        app.get(prefix + '/events', (req, res) => res.json({events: vk.events(req.query).filter(e => !e.type.startsWith('message_') || readsMessages(req))}));
        app.get(prefix + '/conversations', route(async (req, res) => res.json(await vk.conversations(req.query))));
        app.get(prefix + '/conversations/:peerId/history', route(async (req, res) => res.json(await vk.history(req.params.peerId, req.query))));
        app.post(prefix + '/messages', route(async (req, res) => {
            const sent = await vk.sendMessage(req.body);
            record(req, 'vk.message', {recipientId: String(sent.peerId)});
            res.json(sent);
        }));
    }
}

// Какое право агента нужно для запроса к /v1/vk. null — путь не относится к ВК.
export function vkOperation(path, method) {
    if (!path.startsWith('/v1/vk') || (path !== '/v1/vk' && !path.startsWith('/v1/vk/'))) return null;
    if (method === 'POST' && path === '/v1/vk/messages') return 'vk.messages';
    if (method === 'GET' && /^\/v1\/vk\/conversations(?:\/[^/]+\/history)?$/.test(path)) return 'vk.messages';
    if (method === 'POST' && /^\/v1\/vk\/(?:posts|photos|rss\/posts|posts\/\d+\/comments)$/.test(path)) return 'vk.publish';
    if (method === 'GET' && /^\/v1\/vk(?:\/(?:posts|photos|events|rss|photos\/[^/]+\/image))?$/.test(path)) return 'vk.read';
    return undefined;
}
