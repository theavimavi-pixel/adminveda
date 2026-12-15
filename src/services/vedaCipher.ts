/**
 * VedaCipher v1 — Zero-Knowledge Compression + AES-256-GCM + Blind Indexing
 *
 * Binary-compatible with `lib/veda-cipher.js` (Cloudflare Workers).
 * Packet layout:
 *   [ ASCII Header: "v1:<keyId>:" ] [ 12-byte random IV ] [ AES-256-GCM Ciphertext + 16-byte Auth Tag ]
 */
import crypto from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export const CIPHER_VERSION = 'v1';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const MAX_HEADER_SCAN = 32;
const COLON_BYTE = 58;

export interface VedaChunk<T = Record<string, unknown>> {
  schema: 'vedachunk.v1';
  bookId: string;
  chunkIndex: number;
  totalChunks: number;
  r2Key: string;
  count: number;
  shlokas: T[];
}

export function sanitizeText(text: unknown): string {
  return String(text ?? '')
    .replace(/^\uFEFF/, '')
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function sanitizeDeep<T>(value: T): T {
  if (typeof value === 'string') return sanitizeText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeDeep(v);
    }
    return out as T;
  }
  return value;
}

function hexKeyToBuffer(hexKey: string): Buffer {
  const clean = (hexKey ?? '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error('Invalid VEDA_MASTER_KEY: expected a 64-character hex string (32 bytes / 256-bit).');
  }
  return Buffer.from(clean, 'hex');
}

export function parseHeader(packetBytes: Uint8Array | Buffer): {
  version: string;
  keyId: string;
  headerLength: number;
} {
  const buf = Buffer.isBuffer(packetBytes) ? packetBytes : Buffer.from(packetBytes);
  const scanLimit = Math.min(buf.length, MAX_HEADER_SCAN);

  let firstColon = -1;
  let secondColon = -1;
  for (let i = 0; i < scanLimit; i++) {
    if (buf[i] === COLON_BYTE) {
      if (firstColon === -1) firstColon = i;
      else {
        secondColon = i;
        break;
      }
    }
  }

  if (firstColon <= 0 || secondColon <= firstColon + 1) {
    throw new Error('Invalid VedaCipher packet: malformed header.');
  }

  return {
    version: buf.subarray(0, firstColon).toString('utf8'),
    keyId: buf.subarray(firstColon + 1, secondColon).toString('utf8'),
    headerLength: secondColon + 1,
  };
}

export function encryptChunk(dataObj: unknown, hexKey: string, keyId = 'k1'): Buffer {
  if (!/^[a-zA-Z0-9_-]{1,16}$/.test(keyId)) {
    throw new Error('Invalid keyId: use 1-16 alphanumeric, underscore, or hyphen characters.');
  }

  const keyBuf = hexKeyToBuffer(hexKey);
  const jsonBuf = Buffer.from(JSON.stringify(dataObj), 'utf8');
  const compressed = gzipSync(jsonBuf, { level: 9 });

  const headerBuf = Buffer.from(`${CIPHER_VERSION}:${keyId}:`, 'utf8');
  const iv = crypto.randomBytes(IV_LENGTH);

  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(headerBuf);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // Matches Web Crypto AES-GCM layout: [header][12-byte IV][ciphertext][16-byte tag]
  return Buffer.concat([headerBuf, iv, encrypted, authTag]);
}

export function decryptChunk<T = unknown>(
  packetBytes: Uint8Array | Buffer,
  keyRing: Record<string, string>,
): T {
  const buf = Buffer.isBuffer(packetBytes) ? packetBytes : Buffer.from(packetBytes);
  const { version, keyId, headerLength } = parseHeader(buf);

  if (version !== CIPHER_VERSION) {
    throw new Error(`Unsupported VedaCipher version: ${version}`);
  }
  const hexKey = keyRing?.[keyId];
  if (!hexKey) {
    throw new Error(`Missing decryption key in keyRing for keyId "${keyId}".`);
  }
  if (buf.length <= headerLength + IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error('Invalid VedaCipher packet: truncated payload.');
  }

  const headerBuf = buf.subarray(0, headerLength);
  const iv = buf.subarray(headerLength, headerLength + IV_LENGTH);
  const authTag = buf.subarray(buf.length - AUTH_TAG_LENGTH);
  const ciphertext = buf.subarray(headerLength + IV_LENGTH, buf.length - AUTH_TAG_LENGTH);

  const keyBuf = hexKeyToBuffer(hexKey);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAAD(headerBuf);
  decipher.setAuthTag(authTag);

  let compressed: Buffer;
  try {
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('VedaCipher decryption failed: authentication tag mismatch (wrong key or tampered data).');
  }

  const rawJson = gunzipSync(compressed).toString('utf8');
  return JSON.parse(rawJson) as T;
}

