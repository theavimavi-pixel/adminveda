/**
 * VedaCipher v1 — Zero-Knowledge Compression + AES-256-GCM + Blind Indexing
 *
 * Zero external dependencies. Runs identically on:
 *   - Cloudflare Workers (admin.vedaflow.me & vedaflow.me)
 *   - Node.js 18+ / 20+ / 22+ / 24+ (Render backend & local CLI)
 *
 * Binary Packet Layout:
 *   [ ASCII Header: "v1:<keyId>:" ] [ 12-byte random IV ] [ AES-256-GCM Ciphertext + 16-byte Auth Tag ]
 *   Header bytes are bound as Additional Authenticated Data (AAD) to prevent header tampering.
 */

export const CIPHER_VERSION = "v1";
const IV_LENGTH = 12;
const MAX_HEADER_SCAN = 32;
const COLON_BYTE = 58; // ASCII ':'

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function getCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle || !c.getRandomValues) {
    throw new Error("Web Crypto API is unavailable in this runtime (requires Node 18+ or Cloudflare Workers).");
  }
  return c;
}

/**
 * Normalize and clean raw OCR/PDF text before chunking/storage.
 * - Applies Unicode NFC normalization (keeps Devanagari/Sanskrit matras & conjuncts consistent)
 * - Removes UTF-8 BOM (\uFEFF)
 * - Preserves ZWJ (\u200D) and ZWNJ (\u200C) required by Sanskrit/Hindi half-letters
 * - Normalizes CRLF/CR line endings and collapses excess horizontal spaces
 */
export function sanitizeText(text) {
  return String(text ?? "")
    .replace(/^\uFEFF/, "")
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Recursively sanitize all string leaves in an object/array (for ingestion pipelines).
 */
export function sanitizeDeep(value) {
  if (typeof value === "string") return sanitizeText(value);
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeDeep(v);
    }
    return out;
  }
  return value;
}

/**
 * Lossless Gzip compression using standard Web Streams (deadlock-free via pipeThrough).
 */
async function compressGzip(bytes) {
  if (typeof CompressionStream === "undefined") {
    throw new Error("CompressionStream is unavailable in this runtime (requires Node 18+ or Cloudflare Workers).");
  }
  const readable = new Response(bytes).body.pipeThrough(new CompressionStream("gzip"));
  const buf = await new Response(readable).arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * Lossless Gzip decompression using standard Web Streams.
 */
async function decompressGzip(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream is unavailable in this runtime (requires Node 18+ or Cloudflare Workers).");
  }
  const readable = new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"));
  const buf = await new Response(readable).arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * Validate and convert a 64-character hex string (256-bit key) to Uint8Array(32).
 */
function hexKeyToBytes(hexKey) {
  if (typeof hexKey !== "string" || !/^[0-9a-fA-F]{64}$/.test(hexKey.trim())) {
    throw new Error("Invalid VEDA_MASTER_KEY: expected a 64-character hex string (32 bytes / 256-bit).");
  }
  const clean = hexKey.trim();
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function importAesKey(hexKey, usages) {
  const raw = hexKeyToBytes(hexKey);
  return getCrypto().subtle.importKey("raw", raw, { name: "AES-GCM" }, false, usages);
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("Expected Uint8Array, ArrayBuffer, or Buffer.");
}

/**
 * Inspect a VedaCipher packet header without decrypting (useful for key rotation audits).
 * Returns { version, keyId, headerLength }.
 */
export function parseHeader(packetBytes) {
  const bytes = toUint8Array(packetBytes);
  const scanLimit = Math.min(bytes.length, MAX_HEADER_SCAN);

  let firstColon = -1;
  let secondColon = -1;
  for (let i = 0; i < scanLimit; i++) {
    if (bytes[i] === COLON_BYTE) {
      if (firstColon === -1) {
        firstColon = i;
      } else {
        secondColon = i;
        break;
      }
    }
  }

  if (firstColon <= 0 || secondColon <= firstColon + 1) {
    throw new Error("Invalid VedaCipher packet: malformed header.");
  }

  const version = textDecoder.decode(bytes.subarray(0, firstColon));
  const keyId = textDecoder.decode(bytes.subarray(firstColon + 1, secondColon));

  return {
    version,
    keyId,
    headerLength: secondColon + 1
  };
}

/**
 * Encrypt any JSON-serializable chunk object into a compact Raw Binary VedaCipher packet.
 * Strictly lossless (0.0 KB diff on round-trip).
 *
 * @param {object} dataObj - Chunk data object (e.g. from createVedaChunks)
 * @param {string} hexKey - 64-char hex AES-256 key
 * @param {string} [keyId="k1"] - Key version tag (alphanumeric, e.g. "k1", "k2")
 * @returns {Promise<Uint8Array>} Raw binary packet ready for Cloudflare R2 / D1 BLOB
 */
export async function encryptChunk(dataObj, hexKey, keyId = "k1") {
  if (!/^[a-zA-Z0-9_-]{1,16}$/.test(keyId)) {
    throw new Error("Invalid keyId: use 1-16 alphanumeric, underscore, or hyphen characters.");
  }

  const jsonBytes = textEncoder.encode(JSON.stringify(dataObj));
  const compressed = await compressGzip(jsonBytes);

  const headerBytes = textEncoder.encode(`${CIPHER_VERSION}:${keyId}:`);
  const iv = getCrypto().getRandomValues(new Uint8Array(IV_LENGTH));
  const key = await importAesKey(hexKey, ["encrypt"]);

  const cipherBuf = await getCrypto().subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: headerBytes },
    key,
    compressed
  );
  const cipherBytes = new Uint8Array(cipherBuf);

  const packet = new Uint8Array(headerBytes.length + IV_LENGTH + cipherBytes.length);
  packet.set(headerBytes, 0);
  packet.set(iv, headerBytes.length);
  packet.set(cipherBytes, headerBytes.length + IV_LENGTH);

  return packet;
}

