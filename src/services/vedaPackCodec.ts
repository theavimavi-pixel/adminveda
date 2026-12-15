import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);

export interface VedaPackMetadata {
  title: string;
  sourceFile?: string;
  driveFileId?: string;
  author?: string;
  language?: string;
  epistemologicalCategory?:
    | 'primary_scriptural_text'
    | 'traditional_interpretation'
    | 'historical_evidence'
    | 'scholarly_opinion'
    | 'modern_scientific_evidence';
  createdAt?: string;
}

export interface VedaPackSegment {
  index: number;
  originalBytes: number;
  compressedBytes: number;
  charCount: number;
  sha256: string;
  /** Compact self-verifying segment token (VFSEG2E.<b64url> or VFSEG2P.<b64url>) */
  token: string;
}

export interface VedaPackResult {
  /** Format version: 2 = Unlimited-Page Segmented Streaming Lossless Pack */
  version: 2;
  /** Compact manifest token or full token preview for small docs */
  token: string;
  /** Individual lossless segments for O(1) random access & low-RAM DB storage */
  segments: VedaPackSegment[];
  segmentCount: number;
  /** Merkle root over all segment SHA-256 hashes */
  merkleRoot: string;
  /** Encrypted secret-code mode enabled */
  encrypted: boolean;
  /** Original UTF-8 NFC byte size */
  originalBytes: number;
  /** Total compressed binary byte size across all segments */
  compressedBinaryBytes: number;
  /** Total compact token string byte size */
  tokenBytes: number;
  /** Exact character count across the entire book */
  charCount: number;
  /** Compression ratio saved on raw bytes (0..100%) */
  compressionSavingsPercent: number;
  /** SHA-256 of exact original full UTF-8 NFC text */
  sha256: string;
  /** Mathematically verified round-trip match (decoded === original) */
  roundTripVerified: boolean;
  metadata: VedaPackMetadata;
}

export interface VedaPackDecoded {
  text: string;
  metadata: VedaPackMetadata;
  sha256: string;
  merkleRoot: string;
  segmentCount: number;
  integrityVerified: boolean;
  encrypted: boolean;
}

const SEG_PREFIX_PLAIN = 'VFSEG2P.';
const SEG_PREFIX_ENC = 'VFSEG2E.';
const MANIFEST_PREFIX = 'VFPCK2M.';

/** Default segment size: 256 KB UTF-8 — handles 10 pages to 10,000+ pages without event-loop blocking */
const DEFAULT_SEGMENT_CHARS = 180_000;

function deriveAesKey(secretKey: string): Buffer {
  return crypto.createHash('sha256').update(secretKey, 'utf8').digest();
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function computeMerkleRoot(hashes: string[]): string {
  if (hashes.length === 0) return sha256Hex('');
  let level = [...hashes];
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left;
      next.push(sha256Hex(`${left}:${right}`));
    }
    level = next;
  }
  return level[0];
}

function splitIntoLosslessSegments(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const segments: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(cursor + maxChars, text.length);
    if (end < text.length) {
      // Prefer splitting cleanly on newline so no shloka/sentence is cut mid-line
      const nl = text.lastIndexOf('\n', end);
      if (nl > cursor + Math.floor(maxChars * 0.6)) {
        end = nl + 1; // keep exact newline with the preceding segment for 100% lossless join
      }
    }
    segments.push(text.slice(cursor, end));
    cursor = end;
  }
  return segments;
}

async function encodeSegment(
  segmentText: string,
  index: number,
  options: { encrypt: boolean; secretKey?: string; quality: number }
): Promise<VedaPackSegment> {
  const segBuf = Buffer.from(segmentText, 'utf8');
  const segSha = sha256Hex(segBuf);

  const compressed = await brotliCompressAsync(segBuf, {
    params: {
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      [zlib.constants.BROTLI_PARAM_QUALITY]: options.quality,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: segBuf.length,
    },
  });

  let token: string;
  let finalBinaryLen = compressed.length;

  if (options.encrypt) {
    if (!options.secretKey) {
      throw new Error('VEDAPACK_SECRET_KEY is required when encrypt=true');
    }
    const key = deriveAesKey(options.secretKey);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encryptedBuf = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const envelope = Buffer.concat([iv, authTag, encryptedBuf]);
    finalBinaryLen = envelope.length;
    token = `${SEG_PREFIX_ENC}${envelope.toString('base64url')}`;
  } else {
    token = `${SEG_PREFIX_PLAIN}${compressed.toString('base64url')}`;
  }

  return {
    index,
    originalBytes: segBuf.length,
    compressedBytes: finalBinaryLen,
    charCount: segmentText.length,
    sha256: segSha,
    token,
  };
}

export async function decodeSegment(
  segment: Pick<VedaPackSegment, 'token' | 'sha256'>,
  secretKey?: string
): Promise<string> {
  let compressed: Buffer;

  if (segment.token.startsWith(SEG_PREFIX_ENC)) {
    if (!secretKey) {
      throw new Error('Secret key is required to decode an encrypted VedaPack segment');
    }
    const raw = Buffer.from(segment.token.slice(SEG_PREFIX_ENC.length), 'base64url');
    if (raw.length < 28) {
      throw new Error('Corrupted VedaPack encrypted segment envelope');
    }
    const iv = raw.subarray(0, 12);
    const authTag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const key = deriveAesKey(secretKey);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } else if (segment.token.startsWith(SEG_PREFIX_PLAIN)) {
    compressed = Buffer.from(segment.token.slice(SEG_PREFIX_PLAIN.length), 'base64url');
  } else {
    throw new Error('Invalid VedaPack segment header');
  }

  const plainBuf = await brotliDecompressAsync(compressed);
  const recomputedSha = sha256Hex(plainBuf);
  if (recomputedSha !== segment.sha256) {
    throw new Error('VedaPack segment SHA-256 integrity mismatch — content was altered');
  }

  return plainBuf.toString('utf8');
}

