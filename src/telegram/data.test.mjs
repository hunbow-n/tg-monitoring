import test from 'node:test';
import assert from 'node:assert/strict';
import {mediaInfo, mediaThumb} from './data.mjs';

test('Telegram document without thumbnails does not break history', () => {
    const media = {className: 'MessageMediaDocument', document: {thumbs: null, attributes: [], mimeType: 'application/pdf'}};
    assert.equal(mediaThumb(media), null);
    assert.equal(mediaInfo(media).kind, 'file');
    assert.equal(mediaInfo(media).thumb, false);
    assert.equal(mediaThumb({className: 'MessageMediaPhoto', photo: {sizes: null}}), null);
    assert.equal(mediaThumb({className: 'MessageMediaWebPage', webpage: {document: {thumbs: null}}}), null);
});
