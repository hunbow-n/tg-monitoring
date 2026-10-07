import test from 'node:test';
import assert from 'node:assert/strict';
import {Api} from 'telegram/tl/index.js';
import {reactionInput, reactionsOf} from './reactions.mjs';

test('Реакции: ввод проверяется, сводка показывает свои', () => {
    const [emoji, custom] = reactionInput(['👍', {customEmojiId: '5368324170671202286'}]);
    assert.ok(emoji instanceof Api.ReactionEmoji);
    assert.equal(custom.documentId, 5368324170671202286n);
    assert.deepEqual(reactionInput([]), []);
    assert.throws(() => reactionInput(['👍', '🔥', '❤', '😁']));
    assert.throws(() => reactionInput([{customEmojiId: 'abc'}]));
    assert.deepEqual(reactionsOf({
        results: [
            new Api.ReactionCount({reaction: new Api.ReactionEmoji({emoticon: '👍'}), count: 3, chosenOrder: 0}),
            new Api.ReactionCount({reaction: new Api.ReactionCustomEmoji({documentId: 7n}), count: 1}),
        ]
    }), [{emoji: '👍', count: 3, mine: true}, {customEmojiId: '7', count: 1, mine: false}]);
    assert.deepEqual(reactionsOf(null), []);
});
