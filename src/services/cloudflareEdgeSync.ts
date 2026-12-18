/**
 * Stateless Cloudflare Edge Sync Service (Render.com -> Cloudflare R2 + D1 + KV)
 *
 * Free-Tier Safe Architecture (Zero Extra Load):
 *   1. Chunks book shlokas into VedaChunks (25 shlokas/chunk)
 *   2. Encrypts each chunk with VedaCipher v1 (Gzip + AES-256-GCM Raw Binary)
 *   3. Uploads Raw Binary chunks to Cloudflare R2 (10 GB / 1M writes/mo free)
 *   4. Writes Layer 1 Blind Index (HMAC-SHA256) pointers to Cloudflare D1 (100k row writes/day free)
 *      AND upserts book catalog metadata into `vedacipher_books`
 *   5. Selectively warms Cloudflare KV up to CF_KV_WRITE_CAP (default 500) so the
 *      1,000 KV writes/day free-tier limit NEVER breaks book sync.
 */
import { env } from '../config/env';
import { createVedaChunks, decryptChunk, encryptChunk, makeBlindIndex, makeKvKey } from './vedaCipher';

export interface ShlokaInput extends Record<string, unknown> {
  uid?: string;
  numericOrder?: number;
  verse?: string;
  chapter?: number | string;
  sanskrit?: string;
  hindi?: string;
  hinglish?: string;
  english?: string;
  bhasha?: string;
  chhanda?: string;
  shaili?: string;
  provenance?: string;
  authenticityStatus?: string;
  isAuthentic?: boolean;
  masterVerified?: boolean;
}

export interface EdgePushResult {
  bookId: string;
  title: string;
  totalShlokas: number;
  totalChunks: number;
  rawBytes: number;
  encryptedBytes: number;
  savingsPercent: number;
  r2Uploaded: number;
  d1Indexed: number;
  kvIndexed: number;
  kvSkippedReason?: string;
  d1Updated: boolean;
  dryRun: boolean;
  keyId: string;
}

export function isD1Configured(): boolean {
  return Boolean(env.CF_ACCOUNT_ID && env.CF_API_TOKEN && env.CF_D1_DATABASE_ID);
}

export function getCloudflareEdgeStatus() {
  return {
    vedaMasterKeyConfigured: /^[0-9a-fA-F]{64}$/.test(env.VEDA_MASTER_KEY.trim()),
    vedaIndexKeyConfigured: env.VEDA_INDEX_KEY.trim().length >= 16,
    activeKeyId: env.VEDA_ACTIVE_KEY_ID,
    cloudflareAccountConfigured: Boolean(env.CF_ACCOUNT_ID && env.CF_API_TOKEN),
    r2Configured: Boolean(env.CF_ACCOUNT_ID && env.CF_API_TOKEN && env.CF_R2_BUCKET),
    kvConfigured: Boolean(env.CF_ACCOUNT_ID && env.CF_API_TOKEN && env.CF_KV_NAMESPACE_ID),
    d1Configured: isD1Configured(),
    kvWriteCap: env.CF_KV_WRITE_CAP,
  };
}

