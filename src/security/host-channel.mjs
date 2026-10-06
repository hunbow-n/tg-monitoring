import {fstatSync, readSync} from 'node:fs';

// Private inherited bootstrap pipe, never a network endpoint. Native host writes before launch.
export function connectHost(fd) {
    if (!Number.isInteger(fd) || fd < 0 || fd > 32) throw new Error('Нет канала доверенного host.');
    fstatSync(fd);

    function exact(length) {
        const data = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
            const count = readSync(fd, data, offset, length - offset, null);
            if (!count) throw new Error('Канал host закрыт.');
            offset += count;
        }
        return data;
    }

    const size = exact(4).readUInt32BE();
    if (size < 1 || size > 1024) throw new Error('Некорректный кадр host.');
    const data = exact(size);
    let frame;
    try {
        frame = JSON.parse(data.toString());
    } finally {
        data.fill(0);
    }
    if (Object.keys(frame).sort().join(',') !== 'key,pair,version' || frame.version !== 1 || !/^[a-f0-9]{64}$/.test(frame.pair) || typeof frame.key !== 'string') throw new Error('Некорректный ответ host.');
    const key = Buffer.from(frame.key, 'base64');
    frame.key = '';
    if (key.length !== 32) throw new Error('Ключ host недоступен.');
    let closed = false;
    return {
        // Later frames on the same pipe carry only a fresh login code. Anything else, or EOF, means the host is gone.
        watch(stream, {onPair, onLost}) {
            let buffer = Buffer.alloc(0);
            stream.on('data', chunk => {
                buffer = Buffer.concat([buffer, chunk]);
                while (buffer.length >= 4) {
                    const size = buffer.readUInt32BE();
                    if (size < 1 || size > 1024) return onLost();
                    if (buffer.length < 4 + size) return;
                    let next;
                    try {
                        next = JSON.parse(buffer.subarray(4, 4 + size).toString());
                    } catch {
                        return onLost();
                    }
                    buffer = buffer.subarray(4 + size);
                    if (Object.keys(next).sort().join(',') !== 'pair,version' || next.version !== 1 || !/^[a-f0-9]{64}$/.test(next.pair)) return onLost();
                    onPair(next.pair);
                }
            });
            stream.once('end', onLost);
            stream.once('error', onLost);
            stream.resume();
        },
        pair: frame.pair, keyProvider() {
            if (closed) throw new Error('Канал host закрыт.');
            return key;
        }, close() {
            key.fill(0);
            closed = true;
        }
    };
}
