// Вкладка «YouTube»: подключение канала через Google и загрузки через Monitor.
const $ = id => document.getElementById(id);
const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
};
const date = at => at ? new Date(at).toLocaleString('ru-RU', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'}) : '—';
const STATUSES = {queued: 'в очереди', processing: 'загружается', published: 'загружено', failed: 'ошибка', cancelled: 'отменено'};
const STEPS = {downloading: 'скачивание по ссылке', checking: 'проверка Shorts', uploading: 'загрузка в YouTube'};
const PRIVACY = {public: 'открытое', unlisted: 'по ссылке', private: 'приватное'};

export function initYoutube({api, action, busy}) {
    let status = null, lastKey = '';
    const link = (title, url) => {
        const a = el('a', title);
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        return a;
    };

    function renderStatus() {
        const c = status?.channel;
        $('ytStatus').replaceChildren();
        if (c) $('ytStatus').append(link(c.title || c.id, `https://www.youtube.com/channel/${c.id}`),
            c.customUrl ? ` · ${c.customUrl}` : '', ` · ключи из ${status.clientSource === 'env' ? '.env' : 'интерфейса'}`);
        else if (status?.connecting) $('ytStatus').textContent = 'Ждём входа в окне Google…';
        else $('ytStatus').textContent = 'Не подключено.';
        if (status?.connectError && !c) $('ytStatus').append(el('br'), el('span', status.connectError, 'bad'));
        $('ytClientFields').hidden = status?.clientSource === 'env';
        $('ytDisconnect').hidden = !c;
        $('ytConnect').textContent = c ? 'Переподключить' : 'Подключить';
        if ($('ytConnectDetails')) $('ytConnectDetails').open = !c;
        $('ytPublicationsBox').hidden = !c;
    }

    function renderPublications(list) {
        $('ytPublications').replaceChildren();
        if (!list.length) $('ytPublications').append(el('p', 'Пока пусто. Загрузки агентов появятся здесь.', 'empty'));
        for (const p of list.slice(0, 30)) {
            const card = el('div', undefined, 'card');
            const head = el('div', `${p.meta.shorts ? 'Shorts' : 'Видео'} · ${STATUSES[p.status] || p.status}`, p.status === 'failed' ? 'bad' : '');
            if (p.status === 'processing' && STEPS[p.step]) head.append(` (${STEPS[p.step]})`);
            const privacy = p.publishAt ? `выйдет ${date(p.publishAt)}` : PRIVACY[p.meta.privacyStatus];
            const meta = el('small', `${p.by === 'owner' ? 'владелец' : 'агент ' + p.by.slice(0, 8)} · создано ${date(p.createdAt)} · ${privacy}`
                + (p.publishedAt ? ` · загружено ${date(p.publishedAt)}` : ''), 'muted');
            card.append(head, meta, el('p', p.meta.title));
            if (p.url) card.append(link('Открыть на YouTube', p.url));
            if (p.error) card.append(el('p', p.error, 'bad'));
            if (p.status === 'failed') {
                const actions = el('div', undefined, 'actions');
                for (const [text, path] of [['Повторить', 'retry'], ['Отменить', 'cancel']]) {
                    const b = el('button', text, 'secondary small');
                    b.type = 'button';
                    b.onclick = () => action(() => busy(b, async () => {
                        await api(`youtube/publications/${p.id}/${path}`, {});
                        await load();
                    }));
                    actions.append(b);
                }
                card.append(actions);
            }
            $('ytPublications').append(card);
        }
    }

    async function load() {
        status = await api('youtube');
        renderStatus();
        if (!status.connected) return;
        const publications = await api('youtube/publications');
        const k = JSON.stringify(publications);
        if (k !== lastKey) {
            lastKey = k;
            renderPublications(publications.publications);
        }
    }

    $('ytRefresh').onclick = () => action(() => busy($('ytRefresh'), load));
    $('ytConnectForm').onsubmit = e => {
        e.preventDefault();
        // Окно открываем сразу по клику: после await браузер счёл бы его всплывающей рекламой.
        const popup = window.open('about:blank', '_blank');
        action(() => busy($('ytConnect'), async () => {
            try {
                const {authUrl} = await api('youtube/connect', {clientId: $('ytClientId').value, clientSecret: $('ytClientSecret').value});
                $('ytClientSecret').value = '';
                if (popup) popup.location.href = authUrl;
                else window.location.assign(authUrl);
                $('ytConnectInfo').textContent = 'Войдите в окне Google и разрешите доступ.';
                await load();
            } catch (error) {
                popup?.close();
                throw error;
            }
        }), 'ytConnectInfo');
    };
    $('ytDisconnect').onclick = () => action(() => busy($('ytDisconnect'), async () => {
        await api('youtube/disconnect', {});
        await load();
    }), 'ytConnectInfo');
    return load;
}
