import {createHash, createHmac, randomBytes, scryptSync, timingSafeEqual} from 'node:crypto';

const SCRYPT = {N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024};

const digest = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function createOwnerAuth({state, persist, now = Date.now}) {
    state.sessions ||= [];
    state.seed ||= randomBytes(32).toString('hex');
    const secretOf = header => {
        const values = String(header || '').split(';').map(s => s.trim()).filter(s => s.startsWith('monitor_owner='));
        return values.length === 1 ? values[0].slice(14) : '';
    };

    function authenticate(header) {
        const secret = secretOf(header);
        if (!/^[a-f0-9]{64}$/.test(secret)) return null;
        return state.sessions.find(s => s.expiresAt > now() && equal(s.digest, digest(secret))) || null;
    }

    const csrf = header => {
        const session = authenticate(header);
        return session ? createHmac('sha256', state.seed).update(session.digest).digest('hex') : null;
    };
    const derive = (password, salt) => scryptSync(password, Buffer.from(salt, 'hex'), 64, SCRYPT).toString('hex');
    return {
        authenticate, csrf, validCsrf: (header, value) => equal(csrf(header), value),
        hasPassword: () => !!state.password,
        checkPassword: password => typeof password === 'string' && !!state.password && password.length <= 256 && equal(derive(password, state.password.salt), state.password.hash),
        setPassword(password) {
            if (typeof password !== 'string' || password.length < 8 || password.length > 256) throw new Error('Пароль: от 8 до 256 символов.');
            const salt = randomBytes(16).toString('hex');
            state.password = {salt, hash: derive(password, salt)};
            persist();
        },
        // method records how the session was created: a pairing session may reset a forgotten password.
        exchange(method = 'pairing') {
            const secret = randomBytes(32).toString('hex');
            state.sessions = state.sessions.filter(s => s.expiresAt > now()).slice(-19);
            state.sessions.push({digest: digest(secret), method, createdAt: now(), expiresAt: now() + 30 * 86400000});
            persist();
            return {secret, csrf: csrf('monitor_owner=' + secret)};
        },
        logout(header) {
            const session = authenticate(header);
            if (session) {
                state.sessions = state.sessions.filter(s => s !== session);
                persist();
            }
        },
        revokeAll() {
            state.sessions = [];
            persist();
        },
    };
}