/**
 * Unlimited-Page Lossless VedaPack v2 Engine:
 * Scales cleanly from 1 page to 10,000+ pages without blocking Node's event loop.
 * Splits text into lossless segments, compresses each with Brotli (Text Mode),
 * optionally encrypts with AES-256-GCM, computes a Merkle Root + full SHA-256,
 * and proves 100% character-for-character round-trip fidelity before returning.
 */
export async function compressToVedaPack(
  rawText: string,
  metadata: VedaPackMetadata,
  options?: { encrypt?: boolean; secretKey?: string; quality?: number; segmentChars?: number }
): Promise<VedaPackResult> {
  const text = rawText.normalize('NFC');
  const originalBuf = Buffer.from(text, 'utf8');
  const originalSha = sha256Hex(originalBuf);

  const encrypt = options?.encrypt ?? true;
  // Adaptive Brotli quality: 11 for <= 2 MB, 7 for massive 10,000+ page books (fast + high ratio)
  const quality = options?.quality ?? (originalBuf.length > 2 * 1024 * 1024 ? 7 : 10);
  const segChars = options?.segmentChars ?? DEFAULT_SEGMENT_CHARS;

  const fullMeta: VedaPackMetadata = {
    ...metadata,
    createdAt: metadata.createdAt ?? new Date().toISOString(),
  };

  const parts = splitIntoLosslessSegments(text, segChars);
  const segments: VedaPackSegment[] = [];

  for (let i = 0; i < parts.length; i++) {
    const seg = await encodeSegment(parts[i], i, {
      encrypt,
      secretKey: options?.secretKey,
      quality,
    });
    segments.push(seg);
  }

  const merkleRoot = computeMerkleRoot(segments.map((s) => s.sha256));
  const compressedBinaryBytes = segments.reduce((acc, s) => acc + s.compressedBytes, 0);

  const manifestObj = {
    v: 2,
    m: fullMeta,
    h: originalSha,
    mr: merkleRoot,
    enc: encrypt,
    segs: segments.map((s) => ({ i: s.index, h: s.sha256, t: s.token })),
  };
  const token = `${MANIFEST_PREFIX}${Buffer.from(JSON.stringify(manifestObj), 'utf8').toString('base64url')}`;

  // Mandatory automatic round-trip verification across all segments
  const verified = await decompressFromVedaPack(token, options?.secretKey);
  if (
    !verified.integrityVerified ||
    verified.sha256 !== originalSha ||
    verified.merkleRoot !== merkleRoot ||
    verified.text.length !== text.length
  ) {
    throw new Error('VedaPack v2 round-trip integrity check failed — refusing to emit unverified pack');
  }

  const savings =
    originalBuf.length > 0
      ? Number((((originalBuf.length - compressedBinaryBytes) / originalBuf.length) * 100).toFixed(2))
      : 0;

  return {
    version: 2,
    token,
    segments,
    segmentCount: segments.length,
    merkleRoot,
    encrypted: encrypt,
    originalBytes: originalBuf.length,
    compressedBinaryBytes,
    tokenBytes: Buffer.byteLength(token, 'utf8'),
    charCount: text.length,
    compressionSavingsPercent: savings,
    sha256: originalSha,
    roundTripVerified: true,
    metadata: fullMeta,
  };
}

/**
 * Decodes a VedaPack v2 manifest token across all segments, verifies every segment's
 * AES-256-GCM tag, per-segment SHA-256, Merkle Root, and full-document SHA-256.
 */
export async function decompressFromVedaPack(
  token: string,
  secretKey?: string
): Promise<VedaPackDecoded> {
  if (!token.startsWith(MANIFEST_PREFIX)) {
    throw new Error('Invalid VedaPack v2 manifest header');
  }

  const manifest = JSON.parse(
    Buffer.from(token.slice(MANIFEST_PREFIX.length), 'base64url').toString('utf8')
  ) as {
    v: number;
    m: VedaPackMetadata;
    h: string;
    mr: string;
    enc: boolean;
    segs: Array<{ i: number; h: string; t: string }>;
  };

  if (manifest.v !== 2 || !Array.isArray(manifest.segs)) {
    throw new Error('Invalid VedaPack v2 schema');
  }

  const recomputedRoot = computeMerkleRoot(manifest.segs.map((s) => s.h));
  if (recomputedRoot !== manifest.mr) {
    throw new Error('VedaPack Merkle Root mismatch — manifest tampered');
  }

  const decodedParts: string[] = [];
  for (const seg of manifest.segs) {
    decodedParts.push(await decodeSegment({ token: seg.t, sha256: seg.h }, secretKey));
  }

  const fullText = decodedParts.join('');
  const fullSha = sha256Hex(Buffer.from(fullText, 'utf8'));
  if (fullSha !== manifest.h) {
    throw new Error('VedaPack full-document SHA-256 mismatch');
  }

  return {
    text: fullText,
    metadata: manifest.m,
    sha256: fullSha,
    merkleRoot: recomputedRoot,
    segmentCount: manifest.segs.length,
    integrityVerified: true,
    encrypted: manifest.enc,
  };
}
