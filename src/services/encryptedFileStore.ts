/**
 * VedaFlow v3.1 — Authenticated Encrypted Local State Store (AES-256-GCM + Key Rotation) (P1)
 *
 * Replaces unprotected plaintext JSON persistence (`main-aligned-sessions.json`,
 * `enterprise-control.json`, `founder-vault.json`) with authenticated AES-256-GCM envelopes:
 *   Format: "VFENC1:<keyId>:<base64url(iv12 || authTag16 || ciphertext)>"
 *   AAD   : "VFENC1:<keyId>:<filename>" (prevents file-swap & header tampering)
 *
 * Supports key rotation via key ring (`k1`, `k2`, etc.) and fails closed on wrong keys
 * or tampered ciphertext. In NODE_ENV=production, refuses to write plaintext.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env';

const ENVELOPE_MAGIC = 'VFENC1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface StateKeyRing {
  activeKeyId: string;
  keys: Record<string, Buffer>;
}

function normalizeTo32ByteKey(rawKey: string): Buffer {
  const clean = rawKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(clean)) {
    return Buffer.from(clean, 'hex');
  }
  return crypto.createHash('sha256').update(clean, 'utf8').digest();
}

export function buildStateKeyRing(override?: {
  activeKeyId?: string;
  keys?: Record<string, string>;
}): StateKeyRing {
  const keys: Record<string, Buffer> = {};
  if (override?.keys) {
    for (const [kid, val] of Object.entries(override.keys)) {
      if (val && val.trim()) keys[kid] = normalizeTo32ByteKey(val);
    }
    const activeKeyId = override.activeKeyId || Object.keys(keys)[0] || 'k1';
    if (!keys[activeKeyId]) {
      throw new Error(`Active state encryption keyId "${activeKeyId}" is missing from keyRing.`);
    }
    return { activeKeyId, keys };
  }

  const activeKeyId = env.STATE_ENCRYPTION_KEY_ID || env.VEDA_ACTIVE_KEY_ID || 'k1';
  if (env.STATE_ENCRYPTION_KEY.trim()) {
    keys[activeKeyId] = normalizeTo32ByteKey(env.STATE_ENCRYPTION_KEY);
  }
  if (env.STATE_ENCRYPTION_KEY_PREVIOUS.trim()) {
    keys.prev = normalizeTo32ByteKey(env.STATE_ENCRYPTION_KEY_PREVIOUS);
  }
  if (env.VEDA_MASTER_KEY.trim()) {
    keys[activeKeyId] ??= normalizeTo32ByteKey(env.VEDA_MASTER_KEY);
    keys.master = normalizeTo32ByteKey(env.VEDA_MASTER_KEY);
  }
  // Fallback derived from VEDAPACK_SECRET_KEY (still blocked from default secret in production by env.ts)
  keys[activeKeyId] ??= normalizeTo32ByteKey(env.VEDAPACK_SECRET_KEY);
  keys.vp = normalizeTo32ByteKey(env.VEDAPACK_SECRET_KEY);

  return { activeKeyId, keys };
}

export function encryptJsonEnvelope(
  data: unknown,
  filenameLabel: string,
  ring: StateKeyRing = buildStateKeyRing(),
): string {
  const key = ring.keys[ring.activeKeyId];
  if (!key) throw new Error(`Missing encryption key for keyId "${ring.activeKeyId}".`);

  const header = `${ENVELOPE_MAGIC}:${ring.activeKeyId}`;
  const aad = Buffer.from(`${header}:${path.basename(filenameLabel)}`, 'utf8');
  const iv = crypto.randomBytes(IV_BYTES);
  const plain = Buffer.from(JSON.stringify(data), 'utf8');

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();

  const packed = Buffer.concat([iv, tag, ciphertext]).toString('base64url');
  return `${header}:${packed}`;
}

export function decryptJsonEnvelope<T>(
  rawContent: string,
  filenameLabel: string,
  ring: StateKeyRing = buildStateKeyRing(),
): { data: T; encrypted: boolean; keyId: string | null } {
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith(`${ENVELOPE_MAGIC}:`)) {
    // Legacy plaintext JSON support ONLY outside strict encrypted-only production mode
    if (env.NODE_ENV === 'production' && env.REQUIRE_ENCRYPTED_LOCAL_STATE) {
      throw new Error(`Refusing to read unencrypted plaintext state file "${path.basename(filenameLabel)}" in production.`);
    }
    return { data: JSON.parse(trimmed) as T, encrypted: false, keyId: null };
  }

  const firstColon = trimmed.indexOf(':');
  const secondColon = trimmed.indexOf(':', firstColon + 1);
  if (firstColon === -1 || secondColon === -1) {
    throw new Error('Malformed encrypted state envelope header.');
  }
  const keyId = trimmed.slice(firstColon + 1, secondColon);
  const payloadB64 = trimmed.slice(secondColon + 1);
  const key = ring.keys[keyId];
  if (!key) {
    throw new Error(`Decryption key "${keyId}" not found in state key ring.`);
  }

  const raw = Buffer.from(payloadB64, 'base64url');
  if (raw.toString('base64url') !== payloadB64) {
    throw new Error(`Authenticated decryption failed for "${path.basename(filenameLabel)}" (non-canonical or tampered encoding).`);
  }
  if (raw.length < IV_BYTES + TAG_BYTES + 2) {
    throw new Error('Truncated encrypted state envelope.');
  }

  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);
  const aad = Buffer.from(`${ENVELOPE_MAGIC}:${keyId}:${path.basename(filenameLabel)}`, 'utf8');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);

  let plainBuf: Buffer;
  try {
    plainBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error(`Authenticated decryption failed for "${path.basename(filenameLabel)}" (wrong key or tampered ciphertext).`);
  }

  return {
    data: JSON.parse(plainBuf.toString('utf8')) as T,
    encrypted: true,
    keyId,
  };
}

export function writeEncryptedStateFile(
  filePath: string,
  data: unknown,
  ring?: StateKeyRing,
): { sha256: string; keyId: string } {
  const effectiveRing = ring ?? buildStateKeyRing();
  const envelope = encryptJsonEnvelope(data, filePath, effectiveRing);
  const tmp = `${filePath}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmp, envelope, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return {
    sha256: crypto.createHash('sha256').update(envelope, 'utf8').digest('hex'),
    keyId: effectiveRing.activeKeyId,
  };
}

export function readEncryptedStateFile<T>(
  filePath: string,
  ring?: StateKeyRing,
): { data: T; encrypted: boolean; keyId: string | null } | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  return decryptJsonEnvelope<T>(raw, filePath, ring ?? buildStateKeyRing());
}
