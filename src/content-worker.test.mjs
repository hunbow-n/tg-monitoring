import test from 'node:test';
import assert from 'node:assert/strict';
import {createContent} from './content.mjs';
import {createContentWorker} from './content-worker.mjs';

function fixture({image = 'none', scope, chat, fetchApi} = {}) {
    const content = createContent({
        state: {}, persist: () => {
        }, selection: () => [], deliveries: () => [], enqueue: () => {
            throw new Error('Нельзя отправлять');
        }
    });
    const scenario = content.saveScenario({
        name: 'Новости',
        recipient: 'my_channel',
        prompt: 'Пост по фактам',
        worker: 'api',
        sources: [{type: 'url', url: 'https://example.com/feed'}],
        image,
        imageModel: 'test-image'
    });
    let task = content.runScenario(scenario.id);
    const media = {
        verify: () => {
        }, upload: base64 => {
            assert.equal(base64, 'aW1hZ2U=');
            return 'new-image';
        }
    };
    if (scope) {
        task.status = 'cancelled';
        content.edit(task.postId, {version: 0, text: 'Исходный текст', title: 'Исходный пост', imageId: 'old-image'});
        task = content.revise(task.postId, {version: 1, worker: 'api', scope, prompt: 'Правка'});
    }
    const worker = createContentWorker({
        content,
        llm: () => ({api: {baseUrl: 'https://model.example/v1', apiKey: 'test'}}),
        chat: chat || (async () => ({
            text: JSON.stringify({
                title: 'Пост',
                text: 'Текст со ссылкой',
                noMaterial: false,
                imagePrompt: 'Иллюстрация'
            }), tokensIn: 12, tokensOut: 8
        })),
        readUrl: async () => ({body: Buffer.from('<p>Факт</p>'), type: 'text/html'}),
        collectChat: () => {
        },
        media,
        fetchApi,
        persist: () => {
        }
    });
    return {content, task, worker};
}

test('Контентный исполнитель собирает материалы, возвращает черновик и не отправляет', async () => {
    let call;
    const {content, task, worker} = fixture({
        chat: async (_settings, _worker, messages, options) => {
            call = {messages, options};
            return {text: JSON.stringify({title: 'Пост', text: 'Проверенный факт', noMaterial: false})};
        }
    });
    await worker.tick();
    assert.equal(task.status, 'done');
    const p = content.publicPost(content.getPost(task.postId));
    assert.equal(p.status, 'review');
    assert.equal(p.versions[0].sources[0].url, 'https://example.com/feed');
    assert.equal(call.options.maxTokens, 2000);
    assert.match(call.messages[1].content, /Факт/);
});
test('Контентный исполнитель получает картинку из API и хранит её в черновике', async () => {
    const {content, task, worker} = fixture({
        image: 'api', fetchApi: async (url, options) => {
            assert.equal(url, 'https://model.example/v1/images/generations');
            assert.equal(JSON.parse(options.body).n, 1);
            return {ok: true, json: async () => ({data: [{b64_json: 'aW1hZ2U='}]})};
        }
    });
    await worker.tick();
    assert.equal(task.status, 'done');
    assert.equal(content.getPost(task.postId).versions[0].imageId, 'new-image');
});
test('Контентный исполнитель сообщает об отсутствии материала без генерации картинки', async () => {
    const {content, task, worker} = fixture({
        image: 'api',
        chat: async () => ({text: JSON.stringify({noMaterial: true})}),
        fetchApi: () => {
            throw new Error('Нельзя генерировать');
        }
    });
    await worker.tick();
    assert.equal(task.status, 'done');
    assert.equal(content.getPost(task.postId).archived, true);
});
test('Ошибка модели сохраняет прежний текст и не запускает бесконечные повторы', async () => {
    let calls = 0;
    const {content, task, worker} = fixture({
        scope: 'text', chat: async () => {
            calls++;
            throw new Error('API недоступен');
        }
    });
    await worker.tick();
    await worker.tick();
    assert.equal(task.status, 'failed');
    assert.equal(calls, 1);
    assert.equal(content.getPost(task.postId).versions.at(-1).text, 'Исходный текст');
});
test('Доработка только картинки не вызывает текстовую модель и сохраняет текст', async () => {
    const {content, task, worker} = fixture({
        scope: 'image', chat: () => {
            throw new Error('Текст нельзя менять');
        }, fetchApi: async () => ({ok: true, json: async () => ({data: [{b64_json: 'aW1hZ2U='}]})})
    });
    await worker.tick();
    assert.equal(task.status, 'done');
    const current = content.getPost(task.postId).versions.at(-1);
    assert.equal(current.text, 'Исходный текст');
    assert.equal(current.imageId, 'new-image');
});
test('Отмена во время ответа модели не создаёт новую версию', async () => {
    let respond;
    const {content, task, worker} = fixture({
        chat: () => new Promise(resolve => {
            respond = resolve;
        })
    });
    const tick = worker.tick();
    await new Promise(resolve => setImmediate(resolve));
    content.cancelTask(task.id);
    respond({text: JSON.stringify({title: 'Поздний ответ', text: 'Текст', noMaterial: false})});
    await tick;
    assert.equal(task.status, 'cancelled');
    assert.equal(content.getPost(task.postId).version, 0);
});