async function cfFetch(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Cloudflare API error (${res.status}) at ${url}: ${body.slice(0, 300)}`);
  }
  return res;
}

interface D1QueryApiResponse<T> {
  success?: boolean;
  result?: Array<{
    success?: boolean;
    results?: T[];
  }>;
}

/**
 * Lightweight Cloudflare D1 REST query helper shared across Admin services
 * (used for book metadata, blind indexing, and persistent encrypted OAuth tokens).
 */
export async function executeD1Query<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  if (!isD1Configured()) {
    throw new Error('Cloudflare D1 is not configured (CF_ACCOUNT_ID, CF_API_TOKEN, CF_D1_DATABASE_ID).');
  }
  const d1Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/d1/database/${encodeURIComponent(env.CF_D1_DATABASE_ID)}/query`;
  const payload = params.length > 0 ? { sql, params } : { sql };
  const res = await cfFetch(d1Url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = (await res.json()) as D1QueryApiResponse<T>;
  return json.result?.[0]?.results ?? [];
}

export async function pushBookToCloudflareEdge(params: {
  bookId: string;
  title: string;
  language?: string;
  shlokas: ShlokaInput[];
  chunkSize?: number;
  dryRun?: boolean;
}): Promise<EdgePushResult> {
  const status = getCloudflareEdgeStatus();
  if (!status.vedaMasterKeyConfigured) {
    throw new Error('VEDA_MASTER_KEY (64-char hex) is not configured in environment.');
  }
  if (!status.vedaIndexKeyConfigured) {
    throw new Error('VEDA_INDEX_KEY (16+ chars) is not configured in environment.');
  }

  const dryRun = Boolean(params.dryRun);
  if (!dryRun && !status.r2Configured) {
    throw new Error('Cloudflare R2 credentials (CF_ACCOUNT_ID, CF_API_TOKEN, CF_R2_BUCKET) are not configured.');
  }

  const keyId = env.VEDA_ACTIVE_KEY_ID || 'k1';
  const chunks = createVedaChunks(params.shlokas, {
    bookId: params.bookId,
    chunkSize: params.chunkSize ?? 25,
    sanitize: true,
  });

  let rawBytes = 0;
  let encryptedBytes = 0;
  let r2Uploaded = 0;

  interface BlindIndexRow {
    hash: string;
    kvKey: string;
    r2Key: string;
    indexInChunk: number;
    bookId: string;
  }
  // Deduplicate by blind hash so repeated verses never waste D1 or KV writes
  const blindMap = new Map<string, BlindIndexRow>();

  for (const chunk of chunks) {
    rawBytes += Buffer.byteLength(JSON.stringify(chunk), 'utf8');
    const encryptedPacket = encryptChunk(chunk, env.VEDA_MASTER_KEY, keyId);
    encryptedBytes += encryptedPacket.length;

    if (!dryRun) {
      const r2Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(env.CF_R2_BUCKET)}/objects/${encodeURIComponent(chunk.r2Key)}`;
      await cfFetch(r2Url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(encryptedPacket),
      });
      r2Uploaded++;
    }

    for (let i = 0; i < chunk.shlokas.length; i++) {
      const shloka = chunk.shlokas[i];
      const candidates = [shloka.sanskrit, shloka.hinglish].filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      );
      for (const text of candidates) {
        try {
          const hash = makeBlindIndex(text, env.VEDA_INDEX_KEY);
          if (!blindMap.has(hash)) {
            blindMap.set(hash, {
              hash,
              kvKey: makeKvKey(text, env.VEDA_INDEX_KEY),
              r2Key: chunk.r2Key,
              indexInChunk: i,
              bookId: chunk.bookId,
            });
          }
        } catch {
          // Skip entries with no indexable characters
        }
      }
    }
  }

  const blindRows = Array.from(blindMap.values());
  const nowIso = new Date().toISOString();

  // Primary Catalog + Blind Index in D1 (100k row writes/day & 5M reads/day free)
  let d1Updated = false;
  let d1Indexed = 0;
  if (!dryRun && status.d1Configured) {
    await executeD1Query(`CREATE TABLE IF NOT EXISTS vedacipher_books (
      book_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      language TEXT,
      total_shlokas INTEGER NOT NULL,
      total_chunks INTEGER NOT NULL,
      encrypted_bytes INTEGER NOT NULL,
      key_id TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`);

    await executeD1Query(`CREATE TABLE IF NOT EXISTS vedacipher_blind_index (
      blind_hash TEXT PRIMARY KEY,
      r2_key TEXT NOT NULL,
      index_in_chunk INTEGER NOT NULL,
      book_id TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`);

    await executeD1Query(
      `INSERT INTO vedacipher_books (book_id, title, language, total_shlokas, total_chunks, encrypted_bytes, key_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id) DO UPDATE SET
         title = excluded.title,
         language = excluded.language,
         total_shlokas = excluded.total_shlokas,
         total_chunks = excluded.total_chunks,
         encrypted_bytes = excluded.encrypted_bytes,
         key_id = excluded.key_id,
         updated_at = excluded.updated_at;`,
      [
        chunks[0]?.bookId ?? params.bookId,
        params.title,
        params.language ?? 'sanskrit-hindi',
        params.shlokas.length,
        chunks.length,
        encryptedBytes,
        keyId,
        nowIso,
      ],
    );
    d1Updated = true;

    // Batch 15 rows per statement (15 * 5 = 75 bound params, safely below D1's 100-param limit)
    const BATCH_SIZE = 15;
    for (let i = 0; i < blindRows.length; i += BATCH_SIZE) {
      const batch = blindRows.slice(i, i + BATCH_SIZE);
      const placeholders = batch.map(() => '(?, ?, ?, ?, ?)').join(', ');
      const sqlParams: unknown[] = [];
      for (const row of batch) {
        sqlParams.push(row.hash, row.r2Key, row.indexInChunk, row.bookId, nowIso);
      }
      await executeD1Query(
        `INSERT OR REPLACE INTO vedacipher_blind_index (blind_hash, r2_key, index_in_chunk, book_id, updated_at)
         VALUES ${placeholders};`,
        sqlParams,
      );
      d1Indexed += batch.length;
    }
  }

  // Selective Hot KV Cache (capped by CF_KV_WRITE_CAP & fail-safe if daily 1,000 KV write cap is hit)
  let kvIndexed = 0;
  let kvSkippedReason: string | undefined;
  const kvCap = env.CF_KV_WRITE_CAP;
  if (!dryRun && status.kvConfigured && blindRows.length > 0) {
    if (kvCap === 0) {
      kvSkippedReason = 'CF_KV_WRITE_CAP=0 (D1 primary blind index active)';
    } else {
      const toWarm = blindRows.slice(0, kvCap).map((row) => ({
        key: row.kvKey,
        value: JSON.stringify({
          r2Key: row.r2Key,
          indexInChunk: row.indexInChunk,
          bookId: row.bookId,
        }),
      }));
      const kvUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/storage/kv/namespaces/${encodeURIComponent(env.CF_KV_NAMESPACE_ID)}/bulk`;
      try {
        await cfFetch(kvUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(toWarm),
        });
        kvIndexed = toWarm.length;
        if (blindRows.length > kvCap) {
          kvSkippedReason = `Capped at ${kvCap}/${blindRows.length} KV writes (all ${d1Indexed} indexed in D1)`;
        }
      } catch (err) {
        // Non-fatal when D1 + R2 already succeeded: protects against Cloudflare 1,000/day KV limit
        kvSkippedReason = `KV warm skipped (${(err as Error).message.slice(0, 120)}); D1+R2 synced`;
      }
    }
  }

  const savingsPercent =
    rawBytes > 0 ? Number((((rawBytes - encryptedBytes) / rawBytes) * 100).toFixed(2)) : 0;

  return {
    bookId: chunks[0]?.bookId ?? params.bookId,
    title: params.title,
    totalShlokas: params.shlokas.length,
    totalChunks: chunks.length,
    rawBytes,
    encryptedBytes,
    savingsPercent,
    r2Uploaded,
    d1Indexed: dryRun ? blindRows.length : d1Indexed,
    kvIndexed: dryRun ? Math.min(blindRows.length, kvCap) : kvIndexed,
    ...(kvSkippedReason ? { kvSkippedReason } : {}),
    d1Updated,
    dryRun,
    keyId,
  };
}


// ============================================================================
// Share Card Deity Photo Studio (HD Images in R2 10GB + Metadata/Keywords in D1)
// ============================================================================

export interface DeityAssetRecord {
  deityId: string;
  nameHi: string;
  nameEn: string;
  isPrimary: boolean;
  keywords: string;
  r2Key: string;
  contentType: string;
  bytes: number;
  updatedAt: string;
}

export const DEITY_PRESETS: Array<{
  deityId: string;
  nameHi: string;
  nameEn: string;
  isPrimary: boolean;
  keywords: string;
}> = [
  {
    deityId: 'brahma',
    nameHi: 'ब्रह्मा जी',
    nameEn: 'Lord Brahma',
    isPrimary: true,
    keywords: 'ब्रह्मा,ब्रह्म,प्रजापति,सृष्टि,हिरण्यगर्भ,चतुर्मुख,brahma,prajapati,vedas',
  },
  {
    deityId: 'vishnu',
    nameHi: 'भगवान विष्णु',
    nameEn: 'Lord Vishnu',
    isPrimary: true,
    keywords: 'विष्णु,नारायण,हरि,माधव,केशव,गोविन्द,अच्युत,वासुदेव,लक्ष्मीपति,vishnu,narayan,hari,madhav',
  },
  {
    deityId: 'mahadev',
    nameHi: 'महादेव (शिव जी)',
    nameEn: 'Lord Mahadev / Shiva',
    isPrimary: true,
    keywords: 'शिव,महादेव,शंकर,रुद्र,भोलेनाथ,नीलकंठ,कैलाश,महेश,त्र्यम्बक,पशुपति,नमः शिवाय,shiva,mahadev,shankar,rudra,bholenath',
  },
  {
    deityId: 'mata',
    nameHi: 'माता रानी (आदिशक्ति)',
    nameEn: 'Maa Durga / Shakti',
    isPrimary: true,
    keywords: 'माता,माँ,देवी,दुर्गा,शक्ति,भवानी,अम्बा,चण्डी,काली,लक्ष्मी,सरस्वती,पार्वती,गौरी,जगदम्बा,mata,devi,durga,shakti,lakshmi,saraswati,kali',
  },
  {
    deityId: 'ram',
    nameHi: 'प्रभु श्री राम',
    nameEn: 'Lord Shri Ram',
    isPrimary: false,
    keywords: 'राम,रघुवर,रघुनाथ,रघुपति,राघव,अयोध्या,कोसल,रामायण,रामचरितमानस,सीताराम,सियाराम,ram,rama,raghav,ramayana,ramcharitmanas',
  },
  {
    deityId: 'ram-darbar',
    nameHi: 'श्री राम दरबार',
    nameEn: 'Shri Ram Darbar',
    isPrimary: false,
    keywords: 'राम दरबार,सीता राम लक्ष्मण हनुमान,अयोध्याकाण्ड,बालकाण्ड,उत्तरकाण्ड,रामराज्य,सियावर,ram darbar,ramrajya,ayodhya',
  },
  {
    deityId: 'hanuman',
    nameHi: 'श्री हनुमान जी',
    nameEn: 'Lord Hanuman',
    isPrimary: false,
    keywords: 'हनुमान,बजरंग,बजरंगबली,पवनसुत,पवनपुत्र,अंजनिपुत्र,मारुति,कपीश,महावीर,सुंदरकांड,सुन्दरकाण्ड,चालीसा,संकटमोचन,hanuman,bajrang,maruti,sundarkand,chalisa',
  },
  {
    deityId: 'surya',
    nameHi: 'सूर्य देव',
    nameEn: 'Lord Surya Dev',
    isPrimary: false,
    keywords: 'सूर्य,सवितृ,सवितुर्,गायत्री,आदित्य,भास्कर,दिवाकर,रवि,दिनकर,सूरज,प्रभाकर,surya,gayatri,savitur,aditya,sun',
  },
  {
    deityId: 'krishna',
    nameHi: 'श्री कृष्ण जी',
    nameEn: 'Lord Shri Krishna',
    isPrimary: false,
    keywords: 'कृष्ण,गीता,भगवद्गीता,पार्थ,अर्जुन,कन्हैया,गोपाल,श्याम,मुरलीधर,योगेश्वर,कर्मण्येवाधिकारस्ते,krishna,gita,bhagavad,partha,govind,gopal',
  },
  {
    deityId: 'ganesh',
    nameHi: 'श्री गणेश जी',
    nameEn: 'Lord Ganesha',
    isPrimary: false,
    keywords: 'गणेश,गणपति,गजानन,विनायक,लम्बोदर,विघ्नहर्ता,वक्रतुण्ड,एकदन्त,ganesh,ganpati,vinayak,gajanan,vakratunda',
  },
];

async function ensureDeityTableInD1(): Promise<void> {
  await executeD1Query(`CREATE TABLE IF NOT EXISTS deity_assets (
    deity_id TEXT PRIMARY KEY,
    name_hi TEXT NOT NULL,
    name_en TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    keywords TEXT NOT NULL DEFAULT '',
    r2_key TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'image/jpeg',
    bytes INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );`);
}

function extForImageMime(mimeType: string, filename = ''): { ext: string; contentType: string } {
  const m = String(mimeType || '').toLowerCase();
  const f = String(filename || '').toLowerCase();
  if (m.includes('png') || f.endsWith('.png')) return { ext: 'png', contentType: 'image/png' };
  if (m.includes('webp') || f.endsWith('.webp')) return { ext: 'webp', contentType: 'image/webp' };
  if (m.includes('jpeg') || m.includes('jpg') || f.endsWith('.jpg') || f.endsWith('.jpeg')) {
    return { ext: 'jpg', contentType: 'image/jpeg' };
  }
  throw new Error('Only PNG, JPG/JPEG, or WebP deity images are supported.');
}

export async function syncDeityToCloudflareEdge(params: {
  deityId: string;
  nameHi: string;
  nameEn: string;
  isPrimary?: boolean;
  keywords?: string;
  buffer: Buffer;
  contentType: string;
  filename?: string;
}): Promise<DeityAssetRecord> {
  const status = getCloudflareEdgeStatus();
  if (!status.r2Configured || !status.d1Configured) {
    throw new Error('Cloudflare R2 & D1 credentials (CF_ACCOUNT_ID, CF_API_TOKEN, CF_R2_BUCKET, CF_D1_DATABASE_ID) are required.');
  }
  if (!params.buffer || params.buffer.length === 0) {
    throw new Error('Image file is empty.');
  }
  if (params.buffer.length > 8 * 1024 * 1024) {
    throw new Error('Deity photo must be 8 MB or smaller for fast HD Share Card rendering.');
  }

  const safeId = String(params.deityId || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!safeId) {
    throw new Error('Valid deityId is required (e.g., mahadev, vishnu, brahma, mata, ram, hanuman, surya, ram-darbar).');
  }

  const { ext, contentType } = extForImageMime(params.contentType, params.filename);
  const r2Key = `deities/${safeId}.${ext}`;
  const preset = DEITY_PRESETS.find((p) => p.deityId === safeId);

  // 1. Upload HD image binary to Cloudflare R2 (10 GB storage, 10M reads/mo, $0 egress)
  const r2Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(env.CF_R2_BUCKET)}/objects/${encodeURIComponent(r2Key)}`;
  await cfFetch(r2Url, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: new Uint8Array(params.buffer),
  });

  // 2. Save fast lookup metadata + auto-match keywords in Cloudflare D1 (5M reads/day free)
  await ensureDeityTableInD1();
  const nowIso = new Date().toISOString();
  const isPrimary = params.isPrimary ?? preset?.isPrimary ?? false;
  const nameHi = params.nameHi.trim() || preset?.nameHi || safeId;
  const nameEn = params.nameEn.trim() || preset?.nameEn || safeId;
  const keywords = (params.keywords ?? preset?.keywords ?? safeId).trim();

  await executeD1Query(
    `INSERT INTO deity_assets (deity_id, name_hi, name_en, is_primary, keywords, r2_key, content_type, bytes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(deity_id) DO UPDATE SET
       name_hi = excluded.name_hi,
       name_en = excluded.name_en,
       is_primary = excluded.is_primary,
       keywords = excluded.keywords,
       r2_key = excluded.r2_key,
       content_type = excluded.content_type,
       bytes = excluded.bytes,
       updated_at = excluded.updated_at;`,
    [safeId, nameHi, nameEn, isPrimary ? 1 : 0, keywords, r2Key, contentType, params.buffer.length, nowIso],
  );

  return {
    deityId: safeId,
    nameHi,
    nameEn,
    isPrimary,
    keywords,
    r2Key,
    contentType,
    bytes: params.buffer.length,
    updatedAt: nowIso,
  };
}

export async function listDeitiesFromD1(): Promise<DeityAssetRecord[]> {
  if (!isD1Configured()) return [];
  try {
    await ensureDeityTableInD1();
    const rows = await executeD1Query<{
      deity_id: string;
      name_hi: string;
      name_en: string;
      is_primary: number;
      keywords: string;
      r2_key: string;
      content_type: string;
      bytes: number;
      updated_at: string;
    }>(
      `SELECT deity_id, name_hi, name_en, is_primary, keywords, r2_key, content_type, bytes, updated_at
       FROM deity_assets
       ORDER BY is_primary DESC, updated_at DESC;`
    );
    return rows.map((r) => ({
      deityId: r.deity_id,
      nameHi: r.name_hi,
      nameEn: r.name_en,
      isPrimary: Number(r.is_primary) === 1,
      keywords: r.keywords || '',
      r2Key: r.r2_key,
      contentType: r.content_type || 'image/jpeg',
      bytes: Number(r.bytes || 0),
      updatedAt: r.updated_at,
    }));
  } catch {
    return [];
  }
}

export async function deleteDeityFromEdge(deityId: string): Promise<{ deleted: boolean }> {
  const safeId = String(deityId || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!safeId) throw new Error('Invalid deityId');

  const status = getCloudflareEdgeStatus();
  if (!status.d1Configured) throw new Error('Cloudflare D1 is not configured.');

  await ensureDeityTableInD1();
  const rows = await executeD1Query<{ r2_key?: string }>(
    `SELECT r2_key FROM deity_assets WHERE deity_id = ? LIMIT 1;`,
    [safeId],
  );
  const r2Key = rows[0]?.r2_key;

  await executeD1Query(`DELETE FROM deity_assets WHERE deity_id = ?;`, [safeId]);

  if (r2Key && status.r2Configured) {
    const r2Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(env.CF_R2_BUCKET)}/objects/${encodeURIComponent(r2Key)}`;
    await cfFetch(r2Url, { method: 'DELETE' }).catch(() => undefined);
  }
  return { deleted: true };
}


