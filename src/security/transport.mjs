import http from 'node:http';
import https from 'node:https';
import {lookup} from 'node:dns/promises';
import {localRecipient, secureRecipient} from './policy.mjs';

// DNS is pinned to the already checked address for the whole request. Redirect bodies are not read.
export function pinnedRequest(url, address, {
    method = 'GET',
    headers,
    body,
    signal,
    maxBytes,
    tooLarge,
    timeout,
    timeoutError
}) {
    return new Promise((resolve, reject) => {
        const request = (url.protocol === 'https:' ? https : http).request(url, {
            method, headers, signal,
            lookup: (_host, options, callback) => callback(null, ...(options.all ? [[address]] : [address.address, address.family]))
        }, response => {
            const {statusCode: status, headers} = response;
            if (status >= 300 && status < 400) {
                response.resume();
                resolve({status, headers, body: Buffer.alloc(0)});
                return;
            }
            const chunks = [];
            let size = 0;
            response.on('data', chunk => {
                size += chunk.length;
                if (size > maxBytes) response.destroy(new Error(tooLarge)); else chunks.push(chunk);
            });
            response.on('error', reject);
            response.on('end', () => resolve({status, headers, body: Buffer.concat(chunks)}));
        });
        request.setTimeout(timeout, () => request.destroy(new Error(timeoutError)));
        request.on('error', reject);
        request.end(body);
    });
}

export async function requestModel({url, method = 'GET', headers = {}, body, signal, maxBytes = 24 * 1024 * 1024}) {
    const target = new URL(secureRecipient(url)), local = localRecipient(url);
    const addresses = await lookup(target.hostname.replace(/^\[|\]$/g, ''), {all: true});
    if (!addresses.length) throw new Error('Получатель не найден.');
    if (local && addresses.some(a => !localRecipient('http://' + (a.family === 6 ? '[' + a.address + ']' : a.address)))) throw new Error('Локальный адрес разрешился во внешний IP.');
    const response = await pinnedRequest(target, addresses[0], {
        method, headers, body, signal, maxBytes,
        tooLarge: 'Ответ API превышает лимит.', timeout: 15 * 60000, timeoutError: 'API_TIMEOUT'
    });
    if (response.status >= 300 && response.status < 400) throw new Error('API: перенаправления запрещены.');
    return new Response(response.body, {
        status: response.status,
        headers: Object.fromEntries(Object.entries(response.headers).filter(([, v]) => typeof v === 'string'))
    });
}
