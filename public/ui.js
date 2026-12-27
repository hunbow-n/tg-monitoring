// AIANT Monitor — App Shell, Theme, Drawers (<dialog>), Command Palette (⌘K),
// Sub-tabs, Live Telegram Markdown Preview, Lightbox & Keyboard Triage

const TAB_TITLES = {
    findings: 'Находки',
    rules: 'Правила мониторинга',
    chats: 'Чаты Telegram',
    content: 'Контент-студия',
    vk: 'ВКонтакте',
    instagram: 'Instagram',
    youtube: 'YouTube',
    outgoing: 'Отправка и подтверждения',
    tools: 'Сервис',
    agents: 'Агенты и доступ',
    settings: 'Настройки'
};

const drawerSyncers = [];
let dynamicCommandProvider = null;

export function registerCommandSources(fn) {
    dynamicCommandProvider = fn;
}

export function emptyState({icon = 'ic-sparkles', title, text, ctaText, onCta}) {
    const box = document.createElement('div');
    box.className = 'empty-state';
    const icWrap = document.createElement('span');
    icWrap.className = 'empty-state-icon';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon-svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#' + icon);
    svg.append(use);
    icWrap.append(svg);
    const strong = document.createElement('strong');
    strong.textContent = title;
    const p = document.createElement('p');
    p.textContent = text;
    box.append(icWrap, strong, p);
    if (ctaText && onCta) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = ctaText;
        btn.onclick = onCta;
        box.append(btn);
    }
    return box;
}

export function syncPageTitle(tab) {
    const el = document.getElementById('pageTitle');
    if (el) el.textContent = TAB_TITLES[tab] || 'AIANT Monitor';
    document.body.classList.remove('nav-open');
    for (const sync of drawerSyncers) sync();
}

export function initUiEnhancements() {
    initThemeSwitcher();
    initMobileNav();
    initSubtabs();
    initDrawerSync();
    initCommandPalette();
    initContentEditorEnhancements();
    initSegmentedSelect('findingImportance', 'findingImportancePills');
    initSegmentedSelect('contentFilter', 'contentFilterPills');
    initSecretReveal();
    initToolsApiCard();
    initLightbox();
    initFindingsKeyboardTriage();
}

function initThemeSwitcher() {
    const key = 'aiant-theme';
    const root = document.documentElement;
    const buttons = [...document.querySelectorAll('#themeSwitch button[data-theme]')];
    const apply = mode => {
        if (mode === 'light' || mode === 'dark') root.dataset.theme = mode;
        else delete root.dataset.theme;
        for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.theme === mode));
        try { localStorage.setItem(key, mode); } catch { /* ignore */ }
    };
    let saved = 'auto';
    try { saved = localStorage.getItem(key) || 'auto'; } catch { /* ignore */ }
    apply(['auto', 'light', 'dark'].includes(saved) ? saved : 'auto');
    for (const b of buttons) {
        b.addEventListener('click', () => apply(b.dataset.theme));
    }
}

function initMobileNav() {
    const toggle = document.getElementById('menuToggle');
    const close = document.getElementById('sidebarClose');
    const backdrop = document.getElementById('sidebarBackdrop');
    const setOpen = open => {
        document.body.classList.toggle('nav-open', open);
        if (toggle) toggle.setAttribute('aria-expanded', String(open));
    };
    toggle?.addEventListener('click', () => setOpen(!document.body.classList.contains('nav-open')));
    close?.addEventListener('click', () => setOpen(false));
    backdrop?.addEventListener('click', () => setOpen(false));
    document.getElementById('tabs')?.addEventListener('click', e => {
        if (e.target.closest('a')) setOpen(false);
    });
    window.addEventListener('keydown', e => {
        if (e.key === 'Escape' && document.body.classList.contains('nav-open')) setOpen(false);
    });
}

function initSubtabs() {
    for (const bar of document.querySelectorAll('.subtabs[data-subtabs]')) {
        const group = bar.dataset.subtabs;
        const buttons = [...bar.querySelectorAll('button[data-subtab]')];
        const panels = [...document.querySelectorAll(`[data-subtab-group="${group}"]`)];
        const activate = key => {
            for (const b of buttons) b.setAttribute('aria-selected', String(b.dataset.subtab === key));
            for (const p of panels) p.hidden = p.dataset.subtabPanel !== key;
        };
        for (const b of buttons) {
            b.addEventListener('click', () => activate(b.dataset.subtab));
        }
        const initial = buttons.find(b => b.getAttribute('aria-selected') === 'true')?.dataset.subtab || buttons[0]?.dataset.subtab;
        if (initial) activate(initial);
    }
}

export function selectSubtab(group, key) {
    const btn = document.querySelector(`.subtabs[data-subtabs="${group}"] button[data-subtab="${key}"]`);
    if (btn) btn.click();
}

