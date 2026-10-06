import {lookup} from 'node:dns/promises';
import {BlockList, isIP} from 'node:net';
import {contentUrl} from './content.mjs';
import {pinnedRequest} from './security/transport.mjs';

const blocked = new BlockList();
const blocked6 = new BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['192.0.0.0', 24], ['192.0.2.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96],['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['2002::', 16], ['2001::', 32]]) blocked6.addSubnet(address, prefix, 'ipv6');
export const publicAddress = address => isIP(address) === 4 ? !blocked.check(address, 'ipv4') : isIP(address) === 6 ? !blocked6.check(address, 'ipv6') : false;

// Every redirect is validated again; pinnedRequest keeps DNS on the checked address.
export async function readPublicUrl(value, {maxBytes = 2 * 1024 * 1024, redirects = 3} = {}) {
    const url = new URL(contentUrl(value));
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = await lookup(hostname, {all: true});
    if (!addresses.length || addresses.some(a => !publicAddress(a.address))) throw new Error('Источник должен быть публичным сайтом; локальные адреса запрещены.');
    const response = await pinnedRequest(url, addresses[0], {
        headers: {
            'User-Agent': 'AIANT-Monitor/1.0',
            'Accept': 'text/html,application/rss+xml,application/atom+xml,image/*'
        },
        signal: AbortSignal.timeout(30000), maxBytes,
        tooLarge: 'Источник слишком большой.', timeout: 20000, timeoutError: 'Источник не ответил за 20 секунд.'
    }).catch(e => {
        throw e.name === 'AbortError' ? new Error('Превышено время загрузки источника.') : e;
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (!response.headers.location || redirects <= 0) throw new Error('Слишком много перенаправлений источника.');
        return readPublicUrl(new URL(response.headers.location, url).href, {maxBytes, redirects: redirects - 1});
    }
    if (response.status !== 200) throw new Error('Источник вернул HTTP ' + response.status);
    return {body: response.body, type: response.headers['content-type'] || '', url: url.href};
}

export function sourceText(buffer) {
    return buffer.toString('utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<\/?(?:p|div|item|entry|title|description|br|h[1-6])\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' ').replace(/&(?:amp|lt|gt|quot|apos|nbsp);/g, s => ({
            '&amp;': '&',
            '&lt;': '<',
            '&gt;': '>',
            '&quot;': '"',
            '&apos;': "'",
            '&nbsp;': ' '
        })[s])
        .replace(/[ \t]+/g, ' ').replace(/\n\s*\n/g, '\n').trim().slice(0, 20000);
}