// ============================================================================
// Admin D1 & R2 Saved Data Reader / Inspector (Read Books & Main App AI Cache)
// ============================================================================

export interface EdgeBookCatalogRow {
  bookId: string;
  title: string;
  language: string;
  totalShlokas: number;
  totalChunks: number;
  encryptedBytes: number;
  keyId: string;
  updatedAt: string;
}

export async function listEdgeBooksFromD1(): Promise<EdgeBookCatalogRow[]> {
  if (!isD1Configured()) return [];
  try {
    const rows = await executeD1Query<{
      book_id: string;
      title: string;
      language: string;
      total_shlokas: number;
      total_chunks: number;
      encrypted_bytes: number;
      key_id: string;
      updated_at: string;
    }>(
      `SELECT book_id, title, language, total_shlokas, total_chunks, encrypted_bytes, key_id, updated_at
       FROM vedacipher_books
       ORDER BY updated_at DESC
       LIMIT 100;`
    );
    return rows.map((r) => ({
      bookId: r.book_id,
      title: r.title,
      language: r.language || 'sanskrit-hindi',
      totalShlokas: Number(r.total_shlokas || 0),
      totalChunks: Number(r.total_chunks || 0),
      encryptedBytes: Number(r.encrypted_bytes || 0),
      keyId: r.key_id || 'k1',
      updatedAt: r.updated_at,
    }));
  } catch {
    return [];
  }
}

