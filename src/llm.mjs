// Два способа позвать модель: родной API Ollama (локально) и любой OpenAI-совместимый
// сервис по API-ключу (OpenAI, OpenRouter, DeepSeek, свой прокси — всё с /chat/completions).
import {requestModel} from './security/transport.mjs';
import {secureRecipient} from './security/policy.mjs';

export const DEFAULT_LLM = {
    defaultWorker: 'ollama',
    ollama: {baseUrl: 'http://127.0.0.1:11434', model: 'qwen3:14b', numCtx: 16384},
    api: {baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', apiKey: ''},
};
const TIMEOUT_MS = 15 * 60 * 1000;

export function mergeLlm(saved = {}) {
    return {
        defaultWorker: saved.defaultWorker || DEFAULT_LLM.defaultWorker,
        ollama: {...DEFAULT_LLM.ollama, ...saved.ollama},
        api: {...DEFAULT_LLM.api, ...saved.api},
    };
}

// Для браузера: ключ не отдаём, только признак, что он есть.
export function publicLlm(llm) {
    const {apiKey, ...api} = llm.api;
    return {...llm, api: {...api, hasKey: !!apiKey}};
}

export function validateLlm(input, current) {
    const next = mergeLlm(current);
    const url = (v, field) => {
        if (typeof v !== 'string' || !/^https?:\/\/[^\s]+$/.test(v.trim())) throw new Error(`${field}: нужен адрес вида http(s)://…`);
        return secureRecipient(v.trim());
    };
    const text = (v, field, max = 200) => {
        if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error(`${field}: от 1 до ${max} символов.`);
        return v.trim();
    };
    if (input.defaultWorker !== undefined) {
        if (!['ollama', 'api', 'agent'].includes(input.defaultWorker)) throw new Error('Неизвестный исполнитель.');
        next.defaultWorker = input.defaultWorker;
    }
    if (input.ollama) {
        if (input.ollama.baseUrl !== undefined) next.ollama.baseUrl = url(input.ollama.baseUrl, 'Адрес Ollama');
        if (input.ollama.model !== undefined) next.ollama.model = text(input.ollama.model, 'Модель Ollama');
        if (input.ollama.numCtx !== undefined) {
            const n = Number(input.ollama.numCtx);
            if (!Number.isInteger(n) || n < 2048 || n > 131072) throw new Error('Контекст Ollama: от 2048 до 131072.');
            next.ollama.numCtx = n;
        }
    }
    if (input.api) {
        if (input.api.baseUrl !== undefined) {
            const nextUrl = url(input.api.baseUrl, 'Адрес API');
            if (nextUrl !== next.api.baseUrl) next.api.apiKey = '';
            next.api.baseUrl = nextUrl;
        }
        if (input.api.model !== undefined) next.api.model = text(input.api.model, 'Модель API');
        if (typeof input.api.apiKey === 'string' && input.api.apiKey.trim()) next.api.apiKey = text(input.api.apiKey, 'API-ключ', 500);
        if (input.api.clearKey === true) next.api.apiKey = '';
    }
    return next;
}

export async function listModels(llm, worker) {
    if (worker === 'ollama') {
        const r = await requestModel({url: llm.ollama.baseUrl + '/api/tags', signal: AbortSignal.timeout(5000)});
        if (!r.ok) throw new Error(`OLLAMA_HTTP_${r.status}`);
        const data = await r.json();
        return (data.models || []).map(m => m.name).filter(n => !/embed/i.test(n)).sort();
    }
    if (!llm.api.apiKey) throw new Error('API_KEY_MISSING');
    const r = await requestModel({
        url: llm.api.baseUrl + '/models',
        headers: {Authorization: 'Bearer ' + llm.api.apiKey},
        signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) throw new Error(`API_HTTP_${r.status}`);
    const data = await r.json();
    return (data.data || []).map(m => m.id).sort();
}

// Возвращает текст ответа модели. schema — JSON Schema для структурного ответа (Ollama соблюдает её строго).
export async function chat(llm, worker, messages, {schema, model, maxTokens} = {}) {
    if (worker === 'ollama') {
        const r = await requestModel({
            url: llm.ollama.baseUrl + '/api/chat',
            method: 'POST', headers: {'Content-Type': 'application/json'}, signal: AbortSignal.timeout(TIMEOUT_MS),
            body: JSON.stringify({
                model: model || llm.ollama.model, messages, stream: false, think: false,
                ...(schema ? {format: schema} : {}),
                options: {temperature: 0.1, num_ctx: llm.ollama.numCtx, ...(maxTokens ? {num_predict: maxTokens} : {})},
            }),
        });
        if (!r.ok) throw new Error(`OLLAMA_HTTP_${r.status}`);
        const data = await r.json();
        return {
            text: data.message?.content || '',
            tokensIn: data.prompt_eval_count || 0,
            tokensOut: data.eval_count || 0
        };
    }
    if (worker === 'api') {
        if (!llm.api.apiKey) throw new Error('API_KEY_MISSING');
        const send = withFormat => requestModel({
            url: llm.api.baseUrl + '/chat/completions',
            method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + llm.api.apiKey},
            body: JSON.stringify({
                model: model || llm.api.model,
                messages,
                temperature: 0.1, ...(maxTokens ? {max_tokens: maxTokens} : {}),
                ...(withFormat && schema ? {response_format: {type: 'json_object'}} : {}),
            }),
        });
        let r = await send(true);
        // Не все совместимые сервисы понимают response_format — повторяем без него.
        if (r.status === 400 && schema) r = await send(false);
        if (!r.ok) throw new Error(`API_HTTP_${r.status}`);
        const data = await r.json();
        return {
            text: data.choices?.[0]?.message?.content || '',
            tokensIn: data.usage?.prompt_tokens || 0,
            tokensOut: data.usage?.completion_tokens || 0
        };
    }
    throw new Error('UNKNOWN_WORKER');
}
