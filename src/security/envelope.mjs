import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';

const magic = Buffer.from('MNT1');
const aad = ({type, version = 1}) => Buffer.from(JSON.stringify({format: 'monitor', version, type}));

export function seal(bytes, key, context) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Ключ хранилища недоступен.');
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(context));
    const data = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return Buffer.concat([magic, nonce, cipher.getAuthTag(), data]);
}

export function unseal(bytes, key, context) {
    if (!Buffer.isBuffer(key) || key.length !== 32 || bytes.length < 32 || !bytes.subarray(0, 4).equals(magic)) throw new Error('Недопустимое зашифрованное состояние.');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(4, 16));
    cipher.setAAD(aad(context));
    cipher.setAuthTag(bytes.subarray(16, 32));
    return Buffer.concat([cipher.update(bytes.subarray(32)), cipher.final()]);
}
