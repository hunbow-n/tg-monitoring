// Маршруты YouTube: /api/youtube — интерфейс владельца, /v1/youtube — агенты по ключу.
// Права агента: youtube.read, youtube.publish. Подключение канала — только владелец.
export function installYoutubeRoutes({app, route, youtube, audit = () => {}}) {
    const actor = req => req.principal?.id || 'owner';
    const scope = req => req.principal ? {by: req.principal.id} : {};
    const record = (req, type, extra = {}) => audit({type, actorId: actor(req), result: 'ok', ...extra});

    app.post('/api/youtube/connect', route(async (req, res) => res.json(await youtube.connect(req.body))));
    app.post('/api/youtube/disconnect', route(async (req, res) => {
        res.json(youtube.disconnect());
        record(req, 'youtube.disconnected');
    }));

    for (const prefix of ['/api/youtube', '/v1/youtube']) {
        app.get(prefix, (req, res) => res.json(youtube.status()));
        // Видео — сырыми байтами (Content-Type: video/mp4), не JSON.
        app.post(prefix + '/uploads', route(async (req, res) => {
            const length = req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length']);
            const upload = await youtube.saveUpload(req, {by: actor(req), size: length});
            record(req, 'youtube.upload', {recipientId: upload.id});
            res.json(upload);
        }));
        app.get(prefix + '/publications', (req, res) => res.json({publications: youtube.publications(scope(req))}));
        app.post(prefix + '/publications', route(async (req, res) => {
            const publication = youtube.publish(req.body, actor(req));
            record(req, 'youtube.publish', {recipientId: publication.id});
            res.json(publication);
        }));
        app.get(prefix + '/publications/:id', route(async (req, res) => res.json(youtube.publication(req.params.id, scope(req)))));
        app.post(prefix + '/publications/:id/cancel', route(async (req, res) => res.json(youtube.cancel(req.params.id, scope(req)))));
        app.post(prefix + '/publications/:id/retry', route(async (req, res) => res.json(youtube.retry(req.params.id, scope(req)))));
        app.get(prefix + '/videos/:id', route(async (req, res) => res.json(await youtube.video(req.params.id))));
    }
}

// Какое право агента нужно для запроса к /v1/youtube. null — путь не относится к YouTube, undefined — нет такого метода.
export function youtubeOperation(path, method) {
    if (path !== '/v1/youtube' && !path.startsWith('/v1/youtube/')) return null;
    const p = path.slice('/v1/youtube'.length);
    if (method === 'GET' && /^(?:|\/publications(?:\/[\w-]+)?|\/videos\/[\w-]{11})$/.test(p)) return 'youtube.read';
    if (method === 'POST' && /^\/(?:uploads|publications(?:\/[\w-]+\/(?:cancel|retry))?)$/.test(p)) return 'youtube.publish';
    return undefined;
}
