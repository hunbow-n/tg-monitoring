const $ = id => document.getElementById(id);
const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
};
const date = at => at ? new Date(at).toLocaleString('ru-RU', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'}) : '—';
const EVENT_NAMES = {
    message_new: 'Сообщение', message_reply: 'Ответ группы', message_edit: 'Сообщение изменено', message_allow: 'Разрешил сообщения',
    message_deny: 'Запретил сообщения', wall_post_new: 'Новый пост', wall_reply_new: 'Комментарий', wall_reply_edit: 'Комментарий изменён',
    wall_reply_delete: 'Комментарий удалён', photo_new: 'Новое фото', group_join: 'Вступил', group_leave: 'Вышел'
};
const store = {
    get: k => {
        try {
            return localStorage.getItem(k);
        } catch {
            return null;
        }
    }, set: (k, v) => {
        try {
            localStorage.setItem(k, v);
        } catch { /* без хранилища */
        }
    }
};

export function initVk({api, action, busy, toast}) {
    let status = null, photos = [], chosen = [], lastKey = {};
    const changed = (name, data) => {
        const k = JSON.stringify(data);
        if (lastKey[name] === k) return false;
        lastKey[name] = k;
        return true;
    };
    const link = (title, url) => {
        const a = el('a', title);
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        return a;
    };
    const button = (text, fn, cls = 'secondary small') => {
        const b = el('button', text, cls);
        b.type = 'button';
        b.onclick = () => action(() => busy(b, fn));
        return b;
    };
    const key = () => 'ui:' + crypto.randomUUID();

    function renderStatus() {
        const c = status?.community;
        const scopes = {wall: 'стена', photos: 'фото', messages: 'сообщения', manage: 'управление', docs: 'файлы', stories: 'истории', market: 'товары'};
        $('vkStatus').replaceChildren();
        if (!c) {
            $('vkStatus').textContent = 'Не подключено. Вставьте ключ сообщества.';
        } else {
            $('vkStatus').append(link(c.name, `https://vk.ru/${c.screenName}`),
                ` · права: ${c.scopes.map(s => scopes[s] || s).join(', ')} · ключ из ${status.tokenSource === 'env' ? '.env' : 'интерфейса'}`);
            const lp = status.longPoll;
            $('vkStatus').append(el('br'), lp.enabled ? `События: включены${lp.lastEventAt ? ', последнее ' + date(lp.lastEventAt) : ''}` : 'События: выключены', lp.error ? el('span', ' · ' + lp.error, 'bad') : '');
        }
        $('vkDisconnect').hidden = !c || status.tokenSource === 'env';
        $('vkConnect').textContent = c ? 'Переподключить' : 'Подключить';
        if ($('vkConnectDetails')) $('vkConnectDetails').open = !c;
        if ($('vkWorkspace')) $('vkWorkspace').hidden = !c;
        for (const id of ['vkComposer', 'vkRssBox', 'vkLibrary', 'vkPostsBox', 'vkEventsBox']) $(id).hidden = !c;
    }

    function renderChosen() {
        $('vkPostPhotos').textContent = chosen.length ? `выбрано ${chosen.length}: ${chosen.join(', ')}` : 'не выбраны — отметьте в библиотеке ниже (до 10)';
        for (const box of $('vkPhotos').querySelectorAll('input[type=checkbox]')) box.checked = chosen.includes(box.value);
    }

    function renderPhotos() {
        if (!changed('photos', photos)) return renderChosen();
        $('vkPhotos').replaceChildren();
        if (!photos.length) $('vkPhotos').append(el('p', 'Пока пусто. Загрузите фото в альбом группы или добавьте ссылку.', 'empty'));
        for (const p of photos) {
            const card = el('div', undefined, 'card vk-photo');
            if (p.url) {
                const img = el('img');
                img.loading = 'lazy';
                img.alt = p.note || p.id;
                img.src = `/api/vk/photos/${encodeURIComponent(p.id)}/image`;
                card.append(img);
            }
            const pick = el('label', undefined, 'check'), box = el('input');
            box.type = 'checkbox';
            box.value = p.id;
            box.onchange = () => {
                chosen = box.checked ? [...chosen, p.id].slice(0, 10) : chosen.filter(id => id !== p.id);
                renderChosen();
            };
            pick.append(box, ' в пост');
            card.append(pick, el('small', `${p.note || p.id}${p.usedIn?.length ? ` · был в ${p.usedIn.length} пост.` : ''}`));
            card.append(button('Убрать', async () => {
                await api(`vk/photos/${encodeURIComponent(p.id)}/delete`, {});
                chosen = chosen.filter(id => id !== p.id);
                await load();
            }));
            $('vkPhotos').append(card);
        }
        renderChosen();
    }

    function renderPosts(posts) {
        if (!changed('posts', posts)) return;
        $('vkPosts').replaceChildren();
        if (!posts.length) $('vkPosts').append(el('p', 'Постов из Monitor ещё не было.', 'empty'));
        for (const p of posts.slice(0, 50)) {
            const card = el('div', undefined, 'card');
            card.append(el('p', `${p.status === 'scheduled' ? 'Запланирован на ' + date(p.publishAt) : 'Опубликован ' + date(p.publishedAt || p.createdAt)} · ${p.by === 'owner' ? 'вы' : 'агент ' + p.by}${p.photoIds.length ? ` · фото: ${p.photoIds.length}` : ''}`, 'muted'));
            card.append(el('p', p.text.length > 300 ? p.text.slice(0, 300) + '…' : p.text), link('Открыть в VK', p.link));
            $('vkPosts').append(card);
        }
    }

    function replyForm(ev) {
        const form = el('form', undefined, 'filters'), input = el('input'), send = el('button', 'Ответить', 'secondary small');
        input.required = true;
        input.maxLength = 4000;
        input.placeholder = ev.type === 'wall_reply_new' ? 'Ответ от имени группы' : 'Сообщение от имени группы';
        form.append(input, send);
        form.onsubmit = e => {
            e.preventDefault();
            action(() => busy(send, async () => {
                if (ev.type === 'wall_reply_new') await api(`vk/posts/${ev.postId}/comments`, {text: input.value, replyToComment: ev.commentId, idempotencyKey: key()});
                else await api('vk/messages', {peerId: ev.peerId, text: input.value, idempotencyKey: key()});
                input.value = '';
                toast('Отправлено от имени группы.');
            }));
        };
        return form;
    }

    function renderEvents(events) {
        const seen = Number(store.get('vkSeen') || 0), incoming = events.filter(e => ['message_new', 'wall_reply_new'].includes(e.type));
        if (location.hash.startsWith('#vk') && incoming.length) store.set('vkSeen', String(Math.max(...incoming.map(e => e.at))));
        const fresh = incoming.filter(e => e.at > Number(store.get('vkSeen') || seen)).length;
        $('vkBadge').hidden = !fresh;
        $('vkBadge').textContent = fresh;
        if (!changed('events', events)) return;
        $('vkEvents').replaceChildren();
        if (!events.length) $('vkEvents').append(el('p', 'Событий пока нет.', 'empty'));
        for (const e of [...events].reverse().slice(0, 100)) {
            const card = el('div', undefined, 'card');
            const who = e.fromId ? link(e.fromId > 0 ? `id${e.fromId}` : 'группа', e.fromId > 0 ? `https://vk.ru/id${e.fromId}` : `https://vk.ru/club${-e.fromId}`) : '';
            const head = el('p', undefined, 'muted');
            head.append(`${EVENT_NAMES[e.type] || e.type} · ${date(e.at)} · `, who);
            if (e.postId && status?.community) head.append(' · ', link('пост ' + e.postId, `https://vk.ru/wall-${status.community.id}_${e.postId}${e.commentId ? '?reply=' + e.commentId : ''}`));
            card.append(head);
            if (e.text) card.append(el('p', e.text));
            if (e.attachments?.length) card.append(el('small', 'Вложения: ' + e.attachments.join(', ')));
            if (e.type === 'wall_reply_new' || (e.type === 'message_new' && !e.outgoing)) card.append(replyForm(e));
            $('vkEvents').append(card);
        }
    }

    function renderRss(rss) {
        if (!changed('rss', rss)) return;
        $('vkRssStatus').replaceChildren(rss.configured
            ? link(rss.feedUrl, rss.feedUrl)
            : 'Не настроено: откройте «Настройка ленты».');
        if (rss.configured) $('vkRssStatus').append(` · ${rss.repo} · токен из ${rss.tokenSource === 'env' ? '.env' : 'интерфейса'}`);
        $('vkRssPostForm').hidden = !rss.configured;
        $('vkRssSetup').open ||= !rss.configured;
        if (rss.repo && !$('vkRssRepo').value) {
            $('vkRssRepo').value = rss.repo;
            $('vkRssBranch').value = rss.branch || '';
            $('vkRssBase').value = rss.baseUrl || '';
        }
        $('vkRssItems').replaceChildren(...rss.items.slice(0, 20).map(item => {
            const card = el('div', undefined, 'card');
            card.append(el('p', `В ленте с ${date(item.createdAt)} · ${item.by === 'owner' ? 'вы' : 'агент ' + item.by}${item.image ? ' · с картинкой' : ''}`, 'muted'),
                el('p', (item.title ? item.title + '\n' : '') + (item.text.length > 300 ? item.text.slice(0, 300) + '…' : item.text)),
                link('Страница записи', `${rss.baseUrl}/${item.page}`));
            return card;
        }));
    }

    async function load() {
        status = await api('vk');
        renderStatus();
        if (!status.connected) return;
        const [library, posts, events, rss] = await Promise.all([api('vk/photos'), api('vk/posts'), api('vk/events'), api('vk/rss')]);
        renderRss(rss);
        photos = library.photos;
        chosen = chosen.filter(id => photos.some(p => p.id === id));
        renderPhotos();
        renderPosts(posts.posts);
        renderEvents(events.events);
    }

    $('vkRefresh').onclick = () => action(load);
    $('vkConnectForm').onsubmit = e => {
        e.preventDefault();
        action(() => busy($('vkConnect'), async () => {
            status = await api('vk/connect', {token: $('vkToken').value});
            $('vkToken').value = '';
            $('vkConnectInfo').textContent = 'Подключено.';
            await load();
        }), 'vkConnectInfo');
    };
    $('vkDisconnect').onclick = () => action(() => busy($('vkDisconnect'), async () => {
        await api('vk/disconnect', {});
        await load();
    }), 'vkConnectInfo');
    $('vkPhotoForm').onsubmit = e => {
        e.preventDefault();
        action(async () => {
            await api('vk/photos', {link: $('vkPhotoLink').value, note: $('vkPhotoNote').value});
            $('vkPhotoLink').value = $('vkPhotoNote').value = '';
            $('vkPhotoInfo').textContent = 'Добавлено.';
            await load();
        }, 'vkPhotoInfo');
    };
    $('vkPostForm').onsubmit = e => {
        e.preventDefault();
        action(() => busy($('vkPostSubmit'), async () => {
            const at = $('vkPostAt').value;
            const post = await api('vk/posts', {
                text: $('vkPostText').value, photoIds: chosen, idempotencyKey: key(),
                ...(at ? {publishAt: new Date(at).toISOString()} : {})
            });
            $('vkPostText').value = $('vkPostAt').value = '';
            chosen = [];
            $('vkPostInfo').textContent = post.status === 'scheduled' ? 'Запланирован в отложенные записи VK.' : 'Опубликован.';
            await load();
        }), 'vkPostInfo');
    };
    $('vkRssForm').onsubmit = e => {
        e.preventDefault();
        action(() => busy($('vkRssSave'), async () => {
            await api('vk/rss', {repo: $('vkRssRepo').value, branch: $('vkRssBranch').value, baseUrl: $('vkRssBase').value, token: $('vkRssToken').value});
            $('vkRssToken').value = '';
            $('vkRssInfo').textContent = 'Сохранено, доступ к репозиторию проверен.';
            await load();
        }), 'vkRssInfo');
    };
    $('vkRssPostForm').onsubmit = e => {
        e.preventDefault();
        action(() => busy($('vkRssSubmit'), async () => {
            const file = $('vkRssImage').files[0];
            const imageBase64 = file ? await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result).split(',')[1]);
                reader.onerror = () => reject(new Error('Не удалось прочитать картинку.'));
                reader.readAsDataURL(file);
            }) : undefined;
            await api('vk/rss/posts', {text: $('vkRssText').value, imageBase64, idempotencyKey: key()});
            $('vkRssText').value = '';
            $('vkRssImage').value = '';
            $('vkRssPostInfo').textContent = 'В ленте. VK заберёт пост сам.';
            await load();
        }), 'vkRssPostInfo');
    };
    return load;
}