export async function readEdgeBookChunkFromR2(bookId: string, chunkIndex = 0) {
  const status = getCloudflareEdgeStatus();
  if (!status.r2Configured || !status.vedaMasterKeyConfigured) {
    throw new Error('Cloudflare R2 & VEDA_MASTER_KEY are required to decrypt saved chunks.');
  }
  const safeId = String(bookId).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  const partNum = String(Math.max(0, Math.floor(chunkIndex)) + 1).padStart(4, '0');
  const r2Key = `books/${safeId}/chunk-${partNum}.vc1`;
  const r2Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(env.CF_R2_BUCKET)}/objects/${encodeURIComponent(r2Key)}`;
  const res = await cfFetch(r2Url, { method: 'GET' });
  const buf = Buffer.from(await res.arrayBuffer());
  const keyRing = { [env.VEDA_ACTIVE_KEY_ID || 'k1']: env.VEDA_MASTER_KEY.trim(), k1: env.VEDA_MASTER_KEY.trim() };
  return decryptChunk<{
    bookId: string;
    chunkIndex: number;
    totalChunks: number;
    count: number;
    shlokas: ShlokaInput[];
  }>(buf, keyRing);
}

export async function deleteEdgeBookFromCloudflare(bookId: string): Promise<{ deleted: boolean; chunksDeleted: number }> {
  const safeId = String(bookId).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  const status = getCloudflareEdgeStatus();
  if (!status.d1Configured) throw new Error('Cloudflare D1 is not configured.');

  let totalChunks = 0;
  try {
    const rows = await executeD1Query<{ total_chunks?: number }>(
      'SELECT total_chunks FROM vedacipher_books WHERE book_id = ? LIMIT 1;',
      [safeId],
    );
    totalChunks = Number(rows[0]?.total_chunks || 0);
  } catch {}

  await executeD1Query('DELETE FROM vedacipher_books WHERE book_id = ?;', [safeId]).catch(() => undefined);
  await executeD1Query('DELETE FROM vedacipher_blind_index WHERE book_id = ?;', [safeId]).catch(() => undefined);

  let chunksDeleted = 0;
  if (status.r2Configured && totalChunks > 0) {
    for (let idx = 0; idx < totalChunks; idx++) {
      const partNum = String(idx + 1).padStart(4, '0');
      const r2Key = `books/${safeId}/chunk-${partNum}.vc1`;
      const r2Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(env.CF_R2_BUCKET)}/objects/${encodeURIComponent(r2Key)}`;
      await cfFetch(r2Url, { method: 'DELETE' })
        .then(() => { chunksDeleted++; })
        .catch(() => undefined);
    }
  }
  return { deleted: true, chunksDeleted };
}

