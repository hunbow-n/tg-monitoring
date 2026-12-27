import {open} from 'node:fs/promises';

// Длительность и размер кадра MP4/MOV без ffprobe: читаем только атомы moov → mvhd и trak → tkhd/hdlr.
// Нужен, чтобы заранее понять, станет ли видео Shorts (вертикальное или квадратное, до 3 минут).
const MAX_MOOV = 64 * 1024 * 1024;

function boxes(buf, start = 0, end = buf.length) {
    const list = [];
    for (let at = start; at + 8 <= end;) {
        let size = buf.readUInt32BE(at), header = 8;
        const type = buf.toString('latin1', at + 4, at + 8);
        if (size === 1) {
            if (at + 16 > end) break;
            size = Number(buf.readBigUInt64BE(at + 8));
            header = 16;
        } else if (size === 0) size = end - at;
        if (size < header || at + size > end) break;
        list.push({type, start: at + header, end: at + size});
        at += size;
    }
    return list;
}

const child = (buf, box, type) => boxes(buf, box.start, box.end).find(b => b.type === type);

function trackInfo(buf, trak) {
    const mdia = child(buf, trak, 'mdia'), hdlr = mdia && child(buf, mdia, 'hdlr'), tkhd = child(buf, trak, 'tkhd');
    if (!hdlr || !tkhd || buf.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') return null;
    const v1 = buf[tkhd.start] === 1, matrix = tkhd.start + (v1 ? 52 : 40);
    if (matrix + 44 > tkhd.end) return null;
    const a = buf.readInt32BE(matrix) / 65536, b = buf.readInt32BE(matrix + 4) / 65536;
    let width = Math.round(buf.readUInt32BE(matrix + 36) / 65536), height = Math.round(buf.readUInt32BE(matrix + 40) / 65536);
    // Телефон часто пишет кадр «лёжа» и поворачивает его матрицей на 90°: тогда меняем стороны местами.
    const rotated = Math.abs(a) < 0.5 && Math.abs(b) > 0.5;
    if (rotated) [width, height] = [height, width];
    return width && height ? {width, height, rotated} : null;
}

export function parseMoov(buf) {
    const moov = boxes(buf).find(b => b.type === 'moov') || {start: 0, end: buf.length};
    const mvhd = child(buf, moov, 'mvhd');
    let duration = null;
    if (mvhd) {
        const v1 = buf[mvhd.start] === 1;
        const timescale = buf.readUInt32BE(mvhd.start + (v1 ? 20 : 12));
        const units = v1 ? Number(buf.readBigUInt64BE(mvhd.start + 24)) : buf.readUInt32BE(mvhd.start + 16);
        if (timescale) duration = units / timescale;
    }
    const video = boxes(buf, moov.start, moov.end).filter(b => b.type === 'trak').map(t => trackInfo(buf, t)).find(Boolean);
    return {duration, width: video?.width ?? null, height: video?.height ?? null, rotated: !!video?.rotated};
}

// Ищет moov среди атомов верхнего уровня (он бывает и в начале, и в конце файла) и разбирает его.
export async function probeMp4(file) {
    const handle = await open(file, 'r');
    try {
        const {size} = await handle.stat();
        const head = Buffer.alloc(16);
        for (let at = 0; at + 8 <= size;) {
            await handle.read(head, 0, 16, at);
            let boxSize = head.readUInt32BE(0);
            const type = head.toString('latin1', 4, 8);
            if (boxSize === 1) boxSize = Number(head.readBigUInt64BE(8));
            else if (boxSize === 0) boxSize = size - at;
            if (boxSize < 8) break;
            if (type === 'moov') {
                if (boxSize > MAX_MOOV) return null;
                const buf = Buffer.alloc(boxSize);
                await handle.read(buf, 0, boxSize, at);
                return parseMoov(buf);
            }
            at += boxSize;
        }
        return null;
    } finally {
        await handle.close();
    }
}

// Причина, по которой YouTube не сделает видео Shorts, или null. Неизвестные параметры не блокируют загрузку.
export function shortsProblem(info, maxSeconds = 180) {
    if (!info) return null;
    if (info.duration !== null && info.duration > maxSeconds + 0.5) return `видео длится ${Math.round(info.duration)} с, а Shorts — до ${maxSeconds} с`;
    if (info.width && info.height && info.width > info.height) return `кадр горизонтальный (${info.width}×${info.height}), а Shorts — вертикальные или квадратные`;
    return null;
}
