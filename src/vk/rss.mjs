// Публикация в группу через встроенный RSS-импорт VK: картинку и ленту выкладываем на GitHub Pages,
// VK сам забирает новые записи (проверено 27.10.2026). Так можно публиковать новые картинки,
// которые ключ сообщества загрузить не может. Время выхода выбирает VK, удалить пост через API нельзя.
export const RSS_LIMITS = {items: 20, text: 15000, title: 200, image: 15 * 1024 * 1024};
const IMAGE_TYPES = {png: 'image/png', jpg: 'image/jpeg'};

const escapeXml = value => String(value).replace(/[<>&'"]/g, c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;'}[c]));
const cdata = value => String(value).replace(/]]>/g, ']]]]><![CDATA[>');
const paragraphs = text => text.split(/\n{2,}/).map(p => `<p>${escapeXml(p).replace(/\n/g, '<br>')}</p>`).join('');

export function imageKind(bytes) {
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
    if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpg';
    return null;
}

// VK показывает title первой строкой поста, description — текстом под ней.
export function splitPost(text, title) {
    if (title) return {title: title.trim(), body: text.trim()};
    const [first, ...rest] = text.trim().split('\n');
    return first.length <= RSS_LIMITS.title && rest.join('\n').trim() ? {title: first.trim(), body: rest.join('\n').trim()} : {title: '', body: text.trim()};
}

export function buildFeed({name, baseUrl, items, now = Date.now()}) {
    const entries = items.map(item => {
        const image = item.image ? `${baseUrl}/${item.image.path}` : null;
        return `<item>
<title>${escapeXml(item.title || name)}</title>
<link>${baseUrl}/${item.page}</link>
<guid isPermaLink="false">${escapeXml(item.guid)}</guid>
<pubDate>${new Date(item.createdAt).toUTCString()}</pubDate>
<description><![CDATA[${cdata(paragraphs(item.body))}${image ? `<img src="${image}" alt="">` : ''}]]></description>
${image ? `<enclosure url="${image}" type="${item.image.type}" length="${item.image.size}"/>
<media:content url="${image}" type="${item.image.type}" medium="image"/>` : ''}
</item>`;
    }).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
<channel>
<title>${escapeXml(name)}</title>
<link>${baseUrl}/</link>
<description>${escapeXml(name)}</description>
<language>ru</language>
<lastBuildDate>${new Date(now).toUTCString()}</lastBuildDate>
${entries}
</channel>
</rss>
`;
}

export function itemPage({name, baseUrl, item}) {
    const image = item.image ? `${baseUrl}/${item.image.path}` : null;
    return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeXml(item.title || name)}</title>
<meta property="og:title" content="${escapeXml(item.title || name)}">
${image ? `<meta property="og:image" content="${image}">` : ''}
</head><body>${item.title ? `<h1>${escapeXml(item.title)}</h1>` : ''}${paragraphs(item.body)}${image ? `<img src="${image}" alt="" style="max-width:100%">` : ''}</body></html>
`;
}

// Файлы в репозиторий через GitHub Contents API: нужен токен с правом Contents: read and write на этот репозиторий.
export function createGithub({repo, branch = 'main', token, fetchImpl = globalThis.fetch}) {
    if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo || '')) throw Object.assign(new Error('Репозиторий в виде owner/name.'), {httpStatus: 400});
    const headers = {Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aiant-monitor'};
    const url = path => `https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
    const failed = async (response, what) => {
        const detail = await response.json().catch(() => ({}));
        const message = response.status === 401 ? 'токен GitHub недействителен' : response.status === 403 || response.status === 404 ? 'у токена нет доступа на запись в репозиторий' : String(detail.message || response.status);
        return Object.assign(new Error(`GitHub ${what}: ${message}`), {httpStatus: response.status === 401 || response.status === 403 ? 403 : 502});
    };
    return {
        async check() {
            const response = await fetchImpl(`https://api.github.com/repos/${repo}`, {headers, signal: AbortSignal.timeout(30000)});
            if (!response.ok) throw await failed(response, 'репозиторий');
            const data = await response.json();
            if (data.permissions && !data.permissions.push) throw Object.assign(new Error('GitHub: у токена нет права записи в репозиторий.'), {httpStatus: 403});
            return {private: !!data.private, defaultBranch: data.default_branch};
        },
        async put(path, bytes, message) {
            const current = await fetchImpl(`${url(path)}?ref=${encodeURIComponent(branch)}`, {headers, signal: AbortSignal.timeout(30000)});
            if (!current.ok && current.status !== 404) throw await failed(current, path);
            const sha = current.ok ? (await current.json()).sha : undefined;
            const response = await fetchImpl(url(path), {
                method: 'PUT', headers: {...headers, 'Content-Type': 'application/json'}, signal: AbortSignal.timeout(120000),
                body: JSON.stringify({message, branch, content: Buffer.from(bytes).toString('base64'), ...(sha ? {sha} : {})})
            });
            if (!response.ok) throw await failed(response, path);
        }
    };
}
