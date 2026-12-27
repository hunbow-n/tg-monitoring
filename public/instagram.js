// Вкладка «Instagram»: подключение аккаунта, публикации через Monitor и последние посты.
const $ = id => document.getElementById(id);
const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
};
const date = at => at ? new Date(at).toLocaleString('ru-RU', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'}) : '—';
const TYPES = {reel: 'Рилс', image: 'Фото', carousel: 'Карусель', story: 'Сторис'};
const STATUSES = {
    scheduled: 'запланирована', queued: 'в очереди', processing: 'обрабатывается', published: 'опубликована',
    failed: 'ошибка', cancelled: 'отменена'
};
const STEPS = {uploading: 'загрузка видео', processing_media: 'Instagram обрабатывает медиа', publishing: 'публикация'};

export function initInstagram({api, action, busy}) {
    let status = null, lastKey = '';
    const link = (title, url) => {
        const a = el('a', title);
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        return a;
    };

    function renderStatus() {
        const a = status?.account;
        $('igStatus').replaceChildren();
        if (!a) $('igStatus').textContent = 'Не подключено. Вставьте ключ доступа и ID аккаунта из панели разработчика Meta.';
        else $('igStatus').append(link('@' + a.username, `https://www.instagram.com/${a.username}/`),
            ` · ${a.name || ''} · ключ из ${status.tokenSource === 'env' ? '.env' : 'интерфейса'}`,
            el('br'), `Разрешения: ${a.scopes.length ? a.scopes.join(', ') : 'не удалось прочитать'}`);
        $('igDisconnect').hidden = !a || status.tokenSource === 'env';
        $('igConnect').textContent = a ? 'Переподключить' : 'Подключить';
        if ($('igConnectDetails')) $('igConnectDetails').open = !a;
        if (a) $('igUserId').placeholder = a.id;
        for (const id of ['igPublicationsBox', 'igMediaBox']) $(id).hidden = !a;
    }

    function renderPublications(list) {
        $('igPublications').replaceChildren();
        if (!list.length) $('igPublications').append(el('p', 'Пока пусто. Публикации агентов появятся здесь.', 'empty'));
        for (const p of list.slice(0, 30)) {
            const card = el('div', undefined, 'card');
            const head = el('div', `${TYPES[p.type] || p.type} · ${STATUSES[p.status] || p.status}`, p.status === 'failed' ? 'bad' : '');
            if (p.status === 'processing' && STEPS[p.step]) head.append(` (${STEPS[p.step]})`);
            const meta = el('small', `${p.by === 'owner' ? 'владелец' : 'агент ' + p.by.slice(0, 8)} · создана ${date(p.createdAt)}`
                + (p.publishAt ? ` · выход ${date(p.publishAt)}` : '') + (p.publishedAt ? ` · вышла ${date(p.publishedAt)}` : ''), 'muted');
            card.append(head, meta);
            if (p.caption) card.append(el('p', p.caption.length > 200 ? p.caption.slice(0, 200) + '…' : p.caption));
            if (p.permalink) card.append(link('Открыть в Instagram', p.permalink));
            if (p.error) card.append(el('p', p.error, 'bad'));
            const actions = el('div', undefined, 'actions');
            const button = (text, path) => {
                const b = el('button', text, 'secondary small');
                b.type = 'button';
                b.onclick = () => action(() => busy(b, async () => {
                    await api(`instagram/publications/${p.id}/${path}`, {});
                    await load();
                }));
                actions.append(b);
            };
            if (p.status === 'failed') button('Повторить', 'retry');
            if (['scheduled', 'failed'].includes(p.status)) button('Отменить', 'cancel');
            if (actions.childElementCount) card.append(actions);
            $('igPublications').append(card);
        }
    }

    function renderMedia(list) {
        $('igMedia').replaceChildren();
        if (!list.length) $('igMedia').append(el('p', 'В аккаунте пока нет публикаций.', 'empty'));
        for (const m of list) {
            const card = el('div', undefined, 'card');
            card.append(el('div', `${m.media_product_type === 'REELS' ? 'Рилс' : m.media_type === 'CAROUSEL_ALBUM' ? 'Карусель' : 'Пост'} · ${date(m.timestamp)}`),
                el('small', `❤ ${m.like_count ?? 0} · 💬 ${m.comments_count ?? 0}`, 'muted'));
            if (m.caption) card.append(el('p', m.caption.length > 160 ? m.caption.slice(0, 160) + '…' : m.caption));
            if (m.permalink) card.append(link('Открыть', m.permalink));
            $('igMedia').append(card);
        }
    }

    async function load() {
        status = await api('instagram');
        renderStatus();
        if (!status.connected) return;
        const publications = await api('instagram/publications');
        const k = JSON.stringify(publications);
        if (k !== lastKey) {
            lastKey = k;
            renderPublications(publications.publications);
        }
    }

    $('igRefresh').onclick = () => action(() => busy($('igRefresh'), async () => {
        await load();
        if (status?.connected) renderMedia((await api('instagram/media?limit=12')).media);
    }));
    $('igConnectForm').onsubmit = e => {
        e.preventDefault();
        action(() => busy($('igConnect'), async () => {
            status = await api('instagram/connect', {token: $('igToken').value, userId: $('igUserId').value});
            $('igToken').value = '';
            $('igConnectInfo').textContent = 'Подключено.';
            await load();
            renderMedia((await api('instagram/media?limit=12')).media);
        }), 'igConnectInfo');
    };
    $('igDisconnect').onclick = () => action(() => busy($('igDisconnect'), async () => {
        await api('instagram/disconnect', {});
        await load();
    }), 'igConnectInfo');
    return load;
}