export function normalizeForBlindIndex(shlokaText: string): string {
  return sanitizeText(shlokaText)
    .toLowerCase()
    .replace(/[\s\u0964\u0965\u0966-\u096F0-9.,;:!?'"`()[\]{}\-–—_/\\|@#$%^&*+=~<>]+/g, '');
}

export function makeBlindIndex(shlokaText: string, indexSecret: string): string {
  const secret = (indexSecret ?? '').trim();
  if (secret.length < 16) {
    throw new Error('Invalid VEDA_INDEX_KEY: must be a secret string of at least 16 characters.');
  }
  const normalized = normalizeForBlindIndex(shlokaText);
  if (!normalized) {
    throw new Error('Cannot create blind index: input contains no indexable characters.');
  }
  return crypto.createHmac('sha256', secret).update(normalized, 'utf8').digest('hex');
}

export function makeKvKey(shlokaText: string, indexSecret: string, prefix = 'shloka:'): string {
  return `${prefix}${makeBlindIndex(shlokaText, indexSecret)}`;
}

export function createVedaChunks<T extends Record<string, unknown>>(
  shlokasArray: T[],
  options: { bookId?: string; chunkSize?: number; sanitize?: boolean } = {},
): VedaChunk<T>[] {
  const { bookId = 'unknown', chunkSize = 25, sanitize = true } = options;
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 200) {
    throw new RangeError('chunkSize must be an integer between 1 and 200.');
  }

  const safeBookId =
    String(bookId)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'unknown';

  const prepared = sanitize ? shlokasArray.map((s) => sanitizeDeep(s)) : shlokasArray;
  const totalChunks = Math.ceil(prepared.length / chunkSize);
  const chunks: VedaChunk<T>[] = [];

  for (let idx = 0; idx < totalChunks; idx++) {
    const slice = prepared.slice(idx * chunkSize, (idx + 1) * chunkSize);
    const partNum = String(idx + 1).padStart(4, '0');
    chunks.push({
      schema: 'vedachunk.v1',
      bookId: safeBookId,
      chunkIndex: idx,
      totalChunks,
      r2Key: `books/${safeBookId}/chunk-${partNum}.vc1`,
      count: slice.length,
      shlokas: slice,
    });
  }

  return chunks;
}

/**
 * Splits raw extracted book text (PDF/DOCX/TXT/OCR) into structured shloka/passage records
 * ready for VedaChunks + Blind Indexing.
 * - Prefers splitting on double-danda verse boundaries (॥ ... ॥) when Devanagari verses exist
 * - Falls back to clean paragraph blocks (max ~900 chars) for prose/commentary
 */
export function splitBookTextToShlokas(rawText: string): Array<{
  verse: string;
  sanskrit: string;
}> {
  const clean = sanitizeText(rawText);
  if (!clean) return [];

  const hasDanda = /॥/.test(clean);
  const rawUnits: string[] = [];

  if (hasDanda) {
    // Split after closing double-danda with optional verse number like ॥ 2.47 ॥ or ॥४७॥
    const parts = clean.split(/(?<=॥(?:\s*[\d०-९]+(?:\.[\d०-९]+)*\s*॥)?)\s*/);
    for (const p of parts) {
      const trimmed = p.trim();
      if (trimmed.length >= 8) rawUnits.push(trimmed);
    }
  }

  if (rawUnits.length < 2) {
    rawUnits.length = 0;
    const paras = clean.split(/\n{2,}/);
    for (const para of paras) {
      const trimmed = para.trim();
      if (!trimmed) continue;
      if (trimmed.length <= 900) {
        rawUnits.push(trimmed);
      } else {
        // Chunk long prose paragraphs on sentence boundaries
        let cur = '';
        for (const sent of trimmed.split(/(?<=[।.!?])\s+/)) {
          if (cur.length + sent.length > 900 && cur) {
            rawUnits.push(cur.trim());
            cur = sent;
          } else {
            cur = cur ? `${cur} ${sent}` : sent;
          }
        }
        if (cur.trim()) rawUnits.push(cur.trim());
      }
    }
  }

  return rawUnits.map((text, idx) => ({
    verse: String(idx + 1),
    sanskrit: text,
  }));
}
