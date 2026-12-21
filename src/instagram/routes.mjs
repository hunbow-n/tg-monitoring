// Маршруты Instagram: /api/instagram — интерфейс владельца, /v1/instagram — агенты по ключу.
// Права агента: instagram.read, instagram.publish, instagram.comments, instagram.messages.
export function installInstagramRoutes({app, route, instagram, audit = () => {}}) {
    const actor = req => req.principal?.id || 'owner';
    // Агент видит только свои публикации и загрузки, владелец — все.
    const scope = req => req.principal ? {by: req.principal.id} : {};
    const record = (req, type, extra = {}) => audit({type, actorId: actor(req), result: 'ok', ...extra});

    app.post('/api/instagram/connect', route(async (req, res) => {
        const status = await instagram.connect(req.body);
        instagram.start();
        record(req, 'instagram.connected');
        res.json(status);
    }));
    app.post('/api/instagram/disconnect', route(async (req, res) => {
        res.json(instagram.disconnect());
        record(req, 'instagram.disconnected');
    }));

    for (const prefix of ['/api/instagram', '/v1/instagram']) {
        app.get(prefix, (req, res) => res.json(instagram.status()));
        app.get(prefix + '/profile', route(async (req, res) => res.json(await instagram.profile())));

        // Видео — сырыми байтами (Content-Type: video/mp4), не JSON: рилс бывает в сотни мегабайт.
        app.post(prefix + '/uploads', route(async (req, res) => {
            const length = req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length']);
            const upload = await instagram.saveUpload(req, {by: actor(req), size: length});
            record(req, 'instagram.upload', {recipientId: upload.id});
            res.json(upload);
        }));
        app.get(prefix + '/publications', (req, res) => res.json({publications: instagram.publications(scope(req))}));
        app.post(prefix + '/publications', route(async (req, res) => {
            const publication = instagram.publish(req.body, actor(req));
            record(req, 'instagram.publish', {recipientId: publication.id});
            res.json(publication);
        }));
        app.get(prefix + '/publications/:id', route(async (req, res) => res.json(instagram.publication(req.params.id, scope(req)))));
        app.post(prefix + '/publications/:id/cancel', route(async (req, res) => res.json(instagram.cancel(req.params.id, scope(req)))));
        app.post(prefix + '/publications/:id/retry', route(async (req, res) => res.json(instagram.retry(req.params.id, scope(req)))));

        app.get(prefix + '/media', route(async (req, res) => res.json(await instagram.media(req.query))));
        app.get(prefix + '/media/:id', route(async (req, res) => res.json(await instagram.mediaItem(req.params.id))));
        app.get(prefix + '/media/:id/insights', route(async (req, res) => res.json(await instagram.insights(req.params.id, req.query))));
        app.get(prefix + '/media/:id/comments', route(async (req, res) => res.json(await instagram.comments(req.params.id, req.query))));
        app.post(prefix + '/media/:id/comments', route(async (req, res) => {
            const comment = await instagram.commentOnMedia(req.params.id, req.body, actor(req));
            record(req, 'instagram.comment', {recipientId: comment.mediaId});
            res.json(comment);
        }));
        app.post(prefix + '/media/:id/comments-enabled', route(async (req, res) => {
            const result = await instagram.setCommentsEnabled(req.params.id, req.body?.enabled);
            record(req, 'instagram.comments_toggle', {recipientId: result.mediaId});
            res.json(result);
        }));

        app.get(prefix + '/comments', route(async (req, res) => res.json(await instagram.recentComments(req.query))));
        app.post(prefix + '/comments/:id/replies', route(async (req, res) => {
            const reply = await instagram.reply(req.params.id, req.body, actor(req));
            record(req, 'instagram.reply', {recipientId: reply.commentId});
            res.json(reply);
        }));
        app.post(prefix + '/comments/:id/hide', route(async (req, res) => {
            const result = await instagram.hide(req.params.id, req.body?.hidden);
            record(req, 'instagram.hide', {recipientId: result.commentId});
            res.json(result);
        }));
        app.post(prefix + '/comments/:id/delete', route(async (req, res) => {
            const result = await instagram.deleteComment(req.params.id);
            record(req, 'instagram.comment_delete', {recipientId: result.commentId});
            res.json(result);
        }));
        app.post(prefix + '/comments/:id/private-reply', route(async (req, res) => {
            const result = await instagram.privateReply(req.params.id, req.body, actor(req));
            record(req, 'instagram.private_reply', {recipientId: result.commentId});
            res.json(result);
        }));

        app.get(prefix + '/conversations', route(async (req, res) => res.json(await instagram.conversations(req.query))));
        app.get(prefix + '/conversations/:id/messages', route(async (req, res) => res.json(await instagram.messages(req.params.id, req.query))));
        app.post(prefix + '/messages', route(async (req, res) => {
            const sent = await instagram.sendMessage(req.body, actor(req));
            record(req, 'instagram.message', {recipientId: sent.recipientId});
            res.json(sent);
        }));
    }
}

// Какое право агента нужно для запроса к /v1/instagram. null — путь не относится к Instagram, undefined — нет такого метода.
export function instagramOperation(path, method) {
    if (path !== '/v1/instagram' && !path.startsWith('/v1/instagram/')) return null;
    const p = path.slice('/v1/instagram'.length);
    if (method === 'GET') {
        if (/^(?:|\/profile|\/publications(?:\/[\w-]+)?|\/media(?:\/\d+(?:\/(?:insights|comments))?)?|\/comments)$/.test(p)) return 'instagram.read';
        if (/^\/conversations(?:\/[\w-]+\/messages)?$/.test(p)) return 'instagram.messages';
    }
    if (method === 'POST') {
        if (/^\/(?:uploads|publications(?:\/[\w-]+\/(?:cancel|retry))?)$/.test(p)) return 'instagram.publish';
        if (/^\/(?:media\/\d+\/(?:comments|comments-enabled)|comments\/\d+\/(?:replies|hide|delete))$/.test(p)) return 'instagram.comments';
        if (/^\/(?:messages|comments\/\d+\/private-reply)$/.test(p)) return 'instagram.messages';
    }
    return undefined;
}
