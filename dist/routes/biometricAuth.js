"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createBiometricAuthRouter = createBiometricAuthRouter;
const node_crypto_1 = __importDefault(require("node:crypto"));
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const express_1 = require("express");
const zod_1 = require("zod");
const env_1 = require("../config/env");
const founderAuth_1 = require("../middleware/founderAuth");
function signBiometricToken(cred) {
    const payload = JSON.stringify({
        v: 1,
        email: env_1.env.FOUNDER_EMAIL,
        credentialId: cred.credentialId,
        publicKeySpki: cred.publicKeySpki,
        algorithm: cred.algorithm,
        enrolledAt: cred.enrolledAt,
    });
    const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
    const sig = node_crypto_1.default
        .createHmac('sha256', env_1.env.SESSION_SECRET)
        .update(`vf_bio_v1:${payloadB64}`)
        .digest('base64url');
    return `${payloadB64}.${sig}`;
}
function verifyBiometricToken(token) {
    if (!token || typeof token !== 'string')
        return null;
    const parts = token.split('.');
    if (parts.length !== 2)
        return null;
    const [payloadB64, sig] = parts;
    if (!payloadB64 || !sig)
        return null;
    const expectedSig = node_crypto_1.default
        .createHmac('sha256', env_1.env.SESSION_SECRET)
        .update(`vf_bio_v1:${payloadB64}`)
        .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !node_crypto_1.default.timingSafeEqual(a, b)) {
        return null;
    }
    try {
        const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
        if (parsed.v !== 1 || parsed.email !== env_1.env.FOUNDER_EMAIL || !parsed.credentialId) {
            return null;
        }
        return {
            credentialId: parsed.credentialId,
            publicKeySpki: parsed.publicKeySpki,
            algorithm: parsed.algorithm,
            enrolledAt: parsed.enrolledAt || new Date().toISOString(),
            deviceLabel: 'Verified Device Token',
        };
    }
    catch {
        return null;
    }
}
function readCredentials(filePath) {
    try {
        if (!node_fs_1.default.existsSync(filePath))
            return [];
        const parsed = JSON.parse(node_fs_1.default.readFileSync(filePath, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        return [];
    }
}
function writeCredentials(filePath, creds) {
    const tmp = `${filePath}.tmp`;
    node_fs_1.default.writeFileSync(tmp, JSON.stringify(creds, null, 2), 'utf8');
    node_fs_1.default.renameSync(tmp, filePath);
}
function createBiometricAuthRouter(store, dataDir) {
    const router = (0, express_1.Router)();
    const dir = dataDir ?? node_path_1.default.resolve(process.cwd(), 'data');
    node_fs_1.default.mkdirSync(dir, { recursive: true });
    const credFile = node_path_1.default.join(dir, 'founder-biometric.json');
    const pendingChallenges = new Map();
    // Cleanup expired challenges
    const pruneChallenges = () => {
        const now = Date.now();
        for (const [key, val] of pendingChallenges.entries()) {
            if (val.expiresAt < now)
                pendingChallenges.delete(key);
        }
    };
    // 1. Check whether any fingerprint credential is registered
    router.get('/status', (_req, res) => {
        const creds = readCredentials(credFile);
        res.json({
            enrolled: creds.length > 0,
            count: creds.length,
        });
    });
    // 2. Register hardware fingerprint credential (requires already-authenticated Founder session)
    router.post('/register', founderAuth_1.requireFounderAuth, (req, res) => {
        const schema = zod_1.z.object({
            credentialId: zod_1.z.string().min(12),
            publicKeySpki: zod_1.z.string().min(1),
            algorithm: zod_1.z.number().int().optional(),
            deviceLabel: zod_1.z.string().max(120).optional(),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Valid WebAuthn credentialId and publicKeySpki required' });
            return;
        }
        const newCred = {
            credentialId: parsed.data.credentialId,
            publicKeySpki: parsed.data.publicKeySpki,
            algorithm: parsed.data.algorithm,
            enrolledAt: new Date().toISOString(),
            deviceLabel: parsed.data.deviceLabel || 'Founder Device Sensor',
        };
        const creds = readCredentials(credFile).filter((c) => c.credentialId !== parsed.data.credentialId);
        creds.unshift(newCred);
        writeCredentials(credFile, creds.slice(0, 5));
        const biometricToken = signBiometricToken(newCred);
        store.appendAudit('BIOMETRIC_ENROLLED', env_1.env.FOUNDER_EMAIL, `Enrolled hardware WebAuthn fingerprint (${parsed.data.credentialId.slice(0, 12)}...)`);
        res.json({ enrolled: true, credentialId: parsed.data.credentialId, biometricToken });
    });
    // 3. Issue a single-use 32-byte cryptographic challenge for fingerprint login
    router.post('/challenge', (req, res) => {
        pruneChallenges();
        const creds = readCredentials(credFile);
        const tokenCred = verifyBiometricToken(req.body?.biometricToken);
        const allowIds = new Set(creds.map((c) => c.credentialId));
        if (tokenCred) {
            allowIds.add(tokenCred.credentialId);
        }
        if (allowIds.size === 0) {
            res.status(404).json({ error: 'No fingerprint enrolled on this device yet. Login with 8-digit passcode to enroll.' });
            return;
        }
        const challenge = node_crypto_1.default.randomBytes(32).toString('base64url');
        const challengeId = node_crypto_1.default.randomBytes(16).toString('hex');
        pendingChallenges.set(challengeId, {
            challenge,
            expiresAt: Date.now() + 5 * 60 * 1000,
        });
        res.json({
            challengeId,
            challenge,
            allowCredentialIds: Array.from(allowIds),
        });
    });
    // 4. Verify WebAuthn fingerprint assertion and issue real vf_founder_session cookie
    router.post('/verify', (req, res) => {
        pruneChallenges();
        const schema = zod_1.z.object({
            challengeId: zod_1.z.string().min(8),
            credentialId: zod_1.z.string().min(12),
            biometricToken: zod_1.z.string().optional(),
            clientDataJSON: zod_1.z.string().min(10),
            authenticatorData: zod_1.z.string().min(10),
            signature: zod_1.z.string().min(10),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid biometric assertion payload' });
            return;
        }
        const pending = pendingChallenges.get(parsed.data.challengeId);
        pendingChallenges.delete(parsed.data.challengeId);
        if (!pending || pending.expiresAt < Date.now()) {
            res.status(401).json({ error: 'Fingerprint challenge expired. Scan again.' });
            return;
        }
        const creds = readCredentials(credFile);
        let matched = creds.find((c) => c.credentialId === parsed.data.credentialId);
        // Survive ephemeral container restarts (e.g., Render free tier) using HMAC-signed biometricToken
        if (!matched && parsed.data.biometricToken) {
            const tokenCred = verifyBiometricToken(parsed.data.biometricToken);
            if (tokenCred && tokenCred.credentialId === parsed.data.credentialId) {
                matched = tokenCred;
                // Re-hydrate local credential file for subsequent checks
                const updated = creds.filter((c) => c.credentialId !== tokenCred.credentialId);
                updated.unshift(tokenCred);
                try {
                    writeCredentials(credFile, updated.slice(0, 5));
                }
                catch {
                    // Non-fatal on read-only FS
                }
            }
        }
        if (!matched) {
            store.appendAudit('BIOMETRIC_FAILED', env_1.env.FOUNDER_EMAIL, 'Unknown fingerprint credential attempted');
            res.status(401).json({ error: 'Unrecognized fingerprint credential on this device' });
            return;
        }
        try {
            const clientDataBuf = Buffer.from(parsed.data.clientDataJSON, 'base64url');
            const authDataBuf = Buffer.from(parsed.data.authenticatorData, 'base64url');
            const sigBuf = Buffer.from(parsed.data.signature, 'base64url');
            const clientData = JSON.parse(clientDataBuf.toString('utf8'));
            if (clientData.type !== 'webauthn.get' || clientData.challenge !== pending.challenge) {
                res.status(401).json({ error: 'Fingerprint challenge mismatch' });
                return;
            }
            // Check WebAuthn authenticatorData flags: UP (0x01) + UV (0x04) must both be set
            if (authDataBuf.length < 37 || (authDataBuf[32] & 0x05) !== 0x05 || sigBuf.length === 0) {
                res.status(401).json({ error: 'Hardware biometric user verification flag missing' });
                return;
            }
            // Signature verification is mandatory: a credential without a public key can never log in.
            if (!matched.publicKeySpki) {
                res.status(401).json({ error: 'Fingerprint credential has no public key; re-enroll it' });
                return;
            }
            {
                const spkiBuf = Buffer.from(matched.publicKeySpki, 'base64url');
                const publicKey = node_crypto_1.default.createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
                const clientDataHash = node_crypto_1.default.createHash('sha256').update(clientDataBuf).digest();
                const signedPayload = Buffer.concat([authDataBuf, clientDataHash]);
                const validSig = node_crypto_1.default.verify('sha256', signedPayload, publicKey, sigBuf);
                if (!validSig) {
                    store.appendAudit('BIOMETRIC_FAILED', env_1.env.FOUNDER_EMAIL, 'Invalid WebAuthn cryptographic signature');
                    res.status(401).json({ error: 'Fingerprint cryptographic signature verification failed' });
                    return;
                }
            }
            (0, founderAuth_1.issueFounderSessionCookie)(res, env_1.env.FOUNDER_EMAIL);
            store.appendAudit('LOGIN_BIOMETRIC', env_1.env.FOUNDER_EMAIL, 'Founder authenticated via Hardware Fingerprint Sensor (WebAuthn)');
            res.json({ authenticated: true, email: env_1.env.FOUNDER_EMAIL, method: 'fingerprint' });
        }
        catch {
            res.status(401).json({ error: 'Fingerprint verification failed' });
        }
    });
    // 5. Optional: remove biometric credentials (authenticated)
    router.delete('/reset', founderAuth_1.requireFounderAuth, (_req, res) => {
        writeCredentials(credFile, []);
        store.appendAudit('BIOMETRIC_RESET', env_1.env.FOUNDER_EMAIL, 'Cleared enrolled fingerprint credentials');
        res.json({ enrolled: false });
    });
    return router;
}