/**
 * Decrypt a Raw Binary VedaCipher packet back into its exact original JSON object.
 *
 * @param {Uint8Array|ArrayBuffer} packetBytes - Encrypted binary packet from R2/D1
 * @param {Record<string, string>} keyRing - Map of keyId -> 64-char hex key, e.g. { k1: env.VEDA_MASTER_KEY }
 * @returns {Promise<any>} Original decrypted JSON object
 */
export async function decryptChunk(packetBytes, keyRing) {
  const bytes = toUint8Array(packetBytes);
  const { version, keyId, headerLength } = parseHeader(bytes);

  if (version !== CIPHER_VERSION) {
    throw new Error(`Unsupported VedaCipher version: ${version}`);
  }
  if (!keyRing || typeof keyRing !== "object" || !keyRing[keyId]) {
    throw new Error(`Missing decryption key in keyRing for keyId "${keyId}".`);
  }
  if (bytes.length <= headerLength + IV_LENGTH + 16) {
    throw new Error("Invalid VedaCipher packet: truncated payload.");
  }

  const headerBytes = bytes.subarray(0, headerLength);
  const iv = bytes.subarray(headerLength, headerLength + IV_LENGTH);
  const ciphertext = bytes.subarray(headerLength + IV_LENGTH);

  const key = await importAesKey(keyRing[keyId], ["decrypt"]);
  let compressedBuf;
  try {
    compressedBuf = await getCrypto().subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: headerBytes },
      key,
      ciphertext
    );
  } catch {
    throw new Error("VedaCipher decryption failed: authentication tag mismatch (wrong key or tampered data).");
  }

  const rawBytes = await decompressGzip(new Uint8Array(compressedBuf));
  return JSON.parse(textDecoder.decode(rawBytes));
}

/**
 * Normalize a shloka/query string for Layer 1 Blind Indexing.
 * Strips whitespace, dandas (।, ॥), punctuation, ASCII digits, and Devanagari digits (०-९).
 */