test('Revoked agent between source collection and model call cannot transmit or save a result', async () => {
    const {createAgents} = await import('./security/agents.mjs');
    const agents = createAgents({
        state: {}, persist: () => {
        }, selection: () => []
    });
    const issued = agents.issue({
        name: 'Fixture',
        permissions: ['content.prepare'],
        groupIds: [],
        expiresAt: Date.now() + 86400000
    });
    const content = createContent({
        state: {}, persist: () => {
        }, selection: () => [], deliveries: () => []
    });
    const scenario = content.saveScenario({
        name: 'Test',
        recipient: 'my_channel',
        worker: 'api',
        agentId: issued.agent.id,
        prompt: 'Test',
        sources: [{type: 'url', url: 'https://example.com'}]
    });
    const task = content.runScenario(scenario.id);
    let calls = 0;
    const worker = createContentWorker({
        content,
        agents,
        llm: () => ({api: {baseUrl: 'http://127.0.0.1:1', apiKey: 'fake'}}),
        chat: async () => {
            calls++;
            return {text: '{"title":"t","text":"x","noMaterial":false}'};
        },
        readUrl: async () => {
            agents.revoke(issued.agent.id);
            return {body: Buffer.from('source'), type: 'text/plain'};
        },
        media: {
            verify: () => {
            }
        },
        persist: () => {
        }
    });
    await worker.tick();
    assert.equal(calls, 0);
    assert.equal(task.status, 'failed');
    assert.equal(content.getPost(task.postId).version, 0);
});
test('Local text preparation cannot grant separate external image transmission', async () => {
    const {createPolicy} = await import('./security/policy.mjs');
    const policy = createPolicy({
        state: {}, persist: () => {
        }, selection: () => []
    });
    const content = createContent({
        state: {}, persist: () => {
        }, selection: () => [], deliveries: () => []
    });
    const scenario = content.saveScenario({
        name: 'Test',
        recipient: 'my_channel',
        worker: 'ollama',
        prompt: 'Test',
        sources: [],
        image: 'api',
        imageModel: 'image'
    });
    const task = content.runScenario(scenario.id);
    let images = 0;
    const worker = createContentWorker({
        content,
        policy,
        llm: () => ({
            ollama: {baseUrl: 'http://127.0.0.1:1'},
            api: {baseUrl: 'https://external.example/v1', apiKey: 'fake'}
        }),
        chat: async () => ({text: '{"title":"t","text":"x","noMaterial":false}'}),
        media: {
            verify: () => {
            }
        },
        fetchApi: async () => {
            images++;
            throw new Error('Unexpected egress')
        },
        persist: () => {
        }
    });
    await worker.tick();
    assert.equal(images, 0);
    assert.equal(task.status, 'failed');
    assert.equal(content.getPost(task.postId).version, 0);
});