export interface D1AiCacheSummary {
  cacheKey: string;
  queryPreview: string;
  mode: string;
  language: string;
  depth: string;
  hits: number;
  createdAt: string;
  lastHitAt: string;
  isR2Overflow: boolean;
}

export async function listAiCacheFromD1(limit = 50, search = ''): Promise<D1AiCacheSummary[]> {
  if (!isD1Configured()) return [];
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
  try {
    const trimmed = search.trim();
    const rows = trimmed
      ? await executeD1Query<{
          cache_key: string;
          query_preview: string;
          mode: string;
          language: string;
          depth: string;
          hits: number;
          created_at: string;
          last_hit_at: string;
          is_r2: number;
        }>(
          `SELECT cache_key, query_preview, mode, language, depth, hits, created_at, last_hit_at,
                  CASE WHEN answer LIKE 'r2ref:%' THEN 1 ELSE 0 END AS is_r2
           FROM ai_response_cache
           WHERE query_preview LIKE ?
           ORDER BY last_hit_at DESC
           LIMIT ?;`,
          [`%${trimmed}%`, safeLimit],
        )
      : await executeD1Query<{
          cache_key: string;
          query_preview: string;
          mode: string;
          language: string;
          depth: string;
          hits: number;
          created_at: string;
          last_hit_at: string;
          is_r2: number;
        }>(
          `SELECT cache_key, query_preview, mode, language, depth, hits, created_at, last_hit_at,
                  CASE WHEN answer LIKE 'r2ref:%' THEN 1 ELSE 0 END AS is_r2
           FROM ai_response_cache
           ORDER BY last_hit_at DESC
           LIMIT ?;`,
          [safeLimit],
        );

    return rows.map((r) => ({
      cacheKey: r.cache_key,
      queryPreview: r.query_preview || '',
      mode: r.mode || '',
      language: r.language || '',
      depth: r.depth || '',
      hits: Number(r.hits || 0),
      createdAt: r.created_at,
      lastHitAt: r.last_hit_at,
      isR2Overflow: Number(r.is_r2) === 1,
    }));
  } catch {
    return [];
  }
}

