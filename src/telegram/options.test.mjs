import test from 'node:test';
import assert from 'node:assert/strict';
import {invoke} from 'telegram/client/users.js';
import {clientOptions} from './options.mjs';

function mockClient(send) {
    return {
        _requestRetries: clientOptions.requestRetries,
        _connectedDeferred: {promise: Promise.resolve()},
        _sender: {addStateToQueue: send},
        session: {
            processEntities: async () => {
            }
        },
        _entityCache: {
            add: () => {
            }
        }
    };
}

const request = {
    classType: 'request', resolve: async () => {
    }, getBytes: () => Buffer.alloc(0)
};
test('Настройки клиента позволяют выполнить первый RPC без обращения к Telegram', async () => {
    let calls = 0;
    const result = await invoke(mockClient(state => {
        calls++;
        state.resolve({ok: true});
    }), request);
    assert.equal(calls, 1);
    assert.deepEqual(result, {ok: true});
});
test('Невосстановимая ошибка RPC не вызывает повторных отправок', async () => {
    let calls = 0;
    const error = new Error('API_ID_INVALID');
    await assert.rejects(invoke(mockClient(state => {
        calls++;
        state.reject(error);
    }), request), /API_ID_INVALID/);
    assert.equal(calls, 1);
});
