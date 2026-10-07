import {Api} from 'telegram/tl/index.js';

const delimiters = [
    ['```', 'MessageEntityPre'],
    ['**', 'MessageEntityBold'],
    ['__', 'MessageEntityUnderline'],
    ['~~', 'MessageEntityStrike'],
    ['||', 'MessageEntitySpoiler'],
    ['*', 'MessageEntityItalic'], ['_', 'MessageEntityItalic'],
    ['`', 'MessageEntityCode'],
];
const escapedMarkdown = new Set('\\`*_{}[]()#+-.!>~|');

function escapedAt(text, index) {
    let slashes = 0;
    for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++;
    return slashes % 2 === 1;
}

function isWordCharacter(character) {
    return !!character && /[\p{L}\p{N}]/u.test(character);
}

function closingDelimiter(text, delimiter, from) {
    let index = from;
    while ((index = text.indexOf(delimiter, index)) !== -1) {
        const underscore = delimiter.startsWith('_');
        const intrawordClosing = underscore && isWordCharacter(text[index + delimiter.length]);
        if (!escapedAt(text, index) && index > from && !intrawordClosing) return index;
        index += delimiter.length;
    }
    return -1;
}

function linkAt(text, index) {
    if (text[index] !== '[') return null;
    const closeLabel = text.indexOf('](', index + 1);
    if (closeLabel < 0 || text.slice(index + 1, closeLabel).includes('\n')) return null;
    const closeUrl = text.indexOf(')', closeLabel + 2);
    if (closeUrl < 0) return null;
    const label = text.slice(index + 1, closeLabel);
    const url = text.slice(closeLabel + 2, closeUrl);
    if (!label || !/^https?:\/\//i.test(url)) return null;
    try {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return null;
    } catch {
        return null;
    }
    return {label, url, end: closeUrl + 1};
}

const entityFor = (className, offset, length, extra = {}) => new Api[className]({offset, length, ...extra});
// Копия сущности со сдвигом: при склейке фрагментов смещения меняются.
const shifted = ({className, offset, length, url, language, collapsed}, by) =>
    entityFor(className, offset + by, length, {...(url ? {url} : {}), ...(language ? {language} : {}), ...(collapsed ? {collapsed} : {})});
const byOffset = (a, b) => a.offset - b.offset || b.length - a.length ||
    (a.className === 'MessageEntityTextUrl' ? -1 : b.className === 'MessageEntityTextUrl' ? 1 : 0);

function parseSegment(input, {links = true, code = false} = {}) {
    let message = '';
    const entities = [];
    const append = part => {
        const offset = message.length;
        message += part.message;
        for (const entity of part.entities) entities.push(shifted(entity, offset));
        return offset;
    };

    for (let i = 0; i < input.length;) {
        if (!code && input[i] === '\\' && i + 1 < input.length && escapedMarkdown.has(input[i + 1])) {
            message += input[i + 1];
            i += 2;
            continue;
        }

        if (!code && links) {
            const link = linkAt(input, i);
            if (link) {
                const label = parseSegment(link.label, {links: false});
                const offset = append(label);
                if (message.length > offset) entities.push(entityFor('MessageEntityTextUrl', offset, message.length - offset, {url: link.url}));
                i = link.end;
                continue;
            }
        }

        let formatted = false;
        if (!code && input[i] !== '\\') {
            for (const [delimiter, className] of delimiters) {
                if (!input.startsWith(delimiter, i) || escapedAt(input, i)) continue;
                if (delimiter.startsWith('_') && isWordCharacter(input[i - 1])) continue;
                const end = closingDelimiter(input, delimiter, i + delimiter.length);
                if (end < 0) continue;
                let content = input.slice(i + delimiter.length, end);
                const extra = {};
                if (className === 'MessageEntityPre') {
                    const language = /^([\w+#.-]+)\r?\n/.exec(content);
                    if (language) {
                        extra.language = language[1];
                        content = content.slice(language[0].length);
                    }
                    content = content.replace(/\r?\n$/, '');
                }
                const inner = parseSegment(content, {
                    links: className !== 'MessageEntityCode' && className !== 'MessageEntityPre',
                    code: className === 'MessageEntityCode' || className === 'MessageEntityPre',
                });
                const offset = append(inner);
                if (message.length > offset) entities.push(entityFor(className, offset, message.length - offset, extra));
                i = end + delimiter.length;
                formatted = true;
                break;
            }
        }
        if (formatted) continue;

        message += input[i];
        i++;
    }

    entities.sort(byOffset);
    return {message, entities};
}

export function parseMarkdown(text) {
    const lines = text.split('\n');
    const blocks = [];
    let inCodeBlock = false;
    let i = 0;

    const quoteAt = line => {
        if (!line.startsWith('>')) return null;
        const collapsed = line.startsWith('>!');
        let content = line.slice(collapsed ? 2 : 1);
        if (content.startsWith(' ') || content.startsWith('\t')) content = content.slice(1);
        return {collapsed, content};
    };

    while (i < lines.length) {
        const firstQuote = inCodeBlock ? null : quoteAt(lines[i]);
        if (firstQuote) {
            const collapsed = firstQuote.collapsed;
            const quoted = [];
            while (i < lines.length) {
                const quote = quoteAt(lines[i]);
                if (!quote || quote.collapsed !== collapsed) break;
                quoted.push(parseSegment(quote.content));
                i++;
            }
            blocks.push({quote: true, collapsed, part: joinParts(quoted, '\n')});
            continue;
        }

        const plain = [];
        while (i < lines.length) {
            if (!inCodeBlock && quoteAt(lines[i])) break;
            const line = lines[i++];
            plain.push(line);
            if (/^\s*```/.test(line)) inCodeBlock = !inCodeBlock;
        }
        blocks.push({part: parseSegment(plain.join('\n'))});
    }

    const result = joinParts(blocks.map(block => block.part), '\n');
    for (let index = 0; index < blocks.length; index++) {
        const block = blocks[index];
        if (block.quote && block.part.message.length) {
            result.entities.push(entityFor('MessageEntityBlockquote', result.offsets[index], block.part.message.length,
                block.collapsed ? {collapsed: true} : {}));
        }
    }
    result.entities.sort(byOffset);
    delete result.offsets;
    return result;
}

function joinParts(parts, separator) {
    let message = '';
    const entities = [], offsets = [];
    for (let i = 0; i < parts.length; i++) {
        if (i) message += separator;
        const offset = message.length;
        offsets.push(offset);
        message += parts[i].message;
        for (const entity of parts[i].entities) entities.push(shifted(entity, offset));
    }
    entities.sort(byOffset);
    return {message, entities, offsets};
}

// Обратное преобразование для правки: сущности Telegram → Markdown в синтаксисе parseMarkdown.
// Ссылки, @упоминания и хештеги, которые Telegram распознаёт в тексте сам, не размечаются.
const AUTO_ENTITIES = new Set(['MessageEntityUrl', 'MessageEntityMention', 'MessageEntityHashtag', 'MessageEntityCashtag',
    'MessageEntityBotCommand', 'MessageEntityEmail', 'MessageEntityPhone', 'MessageEntityBankCard']);
const MARKS = {
    MessageEntityBold: '**', MessageEntityItalic: '_', MessageEntityUnderline: '__', MessageEntityStrike: '~~',
    MessageEntitySpoiler: '||', MessageEntityCode: '`'
};
const sameEntities = (a, b) => a.length === b.length && a.every((e, i) => e.className === b[i].className &&
    e.offset === b[i].offset && e.length === b[i].length && (e.url || '') === (b[i].url || '') &&
    (e.language || '') === (b[i].language || '') && !!e.collapsed === !!b[i].collapsed);

export const formattingOf = (entities = []) => (entities || []).filter(e => !AUTO_ENTITIES.has(e.className)).sort(byOffset);

// null — форматирование не выражается Markdown без потерь (кастомные эмодзи, упоминания по ID, пересечения).
export function toMarkdown(text, entities = []) {
    const own = formattingOf(entities);
    const opens = new Map(), closes = new Map(), at = (map, i) => map.get(i) ?? map.set(i, []).get(i);
    for (const e of own) {
        const start = e.offset, end = e.offset + e.length;
        if (e.className === 'MessageEntityTextUrl') {
            at(opens, start).push('[');
            at(closes, end).unshift('](' + e.url + ')');
        } else if (e.className === 'MessageEntityPre') {
            at(opens, start).push('```' + (e.language || '') + '\n');
            at(closes, end).unshift('\n```');
        } else if (e.className === 'MessageEntityBlockquote') {
            const prefix = e.collapsed ? '>! ' : '> ';
            for (let i = start; i < end; i++) if (i === start || text[i - 1] === '\n') at(opens, i).unshift(prefix);
        } else if (MARKS[e.className]) {
            at(opens, start).push(MARKS[e.className]);
            at(closes, end).unshift(MARKS[e.className]);
        } else return null;
    }
    const code = own.filter(e => e.className === 'MessageEntityCode' || e.className === 'MessageEntityPre');
    let out = '';
    for (let i = 0; i <= text.length; i++) {
        out += (closes.get(i) || []).join('') + (opens.get(i) || []).join('');
        if (i === text.length) break;
        const c = text[i], inCode = code.some(e => i >= e.offset && i < e.offset + e.length);
        out += !inCode && ('\\`*_[]~|'.includes(c) || (c === '>' && (i === 0 || text[i - 1] === '\n'))) ? '\\' + c : c;
    }
    const back = parseMarkdown(out);
    return back.message === text && sameEntities(back.entities, own) ? out : null;
}