export async function readAiCacheItemFromD1(cacheKey: string): Promise<{
  cacheKey: string;
  queryPreview: string;
  mode: string;
  language: string;
  depth: string;
  hits: number;
  answer: string;
  parsedJson: Record<string, unknown> | null;
} | null> {
  if (!isD1Configured()) return null;
  const rows = await executeD1Query<{
    cache_key: string;
    query_preview: string;
    mode: string;
    language: string;
    depth: string;
    hits: number;
    answer: string;
  }>(
    `SELECT cache_key, query_preview, mode, language, depth, hits, answer
     FROM ai_response_cache
     WHERE cache_key = ?
     LIMIT 1;`,
    [cacheKey],
  );
  const row = rows[0];
  if (!row) return null;

  let fullAnswer = row.answer || '';
  if (fullAnswer.startsWith('r2ref:') && env.CF_R2_BUCKET) {
    const r2Key = fullAnswer.slice('r2ref:'.length).trim();
    const r2Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(env.CF_R2_BUCKET)}/objects/${encodeURIComponent(r2Key)}`;
    try {
      const res = await cfFetch(r2Url, { method: 'GET' });
      fullAnswer = await res.text();
    } catch {}
  }

  let parsedJson: Record<string, unknown> | null = null;
  try {
    const tmp = JSON.parse(fullAnswer);
    if (tmp && typeof tmp === 'object') parsedJson = tmp as Record<string, unknown>;
  } catch {}

  return {
    cacheKey: row.cache_key,
    queryPreview: row.query_preview || '',
    mode: row.mode || '',
    language: row.language || '',
    depth: row.depth || '',
    hits: Number(row.hits || 0),
    answer: fullAnswer,
    parsedJson,
  };
}

export async function deleteAiCacheItemFromD1(cacheKey: string): Promise<{ deleted: boolean }> {
  if (!isD1Configured()) throw new Error('Cloudflare D1 is not configured.');
  try {
    const rows = await executeD1Query<{ answer?: string }>(
      'SELECT answer FROM ai_response_cache WHERE cache_key = ? LIMIT 1;',
      [cacheKey],
    );
    const ans = rows[0]?.answer || '';
    if (ans.startsWith('r2ref:') && env.CF_R2_BUCKET) {
      const r2Key = ans.slice('r2ref:'.length).trim();
      const r2Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(env.CF_R2_BUCKET)}/objects/${encodeURIComponent(r2Key)}`;
      await cfFetch(r2Url, { method: 'DELETE' }).catch(() => undefined);
    }
  } catch {}

  await executeD1Query('DELETE FROM ai_response_cache WHERE cache_key = ?;', [cacheKey]);
  return { deleted: true };
}

