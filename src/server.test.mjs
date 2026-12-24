import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {issuePairing} from './security/pairing.mjs';

test('Локальный API закрывает секреты и не начинает авторизацию при чтении статуса', async () => {
    const port = 17373, base = `http://127.0.0.1:${port}`;
    // Отдельная папка без настоящей сессии Telegram, с ранее выбранным чатом.
    const privateDir = mkdtempSync(path.join(tmpdir(), 'aiant-monitor-test-'));
    writeFileSync(path.join(privateDir, 'outbox.json'), JSON.stringify([{
        id: 'sample-approval', status: 'awaiting_approval', originAgentId: 'sample-agent',
        resolvedPeerId: '123', accountId: '456', text: 'Тестовое сообщение',
        approvalExpiresAt: Date.now() + 60000
    }]), {mode: 0o600});
    const savedChat = '-100400';
    writeFileSync(path.join(privateDir, 'selection.json'), JSON.stringify([savedChat]));
    const child = spawn(process.execPath, ['server.mjs'], {
        cwd: import.meta.dirname,
        env: {
            ...process.env,
            PORT: String(port),
            MONITOR_PRIVATE_DIR: privateDir,
            TELEGRAM_API_ID: '',
            TELEGRAM_API_HASH: ''
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    try {
        await Promise.race([once(child.stdout, 'data'), new Promise((_, reject) => setTimeout(() => reject(new Error('Startup timeout')), 5000).unref())]);
        const nativeFetch = globalThis.fetch;
        const {code} = issuePairing(privateDir);
        const paired = await nativeFetch(base + '/api/auth/pair', {
            method: 'POST',
            headers: {Origin: base, 'Content-Type': 'application/json'},
            body: JSON.stringify({code})
        });
        assert.equal(paired.status, 200);
        const cookie = paired.headers.get('set-cookie').split(';')[0];
        const {csrf} = await paired.json();
        const fetch = (url, options = {}) => nativeFetch(url, {
            ...options,
            headers: {Cookie: cookie, ...options.headers}
        });
        const status = await (await fetch(base + '/api/status')).json();
        status.token = csrf;
        assert.equal(status.phase, 'idle');
        assert.equal(status.qr, null);
        assert.ok(status.token);
        assert.equal(status.apiHash, undefined);
        assert.equal((await fetch(base + '/private/credentials.json')).status, 404);
        assert.equal((await fetch(base + '/api/groups')).status, 401);
        assert.equal((await fetch(base + '/api/messages/123')).status, 403);
        assert.equal((await fetch(base + '/api/connect', {method: 'POST'})).status, 403);
        assert.equal((await fetch(base + '/api/status', {headers: {Origin: 'https://evil.example'}})).status, 403);
        assert.equal(await new Promise((resolve, reject) => {
            const r = request(base + '/api/status', {headers: {Host: 'evil.example'}}, res => {
                res.resume();
                resolve(res.statusCode);
            });
            r.on('error', reject);
            r.end();
        }), 403);
        const saveSelection = ids => fetch(base + '/api/selection', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-Monitor-Token': status.token},
            body: JSON.stringify({ids})
        });
        assert.equal((await saveSelection([savedChat, '123'])).status, 400);
        const retained = await saveSelection([savedChat, savedChat]);
        assert.equal(retained.status, 200);
        assert.deepEqual((await retained.json()).selectedGroups.map(group => group.id), [savedChat]);
        const removed = await saveSelection([]);
        assert.equal(removed.status, 200);
        assert.deepEqual((await removed.json()).selectedGroups, []);
        assert.equal((await saveSelection([savedChat])).status, 400);
        assert.equal((await (await fetch(base + '/api/status')).json()).phase, 'idle');
        assert.equal((await fetch(base + '/v1/groups')).status, 401);
        // Регистр пути не должен обходить проверку ключа и токена.
        assert.notEqual((await fetch(base + '/V1/outbox')).status, 200);
        assert.notEqual((await fetch(base + '/API/agent-key/reveal', {method: 'POST'})).status, 200);
        assert.equal((await fetch(base + '/v1/messages/send', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({recipient: 'me', text: 'test', idempotencyKey: 'no-auth'})
        })).status, 401);
        assert.equal((await fetch(base + '/api/messages/send', {method: 'POST'})).status, 403);
        assert.equal((await fetch(base + '/v1/help')).status, 200);
        const approvalUrl = base + '/api/outbox/sample-approval/approval';
        const decide = {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({approved: false})};
        assert.equal((await nativeFetch(approvalUrl, decide)).status, 401);
        assert.equal((await fetch(approvalUrl, decide)).status, 403);
        decide.headers['X-Monitor-Token'] = status.token;
        const rejected = await fetch(approvalUrl, decide);
        assert.equal(rejected.status, 200);
        assert.equal((await rejected.json()).approvalDecision, 'rejected');
        assert.equal((await fetch(approvalUrl, decide)).status, 409);
        const issueSender = async sendMode => {
            const issued = await fetch(base + '/api/agents', {
                method: 'POST', headers: {'X-Monitor-Token': status.token, 'Content-Type': 'application/json'},
                body: JSON.stringify({
                    name: 'Fixture sender', permissions: ['messages.send'], groupIds: [], recipients: ['me'],
                    sendMode, expiresAt: Date.now() + 60000
                })
            });
            assert.equal(issued.status, 200);
            return (await issued.json()).key;
        };
        const send = {recipient: 'me', text: 'Тест', idempotencyKey: 'fixture-send'};
        for (const [path, mode, body] of [
            ['/v1/messages/send', 'deny', send],
            ['/v1/messages/batch', 'ask', {messages: [send]}]
        ]) {
            const senderKey = await issueSender(mode);
            assert.equal((await nativeFetch(base + path, {
                method: 'POST', headers: {Authorization: 'Bearer ' + senderKey, 'Content-Type': 'application/json'},
                body: JSON.stringify(body)
            })).status, 403);
        }
        const {key} = await (await fetch(base + '/api/agents', {
            method: 'POST',
            headers: {'X-Monitor-Token': status.token, 'Content-Type': 'application/json'},
            body: JSON.stringify({
                name: 'General',
                permissions: ['history.read', 'analysis.run', 'rules.manage', 'messages.send'],
                groupIds: [],
                recipients: ['me'],
                expiresAt: Date.now() + 86400000
            })
        })).json();
        assert.equal((await fetch(base + '/v1/groups/1/history', {headers: {Authorization: 'Bearer ' + key}})).status, 403);
        assert.equal((await fetch(base + '/v1/groups/1/messages/5/photo', {headers: {Authorization: 'Bearer ' + key}})).status, 403);
        assert.equal((await fetch(base + '/v1/groups/1/messages/5/comments', {headers: {Authorization: 'Bearer ' + key}})).status, 403);
        assert.equal((await fetch(base + '/v1/groups/1/messages/5/comments')).status, 401);
        assert.equal((await fetch(base + '/v1/groups/1/messages/5/comments', {method: 'POST', headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'}, body: JSON.stringify({text: 'x', idempotencyKey: 'test-comment'})})).status, 403);
        for (const [suffix, method] of [['voice', 'GET'], ['transcription', 'POST']]) {
            const url = base + '/v1/groups/1/messages/5/' + suffix;
            assert.equal((await nativeFetch(url, {method})).status, 401);
            assert.equal((await nativeFetch(url, {method, headers: {Authorization: 'Bearer ' + key}})).status, 403);
        }
        // Поиск chatId — отдельное полномочие: без него перебирать username нельзя.
        assert.equal((await fetch(base + '/v1/resolve?q=durov', {headers: {Authorization: 'Bearer ' + key}})).status, 403);
        // У ключа нет messages.delete: удаление запрещено даже в разрешённом адресате.
        assert.equal((await fetch(base + '/v1/messages/delete', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
            body: JSON.stringify({chatId: 'me', messageIds: [1]})
        })).status, 403);
        // Копия с уносом оригинала требует «Удалять в корзину», даже если отправлять в чат можно.
        assert.equal((await fetch(base + '/v1/messages/copy', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
            body: JSON.stringify({chatId: 'me', messageId: 1, original: 'trash'})
        })).status, 403);
        assert.equal((await fetch(base + '/v1/messages/copy', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
            body: JSON.stringify({chatId: '@stranger', messageId: 1})
        })).status, 403);
        assert.equal((await fetch(base + '/v1/messages/trash', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
            body: JSON.stringify({chatId: 'me', messageIds: [1]})
        })).status, 403);
        assert.equal((await fetch(base + '/v1/messages/react', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
            body: JSON.stringify({chatId: '@stranger', messageId: 1, reactions: ['👍']})
        })).status, 403);
        assert.equal((await fetch(base + '/v1/messages/reactions?chatId=stranger&messageId=1', {headers: {Authorization: 'Bearer ' + key}})).status, 403);
        assert.equal((await fetch(base + '/v1/messages/edit', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
            body: JSON.stringify({chatId: '@stranger', messageId: 1, text: 'Чужой чат'})
        })).status, 403);
        assert.equal((await fetch(base + '/v1/groups/1/topics', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
            body: JSON.stringify({title: 'Без полномочия'})
        })).status, 403);
        assert.equal((await fetch(base + '/v1/jobs', {headers: {Authorization: 'Bearer ' + key}})).status, 200);
        assert.equal((await fetch(base + '/v1/rules', {headers: {Authorization: 'Bearer ' + key}})).status, 200);
        assert.equal((await fetch(base + '/v1/outbox', {headers: {Authorization: 'Bearer ' + key}})).status, 200);
        assert.equal((await fetch(base + '/v1/messages/send', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
            body: JSON.stringify({recipient: 'me', text: 'test', idempotencyKey: 'disconnected'})
        })).status, 400);
        const outbox = await (await fetch(base + '/v1/outbox', {headers: {Authorization: 'Bearer ' + key}})).json();
        assert.deepEqual(outbox.messages, []);
        const llm = await (await fetch(base + '/api/llm', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-Monitor-Token': status.token},
            body: JSON.stringify({api: {apiKey: 'sk-secret'}})
        })).json();
        assert.equal(llm.api.apiKey, undefined);
        assert.equal(llm.api.hasKey, true);
        const uiHeaders = {'Content-Type': 'application/json', 'X-Monitor-Token': status.token};
        const uiPost = async (url, body) => (await fetch(base + '/api/content/' + url, {
            method: 'POST',
            headers: uiHeaders,
            body: JSON.stringify(body)
        }));
        const {key: contentKey, agent: contentAgent} = await (await fetch(base + '/api/agents', {
            method: 'POST',
            headers: uiHeaders,
            body: JSON.stringify({
                name: 'Content',
                permissions: ['content.prepare'],
                groupIds: [],
                expiresAt: Date.now() + 86400000
            })
        })).json();
        assert.equal((await fetch(base + '/api/security/grants', {
            method: 'POST',
            headers: uiHeaders,
            body: JSON.stringify({groupId: 'manual', kind: 'agent', recipient: contentAgent.id})
        })).status, 200);
        const contentHeaders = {'Content-Type': 'application/json', Authorization: 'Bearer ' + contentKey};
        const contentGet = url => fetch(base + '/v1/' + url, {headers: contentHeaders});
        const contentPost = (url, body) => fetch(base + '/v1/content/' + url, {
            method: 'POST',
            headers: contentHeaders,
            body: JSON.stringify(body)
        });
        assert.equal((await contentGet('content/help')).status, 200);
        assert.equal((await contentGet('content/posts')).status, 200);
        assert.equal((await fetch(base + '/v1/content/posts', {headers: {Authorization: 'Bearer ' + key}})).status, 403);
        assert.equal((await contentGet('outbox')).status, 403);
        assert.equal((await fetch(base + '/v1/messages/send', {
            method: 'POST',
            headers: contentHeaders,
            body: JSON.stringify({recipient: 'me', text: 'Запрещено', idempotencyKey: 'content-no-send'})
        })).status, 403);
        assert.equal((await fetch(base + '/v1/rules', {
            method: 'POST',
            headers: contentHeaders,
            body: '{}'
        })).status, 403);
        assert.equal((await nativeFetch(base + '/api/content/posts', {
            method: 'POST',
            headers: contentHeaders,
            body: '{}'
        })).status, 401);
        assert.equal((await uiPost('scenarios', {
            name: 'Проект',
            recipient: 'my_channel',
            prompt: 'Подготовь пост',
            worker: 'agent',
            agentId: contentAgent.id,
            sources: [{type: 'project', description: 'Тестовый проект'}]
        })).status, 200);
        const contentList = await (await fetch(base + '/api/content')).json();
        const scenario = contentList.scenarios[0];
        const scenarioInput = {name: 'Создан агентом', prompt: 'Подготовь обзор', recipient: 'my_channel', sources: [{type: 'url', url: 'https://example.com'}]};
        const createdResponse = await contentPost('scenarios', scenarioInput);
        assert.equal(createdResponse.status, 200);
        const createdScenario = await createdResponse.json();
        assert.equal(createdScenario.agentId, contentAgent.id);
        assert.equal(createdScenario.worker, 'agent');
        const editedResponse = await contentPost('scenarios/' + scenario.id, {prompt: 'Новое задание'});
        assert.equal(editedResponse.status, 200);
        const editedScenario = await editedResponse.json();
        assert.equal(editedScenario.prompt, 'Новое задание');
        assert.equal(editedScenario.name, scenario.name);
        assert.deepEqual(editedScenario.sources, scenario.sources);
        for (const input of [{worker: 'api'}, {worker: 'ollama'}, {agentId: contentAgent.id + '-other'}, {agentId: null}, {sources: [{type: 'chat', groupId: 'manual'}]}]) {
            assert.equal((await contentPost('scenarios/' + scenario.id, input)).status, 403);
        }
        assert.equal((await contentPost('scenarios', {...scenarioInput, worker: 'api'})).status, 403);
        assert.equal((await contentPost('scenarios', {...scenarioInput, agentId: 'other'})).status, 403);
        assert.equal((await contentPost('scenarios', {...scenarioInput, sources: [{type: 'chat', groupId: 'manual'}]})).status, 403);
        const ownerScenario = await (await uiPost('scenarios', {...scenarioInput, name: 'Только владельцу'})).json();
        assert.equal((await contentPost('scenarios/' + ownerScenario.id, {prompt: 'Чужое задание'})).status, 403);
        assert.equal((await fetch(base + '/v1/content/scenarios', {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key}, body: JSON.stringify(scenarioInput)})).status, 403);
        assert.equal((await nativeFetch(base + '/v1/content/scenarios', {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer invalid'}, body: JSON.stringify(scenarioInput)})).status, 401);
        const afterEdits = await (await fetch(base + '/api/content')).json();
        assert.equal(afterEdits.scenarios.find(s => s.id === scenario.id).prompt, 'Новое задание');
        assert.equal(afterEdits.scenarios.find(s => s.id === ownerScenario.id).prompt, scenarioInput.prompt);
        assert.equal((await fetch(base + '/v1/content/scenarios/' + scenario.id + '/run', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
            body: '{}'
        })).status, 403);
        const task = await (await contentPost('scenarios/' + scenario.id + '/run', {})).json();
        assert.equal(task.trigger, 'agent');
        assert.equal((await contentPost('scenarios/' + scenario.id + '/run', {})).status, 409);
        assert.deepEqual((await (await contentGet('content/scenarios')).json()).scenarios.map(s => s.id), [scenario.id, createdScenario.id]);
        const unknown = await contentGet('content/queue');
        assert.equal(unknown.status, 404);
        assert.match((await unknown.json()).error, /GET \/v1\/help/);
        assert.equal((await contentGet('posts')).status, 404);
        const waiting = await (await contentGet('content/tasks')).json();
        assert.equal(waiting.tasks[0].id, task.id);
        const claim = await (await contentPost('tasks/' + task.id + '/claim', {agent: 'integration-test'})).json();
        assert.ok(claim.claimToken);
        const publicTask = await (await contentGet('content/tasks/' + task.id)).json();
        assert.equal(publicTask.claimToken, undefined);
        assert.equal((await contentPost('tasks/' + task.id + '/result', {
            claimToken: 'wrong',
            title: 'Пост',
            text: 'Текст'
        })).status, 409);
        const result = await (await contentPost('tasks/' + task.id + '/result', {
            claimToken: claim.claimToken,
            title: 'Пост',
            text: '**Текст**',
            sources: [{title: 'Источник', url: 'https://example.com'}]
        })).json();
        assert.equal(result.status, 'review');
        assert.equal(result.version, 1);
        assert.equal((await contentPost('posts/' + result.id + '/publish', {version: 1})).status, 403);
        assert.equal((await contentPost('posts/' + result.id + '/edit', {version: 1, text: 'Подмена'})).status, 404);
        assert.equal((await contentPost('posts/' + result.id + '/revise', {
            version: 1,
            prompt: 'Исправь',
            worker: 'api',
            scope: 'text'
        })).status, 400);
        const revision = await (await contentPost('posts/' + result.id + '/revise', {
            version: 1,
            prompt: 'Исправь',
            worker: 'agent',
            scope: 'text'
        })).json();
        assert.equal(revision.status, 'pending');
        assert.equal((await uiPost('posts/' + result.id + '/publish', {version: 1})).status, 409);
        await uiPost('tasks/' + revision.id + '/cancel', {});
        assert.equal((await uiPost('posts/' + result.id + '/edit', {
            version: 0,
            text: 'Устаревшая правка'
        })).status, 409);
        const edited = await (await uiPost('posts/' + result.id + '/edit', {
            version: 1,
            title: 'Исправленный пост',
            text: 'Новый текст'
        })).json();
        assert.equal(edited.version, 2);
        assert.equal((await uiPost('posts/' + result.id + '/publish', {version: 1})).status, 409);
        assert.equal((await uiPost('posts/' + result.id + '/publish', {version: 2})).status, 400); // No live Telegram account in tests.
        assert.equal((await contentPost('media', {base64: Buffer.from('not an image').toString('base64')})).status, 400);
        const image = await (await contentPost('media', {base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII='})).json();
        assert.match(image.imageId, /\.png$/);
        assert.equal((await contentGet('content/media/' + image.imageId)).status, 200);
        let imageCalls = 0;
        const imageApi = createServer((req, res) => {
            imageCalls++;
            req.resume();
            assert.equal(req.url, '/v1/images/generations');
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({data: [{b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII='}]}));
        });
        await new Promise(resolve => imageApi.listen(0, '127.0.0.1', resolve));
        try {
            await fetch(base + '/api/llm', {
                method: 'POST',
                headers: uiHeaders,
                body: JSON.stringify({
                    api: {
                        baseUrl: `http://127.0.0.1:${imageApi.address().port}/v1`,
                        apiKey: 'image-test'
                    }
                })
            });
            const mixedScenario = await (await uiPost('scenarios', {
                name: 'Текст агента, картинка API',
                recipient: 'my_channel',
                prompt: 'Подготовь пост',
                worker: 'agent',
                agentId: contentAgent.id,
                sources: [],
                image: 'api',
                imageModel: 'test-model'
            })).json();
            const mixedTask = await (await uiPost('scenarios/' + mixedScenario.id + '/run', {})).json();
            const mixedClaim = await (await contentPost('tasks/' + mixedTask.id + '/claim', {agent: 'test'})).json();
            const mixed = await (await contentPost('tasks/' + mixedTask.id + '/result', {
                claimToken: mixedClaim.claimToken,
                title: 'Пост',
                text: 'Текст внешнего агента'
            })).json();
            assert.equal(mixed.status, 'review');
            assert.ok(mixed.versions[0].imageId);
            assert.equal(imageCalls, 1);
            assert.equal((await contentPost('tasks/' + mixedTask.id + '/result', {
                claimToken: mixedClaim.claimToken,
                title: 'Повтор',
                text: 'Текст'
            })).status, 409);
            assert.equal(imageCalls, 1);
        } finally {
            await new Promise(resolve => imageApi.close(resolve));
        }
        const reissueUrl = base + '/api/agents/' + contentAgent.id + '/reissue';
        assert.equal((await nativeFetch(reissueUrl, {method: 'POST', headers: contentHeaders, body: '{}'})).status, 401);
        assert.equal((await fetch(reissueUrl, {method: 'POST'})).status, 403);
        const beforeReissue = await (await contentGet('content/posts')).json();
        const response = await fetch(reissueUrl, {method: 'POST', headers: uiHeaders, body: '{}'});
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const reissued = await response.json();
        assert.deepEqual(reissued.agent, {...contentAgent, updatedAt: reissued.agent.updatedAt});
        assert.notEqual(reissued.key, contentKey);
        assert.equal((await contentGet('content/posts')).status, 401);
        const newHeaders = {Authorization: 'Bearer ' + reissued.key};
        const accessiblePosts = await fetch(base + '/v1/content/posts', {headers: newHeaders});
        assert.equal(accessiblePosts.status, 200);
        assert.deepEqual(await accessiblePosts.json(), beforeReissue);
        assert.equal((await fetch(base + '/v1/outbox', {headers: newHeaders})).status, 403);
        const registry = await (await fetch(base + '/api/agents')).json();
        assert.ok(!JSON.stringify(registry).includes(reissued.key));
        assert.ok(!JSON.stringify(registry).includes('keyHash'));
        const events = await (await fetch(base + '/api/security/audit')).json();
        assert.ok(events.events.some(e => e.type === 'agent.reissued' && e.recipientId === contentAgent.id));
        assert.ok(!JSON.stringify(events).includes(reissued.key));
        await fetch(base + '/api/agents/' + contentAgent.id + '/revoke', {
            method: 'POST',
            headers: uiHeaders,
            body: '{}'
        });
        assert.equal((await contentGet('content/posts')).status, 401);
        assert.deepEqual((await (await fetch(base + '/v1/outbox', {headers: {Authorization: 'Bearer ' + key}})).json()).messages, []);
        assert.equal((await fetch(base + '/api/rules', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-Monitor-Token': status.token},
            body: JSON.stringify({name: 'x', prompt: 'y', groupId: '1', intervalMinutes: 60})
        })).status, 400);
    } finally {
        child.kill('SIGTERM');
        if (child.exitCode === null) await once(child, 'exit');
        rmSync(privateDir, {recursive: true, force: true});
    }
});