// Syncs native <dialog> drawers/modals with existing `.hidden = true/false` business logic.
function initDrawerSync() {
    const bindDialog = (dialog, watchedEl) => {
        const closeBtnId = dialog.dataset.closeBtn;
        const sync = () => {
            const ancestorHidden = !!dialog.parentElement?.closest('[hidden]');
            const shouldOpen = !watchedEl.hidden && !ancestorHidden;
            if (shouldOpen && !dialog.open) {
                try { dialog.showModal(); } catch { /* ignore if already open */ }
            } else if (!shouldOpen && dialog.open) {
                dialog.close();
            }
        };
        drawerSyncers.push(sync);
        const observer = new MutationObserver(sync);
        observer.observe(watchedEl, {attributes: true, attributeFilter: ['hidden']});

        const requestClose = () => {
            const btn = closeBtnId && document.getElementById(closeBtnId);
            if (btn) btn.click();
            else watchedEl.hidden = true;
        };

        dialog.addEventListener('cancel', e => {
            e.preventDefault();
            requestClose();
        });
        dialog.addEventListener('click', e => {
            if (e.target === dialog) requestClose();
        });
        sync();
    };

    for (const d of document.querySelectorAll('dialog[data-drawer]')) {
        bindDialog(d, d);
    }
    for (const d of document.querySelectorAll('dialog[data-drawer-watch]')) {
        const watched = document.getElementById(d.dataset.drawerWatch);
        if (watched) bindDialog(d, watched);
    }
}

function initCommandPalette() {
    const dialog = document.getElementById('cmdDialog');
    const input = document.getElementById('cmdInput');
    const list = document.getElementById('cmdList');
    const trigger = document.getElementById('cmdTrigger');
    if (!dialog || !input || !list) return;

    const commands = [
        {label: 'Находки', hint: 'Мониторинг', run: () => { location.hash = '#findings'; }},
        {label: 'Правила мониторинга', hint: 'Мониторинг', run: () => { location.hash = '#rules'; }},
        {label: 'Чаты Telegram', hint: 'Мониторинг', run: () => { location.hash = '#chats'; }},
        {label: 'Контент-студия', hint: 'Публикация', run: () => { location.hash = '#content'; }},
        {label: 'Отправка и подтверждения', hint: 'Публикация', run: () => { location.hash = '#outgoing'; }},
        {label: 'ВКонтакте', hint: 'Публикация', run: () => { location.hash = '#vk'; }},
        {label: 'Instagram', hint: 'Публикация', run: () => { location.hash = '#instagram'; }},
        {label: 'YouTube', hint: 'Публикация', run: () => { location.hash = '#youtube'; }},
        {label: 'Агенты и доступ', hint: 'Доступ и ИИ', run: () => { location.hash = '#agents'; }},
        {label: 'Сервис: найти chatId', hint: 'Система', run: () => { location.hash = '#tools'; }},
        {label: 'Настройки', hint: 'Система', run: () => { location.hash = '#settings'; }},
        {label: '+ Новое правило мониторинга', hint: 'Действие', run: () => { location.hash = '#rules'; selectSubtab('rules', 'list'); setTimeout(() => document.getElementById('ruleNew')?.click(), 30); }},
        {label: '+ Новый черновик поста', hint: 'Действие', run: () => { location.hash = '#content'; selectSubtab('content', 'posts'); setTimeout(() => document.getElementById('contentNew')?.click(), 30); }},
        {label: '+ Новый ключ агента', hint: 'Действие', run: () => { location.hash = '#agents'; selectSubtab('agents', 'keys'); setTimeout(() => document.getElementById('securityAgentNew')?.click(), 30); }},
        {label: 'Написать сообщение в Telegram', hint: 'Действие', run: () => { location.hash = '#outgoing'; setTimeout(() => document.getElementById('sendRecipients')?.focus(), 30); }},
    ];

    let filtered = commands;
    let activeIdx = 0;

    const render = () => {
        const q = input.value.trim().toLowerCase();
        const dynamic = typeof dynamicCommandProvider === 'function' ? dynamicCommandProvider() : [];
        const all = [...commands, ...dynamic];
        filtered = q ? all.filter(c => (c.label + ' ' + c.hint).toLowerCase().includes(q)) : all.slice(0, 18);
        if (activeIdx >= filtered.length) activeIdx = 0;
        list.replaceChildren(...filtered.map((c, i) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'cmd-item';
            btn.setAttribute('aria-selected', String(i === activeIdx));
            const title = document.createElement('span');
            title.textContent = c.label;
            const hint = document.createElement('small');
            hint.textContent = c.hint;
            btn.append(title, hint);
            btn.onclick = () => {
                dialog.close();
                c.run();
            };
            return btn;
        }));
        if (!filtered.length) {
            const empty = document.createElement('p');
            empty.className = 'muted cmd-empty';
            empty.textContent = 'Ничего не найдено';
            list.append(empty);
        }
    };

    const open = () => {
        if (document.body.classList.contains('is-signed-out')) return;
        input.value = '';
        activeIdx = 0;
        render();
        dialog.showModal();
        input.focus();
    };

    trigger?.addEventListener('click', open);
    input.addEventListener('input', () => {
        activeIdx = 0;
        render();
    });
    input.addEventListener('keydown', e => {
        if (!filtered.length) return;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            activeIdx = (activeIdx + 1) % filtered.length;
            render();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            activeIdx = (activeIdx - 1 + filtered.length) % filtered.length;
            render();
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const cmd = filtered[activeIdx];
            dialog.close();
            cmd?.run();
        }
    });
    dialog.addEventListener('click', e => {
        if (e.target === dialog) dialog.close();
    });

    window.addEventListener('keydown', e => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            if (dialog.open) dialog.close(); else open();
        }
    });
}