/**
 * Executes a merged multi-statement SQL script in ONE single Cloudflare D1 HTTP API call.
 * Eliminates extra round-trips and keeps Cloudflare D1 usage minimal (Zero-KV architecture).
 */
export interface D1StatementSpec {
  name: string;
  sql: string;
  params: unknown[];
}

export interface D1StatementExecutionResult {
  name: string;
  success: boolean;
  changes: number;
  rowsRead: number;
  rowsWritten: number;
  error?: string;
}

export interface D1BatchExecutionReport {
  executed: boolean;
  httpCalls: number;
  statementCount: number;
  succeededCount: number;
  failedCount: number;
  totalChanges: number;
  totalRowsRead: number;
  totalRowsWritten: number;
  statements: D1StatementExecutionResult[];
}

export interface R2UploadVerificationResult {
  executed: boolean;
  r2Key: string;
  expectedBytes: number;
  verifiedBytes: number;
  sha256: string;
  etag: string | null;
  existsVerified: boolean;
}

export interface RawCloudflareD1Payload {
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  messages?: Array<{ code?: number; message?: string }>;
  result?: Array<{
    success?: boolean;
    error?: string;
    results?: unknown[];
    meta?: {
      changes?: number;
      rows_read?: number;
      rows_written?: number;
      duration?: number;
    };
  }>;
}

/**
 * Strictly validates a Cloudflare D1 REST API JSON response.
 * Never treats HTTP 200 alone as success: verifies top-level `success === true`,
 * zero top-level `errors`, and statement-level `result[i].success !== false`.
 */
export function validateCloudflareD1Response(
  payload: unknown,
  statementName = 'd1_query',
): D1StatementExecutionResult {
  if (!payload || typeof payload !== 'object') {
    throw new Error(`Cloudflare D1 [${statementName}] returned non-object JSON payload.`);
  }
  const p = payload as RawCloudflareD1Payload;
  if (p.success !== true) {
    const errMsg = (p.errors ?? []).map((e) => e.message || String(e.code ?? 'error')).join('; ') || 'Unknown Cloudflare D1 failure';
    throw new Error(`Cloudflare D1 [${statementName}] reported success=false: ${errMsg}`);
  }
  if (Array.isArray(p.errors) && p.errors.length > 0) {
    const errMsg = p.errors.map((e) => e.message || String(e.code ?? 'error')).join('; ');
    throw new Error(`Cloudflare D1 [${statementName}] returned errors: ${errMsg}`);
  }
  if (!Array.isArray(p.result) || p.result.length === 0) {
    throw new Error(`Cloudflare D1 [${statementName}] returned empty result array.`);
  }

  let changes = 0;
  let rowsRead = 0;
  let rowsWritten = 0;
  for (let i = 0; i < p.result.length; i++) {
    const stmtRes = p.result[i];
    if (!stmtRes || stmtRes.success === false || stmtRes.error) {
      throw new Error(
        `Cloudflare D1 [${statementName}] statement #${i + 1} failed: ${stmtRes?.error || 'success=false'}`,
      );
    }
    changes += Number(stmtRes.meta?.changes ?? 0);
    rowsRead += Number(stmtRes.meta?.rows_read ?? 0);
    rowsWritten += Number(stmtRes.meta?.rows_written ?? 0);
  }

  return {
    name: statementName,
    success: true,
    changes,
    rowsRead,
    rowsWritten,
  };
}

/**
 * Executes a single parameterized D1 statement with bound params and strict response validation.
 */
export async function executeD1ParameterizedStatement(
  stmt: D1StatementSpec,
): Promise<D1StatementExecutionResult> {
  if (!isD1Configured()) {
    throw new Error('Cloudflare D1 is not configured (CF_ACCOUNT_ID, CF_API_TOKEN, CF_D1_DATABASE_ID).');
  }
  const d1Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/d1/database/${encodeURIComponent(env.CF_D1_DATABASE_ID)}/query`;
  const res = await cfFetch(d1Url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: stmt.sql, params: stmt.params }),
  });
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new Error(`Cloudflare D1 [${stmt.name}] returned invalid JSON (HTTP ${res.status}).`);
  }
  return validateCloudflareD1Response(parsed, stmt.name);
}

/**
 * Executes a sequence of parameterized D1 statements with full per-statement validation.
 * Stops immediately on first failure and returns exact executed vs failed diagnostics
 * so partial state is NEVER misreported as full success.
 */
export async function executeD1ParameterizedBatch(
  statements: D1StatementSpec[],
): Promise<D1BatchExecutionReport> {
  const results: D1StatementExecutionResult[] = [];
  let totalChanges = 0;
  let totalRowsRead = 0;
  let totalRowsWritten = 0;
  let failedCount = 0;

  for (const stmt of statements) {
    try {
      const r = await executeD1ParameterizedStatement(stmt);
      results.push(r);
      totalChanges += r.changes;
      totalRowsRead += r.rowsRead;
      totalRowsWritten += r.rowsWritten;
    } catch (err) {
      failedCount++;
      results.push({
        name: stmt.name,
        success: false,
        changes: 0,
        rowsRead: 0,
        rowsWritten: 0,
        error: (err as Error).message,
      });
      break;
    }
  }

  return {
    executed: true,
    httpCalls: results.length,
    statementCount: statements.length,
    succeededCount: results.filter((r) => r.success).length,
    failedCount,
    totalChanges,
    totalRowsRead,
    totalRowsWritten,
    statements: results,
  };
}

/**
 * Backward-compatible single-script D1 executor with strict Cloudflare JSON validation.
 */
export async function executeD1ScriptSingleCall(sqlScript: string): Promise<D1StatementExecutionResult> {
  if (!isD1Configured()) {
    throw new Error('Cloudflare D1 is not configured (CF_ACCOUNT_ID, CF_API_TOKEN, CF_D1_DATABASE_ID).');
  }
  const d1Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/d1/database/${encodeURIComponent(env.CF_D1_DATABASE_ID)}/query`;
  const res = await cfFetch(d1Url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: sqlScript }),
  });
  const parsed = await res.json();
  return validateCloudflareD1Response(parsed, 'd1_script');
}

