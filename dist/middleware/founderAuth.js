"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifySessionCookie = verifySessionCookie;
exports.verifyFounderPasscode = verifyFounderPasscode;
exports.verifyFounderCredentials = verifyFounderCredentials;
exports.issueFounderSessionCookie = issueFounderSessionCookie;
exports.clearFounderSessionCookie = clearFounderSessionCookie;
exports.requireFounderAuth = requireFounderAuth;
const node_crypto_1 = __importDefault(require("node:crypto"));
const env_1 = require("../config/env");
const COOKIE_NAME = 'vf_founder_session';
function signSession(email, expiresAt) {
    const payload = `${email}|${expiresAt}`;
    const sig = node_crypto_1.default
        .createHmac('sha256', env_1.env.SESSION_SECRET)
        .update(payload)
        .digest('base64url');
    return `${Buffer.from(payload, 'utf8').toString('base64url')}.${sig}`;
}
function verifySessionCookie(token) {
    if (!token)
        return null;
    const parts = token.split('.');
    if (parts.length !== 2)
        return null;
    const [payloadB64, sig] = parts;
    const payload = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const expectedSig = node_crypto_1.default
        .createHmac('sha256', env_1.env.SESSION_SECRET)
        .update(payload)
        .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !node_crypto_1.default.timingSafeEqual(a, b)) {
        return null;
    }
    const [email, expStr] = payload.split('|');
    if (email !== env_1.env.FOUNDER_EMAIL || Number(expStr) < Date.now()) {
        return null;
    }
    return { email };
}
function verifyFounderPasscode(passcode) {
    const trimmed = passcode.trim();
    if (!/^\d{8,12}$/.test(trimmed))
        return false;
    const providedHash = node_crypto_1.default.createHash('sha256').update(trimmed).digest();
    const expectedHash = node_crypto_1.default.createHash('sha256').update(env_1.env.FOUNDER_PASSCODE).digest();
    return node_crypto_1.default.timingSafeEqual(providedHash, expectedHash);
}
function verifyFounderCredentials(email, password) {
    const normalizedEmail = email.trim().toLowerCase();
    const expectedEmail = env_1.env.FOUNDER_EMAIL.trim().toLowerCase();
    if (normalizedEmail !== expectedEmail)
        return false;
    const providedHash = node_crypto_1.default.createHash('sha256').update(password).digest();
    const expectedHash = node_crypto_1.default.createHash('sha256').update(env_1.env.FOUNDER_PASSWORD).digest();
    return node_crypto_1.default.timingSafeEqual(providedHash, expectedHash);
}
function issueFounderSessionCookie(res, email) {
    const ttlMs = 8 * 60 * 60 * 1000; // 8 hours
    const token = signSession(email, Date.now() + ttlMs);
    res.cookie(COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'strict',
        secure: env_1.env.NODE_ENV === 'production',
        maxAge: ttlMs,
        path: '/',
    });
}
function clearFounderSessionCookie(res) {
    res.clearCookie(COOKIE_NAME, { path: '/' });
}
function requireFounderAuth(req, res, next) {
    const token = req.cookies?.[COOKIE_NAME];
    const verified = verifySessionCookie(token);
    if (!verified) {
        res.status(401).json({ error: 'Founder authentication required' });
        return;
    }
    next();
}