// Safe DOM-based Telegram Markdown renderer for live draft preview (no innerHTML).
function renderTelegramMarkdownNodes(text) {
    const frag = document.createDocumentFragment();
    const lines = text.split('\n');
    let quoteLines = [];
    const flushQuote = () => {
        if (!quoteLines.length) return;
        const bq = document.createElement('blockquote');
        bq.append(renderInlineMd(quoteLines.join('\n')));
        frag.append(bq);
        quoteLines = [];
    };

    lines.forEach((line, idx) => {
        if (line.startsWith('> ')) {
            quoteLines.push(line.slice(2));
        } else {
            flushQuote();
            frag.append(renderInlineMd(line));
            if (idx < lines.length - 1) frag.append(document.createTextNode('\n'));
        }
    });
    flushQuote();
    return frag;
}

function renderInlineMd(text) {
    const frag = document.createDocumentFragment();
    const pattern = /(\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\|\|(.+?)\|\||`([^`]+)`|_([^_]+)_|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
    let last = 0;
    let m;
    while ((m = pattern.exec(text)) !== null) {
        if (m.index > last) frag.append(document.createTextNode(text.slice(last, m.index)));
        if (m[2] !== undefined) {
            const el = document.createElement('strong');
            el.textContent = m[2];
            frag.append(el);
        } else if (m[3] !== undefined) {
            const el = document.createElement('u');
            el.textContent = m[3];
            frag.append(el);
        } else if (m[4] !== undefined) {
            const el = document.createElement('s');
            el.textContent = m[4];
            frag.append(el);
        } else if (m[5] !== undefined) {
            const el = document.createElement('span');
            el.className = 'tg-spoiler';
            el.title = 'Спойлер';
            el.textContent = m[5];
            frag.append(el);
        } else if (m[6] !== undefined) {
            const el = document.createElement('code');
            el.textContent = m[6];
            frag.append(el);
        } else if (m[7] !== undefined) {
            const el = document.createElement('em');
            el.textContent = m[7];
            frag.append(el);
        } else if (m[8] !== undefined && m[9] !== undefined) {
            const el = document.createElement('a');
            el.href = m[9];
            el.target = '_blank';
            el.rel = 'noopener';
            el.textContent = m[8];
            frag.append(el);
        }
        last = pattern.lastIndex;
    }
    if (last < text.length) frag.append(document.createTextNode(text.slice(last)));
    return frag;
}

function initContentEditorEnhancements() {
    const textarea = document.getElementById('contentText');
    const fileInput = document.getElementById('contentImageFile');
    const removeCheck = document.getElementById('contentRemoveImage');
    const counter = document.getElementById('contentCharCount');
    const previewBody = document.getElementById('contentLivePreviewBody');
    const previewImg = document.getElementById('contentLivePreviewImg');
    const editorDialog = document.getElementById('contentDraftEditor');
    if (!textarea || !counter) return;

    let previewUrl = '';

    const update = () => {
        const val = textarea.value;
        const len = val.length;
        const hasNewFile = !!fileInput?.files?.length;
        const limit = hasNewFile && !removeCheck?.checked ? 1024 : 4096;
        counter.textContent = `${len} / ${limit} символов` + (limit === 1024 ? ' (лимит с картинкой)' : '');
        counter.classList.toggle('over', len > limit);

        if (previewBody) {
            previewBody.replaceChildren();
            if (val.trim()) previewBody.append(renderTelegramMarkdownNodes(val));
            else {
                const p = document.createElement('span');
                p.className = 'muted';
                p.textContent = 'Начните писать текст слева — здесь появится предпросмотр в стиле Telegram.';
                previewBody.append(p);
            }
        }
        if (previewImg) {
            if (previewUrl) URL.revokeObjectURL(previewUrl);
            previewUrl = '';
            const file = !removeCheck?.checked && fileInput?.files?.[0];
            if (file) {
                previewUrl = URL.createObjectURL(file);
                previewImg.src = previewUrl;
                previewImg.hidden = false;
            } else {
                previewImg.hidden = true;
                previewImg.removeAttribute('src');
            }
        }
    };

    textarea.addEventListener('input', update);
    fileInput?.addEventListener('change', update);
    removeCheck?.addEventListener('change', update);
    document.getElementById('contentFormat')?.addEventListener('click', () => setTimeout(update, 0));

    if (editorDialog) {
        new MutationObserver(() => {
            if (!editorDialog.hidden) setTimeout(update, 0);
        }).observe(editorDialog, {attributes: true, attributeFilter: ['hidden']});
    }
    update();
}

function initSegmentedSelect(selectId, groupId) {
    const select = document.getElementById(selectId);
    const group = document.getElementById(groupId);
    if (!select || !group) return;
    const buttons = [...group.querySelectorAll('button[data-val]')];
    const sync = () => {
        for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.val === select.value));
    };
    for (const b of buttons) {
        b.addEventListener('click', () => {
            select.value = b.dataset.val;
            sync();
            select.dispatchEvent(new Event('change', {bubbles: true}));
        });
    }
    select.addEventListener('change', sync);
    sync();
}

function initSecretReveal() {
    const targets = document.querySelectorAll('input.secret-input, input[type="password"]');
    for (const input of targets) {
        if (input.hidden || input.closest('.secret-wrap')) continue;
        const wrap = document.createElement('div');
        wrap.className = 'secret-wrap';
        input.parentNode.insertBefore(wrap, input);
        wrap.append(input);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secret-eye';
        btn.setAttribute('aria-label', 'Показать значение');
        btn.setAttribute('aria-pressed', 'false');

        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'icon-svg');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', '#ic-eye');
        svg.append(use);
        btn.append(svg);

        btn.addEventListener('click', () => {
            const shown = btn.getAttribute('aria-pressed') === 'true';
            const next = !shown;
            btn.setAttribute('aria-pressed', String(next));
            btn.setAttribute('aria-label', next ? 'Скрыть значение' : 'Показать значение');
            use.setAttribute('href', next ? '#ic-eye-off' : '#ic-eye');
            if (input.classList.contains('secret-input')) {
                input.classList.toggle('revealed', next);
            } else {
                input.type = next ? 'text' : 'password';
            }
        });
        wrap.append(btn);
    }
}

function initToolsApiCard() {
    const urlEl = document.getElementById('localApiUrl');
    const btn = document.getElementById('copyLocalApi');
    if (urlEl) urlEl.textContent = location.origin;
    if (btn && urlEl) {
        btn.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(urlEl.textContent);
                const prev = btn.textContent;
                btn.textContent = 'Скопировано ✓';
                setTimeout(() => { btn.textContent = prev; }, 1600);
            } catch { /* ignore */ }
        });
    }
}

function initLightbox() {
    const dialog = document.getElementById('lightboxDialog');
    const img = document.getElementById('lightboxImg');
    if (!dialog || !img) return;

    document.addEventListener('click', e => {
        const thumb = e.target.closest('img.thumb');
        if (!thumb) return;
        e.preventDefault();
        e.stopPropagation();
        img.src = thumb.src;
        img.alt = thumb.alt || '';
        dialog.showModal();
    }, true);

    dialog.addEventListener('click', () => dialog.close());
}

function initFindingsKeyboardTriage() {
    let idx = -1;
    const isTyping = el => el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable);

    window.addEventListener('keydown', e => {
        if (e.metaKey || e.ctrlKey || e.altKey || isTyping(document.activeElement)) return;
        const tab = document.querySelector('.tab[data-tab="findings"]');
        if (!tab || tab.hidden) return;
        const cards = [...document.querySelectorAll('#findingList .finding')];
        if (!cards.length) return;

        if (e.key === 'j' || e.key === 'k') {
            e.preventDefault();
            idx = e.key === 'j' ? Math.min(cards.length - 1, idx + 1) : Math.max(0, idx - 1);
            for (const c of cards) c.classList.remove('triage-focus');
            const target = cards[idx];
            if (target) {
                target.classList.add('triage-focus');
                target.scrollIntoView({block: 'nearest', behavior: 'smooth'});
            }
        } else if (e.key === 'e' && idx >= 0 && cards[idx]) {
            cards[idx].querySelector('button.icon')?.click();
        } else if (e.key === 'o' && idx >= 0 && cards[idx]) {
            const link = cards[idx].querySelector('a[href]');
            if (link) window.open(link.href, '_blank', 'noopener');
        }
    });
}