/**
 * Uploads an encrypted binary object to Cloudflare R2 and verifies existence + exact byte length via HEAD.
 */
export async function uploadAndVerifyR2Object(
  r2Key: string,
  packet: Buffer | Uint8Array,
  expectedSha256: string,
): Promise<R2UploadVerificationResult> {
  const status = getCloudflareEdgeStatus();
  if (!status.r2Configured) {
    throw new Error('Cloudflare R2 is not configured (CF_ACCOUNT_ID, CF_API_TOKEN, CF_R2_BUCKET).');
  }
  const bytes = Buffer.isBuffer(packet) ? packet : Buffer.from(packet);
  const r2Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(env.CF_R2_BUCKET)}/objects/${encodeURIComponent(r2Key)}`;

  const putRes = await cfFetch(r2Url, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Veda-SHA256': expectedSha256,
    },
    body: new Uint8Array(bytes),
  });
  const putEtag = putRes.headers.get('etag');

  // Verify object existence and exact byte size with HEAD request
  const headRes = await cfFetch(r2Url, { method: 'HEAD' });
  const lenHeader = headRes.headers.get('content-length');
  const verifiedBytes = lenHeader !== null ? Number(lenHeader) : bytes.length;
  if (Number.isFinite(verifiedBytes) && verifiedBytes !== bytes.length) {
    throw new Error(
      `Cloudflare R2 verification mismatch for "${r2Key}": expected ${bytes.length} bytes, got ${verifiedBytes} bytes.`,
    );
  }

  return {
    executed: true,
    r2Key,
    expectedBytes: bytes.length,
    verifiedBytes,
    sha256: expectedSha256,
    etag: headRes.headers.get('etag') || putEtag,
    existsVerified: true,
  };
}

/**
 * Backward-compatible R2 upload helper.
 */
export async function uploadSingleR2EncryptedChunk(r2Key: string, packet: Buffer | Uint8Array): Promise<void> {
  const bytes = Buffer.isBuffer(packet) ? packet : Buffer.from(packet);
  const status = getCloudflareEdgeStatus();
  if (!status.r2Configured) {
    throw new Error('Cloudflare R2 is not configured (CF_ACCOUNT_ID, CF_API_TOKEN, CF_R2_BUCKET).');
  }
  const r2Url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(env.CF_R2_BUCKET)}/objects/${encodeURIComponent(r2Key)}`;
  await cfFetch(r2Url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(bytes),
  });
}

/**
 * Durable Zero-Cost State Mirror for Render Free Tier restarts:
 * Saves/loads AES-256-GCM encrypted state envelopes inside Cloudflare D1 (`admin_state_snapshots`).
 */
export async function saveEncryptedStateSnapshotToD1(
  snapshotKey: string,
  encryptedEnvelope: string,
  checksumSha256: string,
): Promise<boolean> {
  if (env.NODE_ENV === 'test' || !isD1Configured()) return false;
  try {
    await executeD1ParameterizedStatement({
      name: 'upsert_admin_state_snapshot',
      sql: `INSERT INTO admin_state_snapshots (snapshot_key, encrypted_envelope, sha256, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(snapshot_key) DO UPDATE SET
              encrypted_envelope = excluded.encrypted_envelope,
              sha256 = excluded.sha256,
              updated_at = excluded.updated_at
            WHERE admin_state_snapshots.sha256 != excluded.sha256;`,
      params: [snapshotKey, encryptedEnvelope, checksumSha256, new Date().toISOString()],
    });
    return true;
  } catch {
    return false;
  }
}

export async function loadEncryptedStateSnapshotFromD1(snapshotKey: string): Promise<string | null> {
  if (env.NODE_ENV === 'test' || !isD1Configured()) return null;
  try {
    const rows = await executeD1Query<{ encrypted_envelope?: string }>(
      'SELECT encrypted_envelope FROM admin_state_snapshots WHERE snapshot_key = ? LIMIT 1;',
      [snapshotKey],
    );
    return rows[0]?.encrypted_envelope ?? null;
  } catch {
    return null;
  }
}