export function normalizeForBlindIndex(shlokaText) {
  return sanitizeText(shlokaText)
    .toLowerCase()
    .replace(/[\s\u0964\u0965\u0966-\u096F0-9.,;:!?'"`()[\]{}\-–—_/\\|@#$%^&*+=~<>]+/g, "");
}

/**
 * Compute Layer 1 Blind Index (HMAC-SHA256 64-char hex fingerprint).
 * Safe to store as a Cloudflare KV key because the original shloka cannot be reversed from it.
 *
 * @param {string} shlokaText - Raw Sanskrit, Hindi, English, or Hinglish query
 * @param {string} indexSecret - Secret VEDA_INDEX_KEY shared by admin & main app
 * @returns {Promise<string>} 64-char lowercase alphanumeric hex string
 */
export async function makeBlindIndex(shlokaText, indexSecret) {
  if (typeof indexSecret !== "string" || indexSecret.trim().length < 16) {
    throw new Error("Invalid VEDA_INDEX_KEY: must be a secret string of at least 16 characters.");
  }

  const normalized = normalizeForBlindIndex(shlokaText);
  if (!normalized) {
    throw new Error("Cannot create blind index: input contains no indexable characters.");
  }

  const key = await getCrypto().subtle.importKey(
    "raw",
    textEncoder.encode(indexSecret.trim()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const sigBuf = await getCrypto().subtle.sign("HMAC", key, textEncoder.encode(normalized));
  const sigBytes = new Uint8Array(sigBuf);
  let hex = "";
  for (let i = 0; i < sigBytes.length; i++) {
    hex += sigBytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Convenience helper to produce a namespaced Cloudflare KV key (e.g. "shloka:<64-hex>").
 */
export async function makeKvKey(shlokaText, indexSecret, prefix = "shloka:") {
  const hash = await makeBlindIndex(shlokaText, indexSecret);
  return `${prefix}${hash}`;
}

/**
 * Split a book's shlokas into compact VedaChunks (default: 25 shlokas per chunk)
 * so Cloudflare Workers never exceed RAM limits and decrypt in < 1ms.
 *
 * @param {Array<object>} shlokasArray - Array of verse objects
 * @param {object} [options]
 * @param {string} [options.bookId="unknown"] - URL-safe book slug (e.g. "bhagavad-gita")
 * @param {number} [options.chunkSize=25] - Shlokas per chunk (recommended: 20-50)
 * @param {boolean} [options.sanitize=true] - Apply Unicode NFC + whitespace cleanup before chunking
 */
export function createVedaChunks(shlokasArray, options = {}) {
  if (!Array.isArray(shlokasArray)) {
    throw new TypeError("shlokasArray must be an Array.");
  }
  const { bookId = "unknown", chunkSize = 25, sanitize = true } = options;
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 200) {
    throw new RangeError("chunkSize must be an integer between 1 and 200.");
  }

  const safeBookId = String(bookId)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unknown";

  const prepared = sanitize ? shlokasArray.map(sanitizeDeep) : shlokasArray;
  const totalChunks = Math.ceil(prepared.length / chunkSize);
  const chunks = [];

  for (let idx = 0; idx < totalChunks; idx++) {
    const slice = prepared.slice(idx * chunkSize, (idx + 1) * chunkSize);
    const partNum = String(idx + 1).padStart(4, "0");
    chunks.push({
      schema: "vedachunk.v1",
      bookId: safeBookId,
      chunkIndex: idx,
      totalChunks,
      r2Key: `books/${safeBookId}/chunk-${partNum}.vc1`,
      count: slice.length,
      shlokas: slice
    });
  }

  return chunks;
}

/**
 * Build a keyRing object from Cloudflare Worker `env` or Node `process.env`.
 * Supports:
 *   - VEDA_MASTER_KEY (mapped to "k1", or VEDA_ACTIVE_KEY_ID)
 *   - VEDA_MASTER_KEY_K2 (optional rotated key mapped to "k2")
 *   - VEDA_KEY_RING (optional JSON string e.g. '{"k1":"...","k2":"..."}')
 */
export function buildKeyRing(env = {}) {
  const ring = {};

  if (env.VEDA_KEY_RING) {
    const parsed = typeof env.VEDA_KEY_RING === "string"
      ? JSON.parse(env.VEDA_KEY_RING)
      : env.VEDA_KEY_RING;
    Object.assign(ring, parsed);
  }

  const activeId = env.VEDA_ACTIVE_KEY_ID || "k1";
  if (env.VEDA_MASTER_KEY) {
    ring[activeId] = env.VEDA_MASTER_KEY;
  }
  if (env.VEDA_MASTER_KEY_K2) {
    ring.k2 = env.VEDA_MASTER_KEY_K2;
  }

  return ring;
}
