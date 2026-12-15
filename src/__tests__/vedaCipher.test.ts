import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createVedaChunks,
  decryptChunk,
  encryptChunk,
  makeBlindIndex,
  makeKvKey,
  parseHeader,
} from '../services/vedaCipher';

const KEY_K1 = crypto.randomBytes(32).toString('hex');
const KEY_K2 = crypto.randomBytes(32).toString('hex');
const INDEX_KEY = crypto.randomBytes(32).toString('hex');

describe('VedaCipher v1 (Lossless Compression + AES-256-GCM + Blind Index)', () => {
  it('round-trips Sanskrit, Hindi, Hinglish and regional scripts with 0.0 KB error', () => {
    const payload = {
      bookId: 'bhagavad-gita',
      shlokas: [
        {
          verse: '2.47',
          sanskrit: 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥',
          hindi: 'तुम्हारा अधिकार केवल कर्म करने में है, फल में कभी नहीं।',
          hinglish: 'karmanye vadhikaraste ma phaleshu kadachana',
        },
      ],
    };

    const packet = encryptChunk(payload, KEY_K1, 'k1');
    expect(parseHeader(packet)).toMatchObject({ version: 'v1', keyId: 'k1' });
    expect(decryptChunk(packet, { k1: KEY_K1 })).toEqual(payload);
  });

  it('supports key rotation (k1 + k2) and rejects tampered packets', () => {
    const oldPkt = encryptChunk({ v: 1 }, KEY_K1, 'k1');
    const newPkt = encryptChunk({ v: 2 }, KEY_K2, 'k2');
    const ring = { k1: KEY_K1, k2: KEY_K2 };

    expect(decryptChunk(oldPkt, ring)).toEqual({ v: 1 });
    expect(decryptChunk(newPkt, ring)).toEqual({ v: 2 });

    const tampered = Buffer.from(oldPkt);
    tampered[tampered.length - 1] ^= 0x01;
    expect(() => decryptChunk(tampered, ring)).toThrow(/authentication tag mismatch/i);
  });

  it('generates identical Blind Index across punctuation, danda and spacing variations', () => {
    const h1 = makeBlindIndex('कर्मण्येवाधिकारस्ते मा फलेषु कदाचन।', INDEX_KEY);
    const h2 = makeBlindIndex('  कर्मण्येवाधिकारस्ते   मा फलेषु कदाचन॥ 2.47 ', INDEX_KEY);
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
    expect(makeKvKey('Karmanye Vadhikaraste!', INDEX_KEY)).toBe(
      makeKvKey('  karmanye  vadhikaraste ', INDEX_KEY),
    );
  });

  it('chunks 700 verses into 28 compact encrypted VedaChunks', () => {
    const gita = Array.from({ length: 700 }, (_, i) => ({
      verse: `${i + 1}`,
      sanskrit: 'धर्मक्षेत्रे कुरुक्षेत्रे समवेता युयुत्सवः।',
    }));
    const chunks = createVedaChunks(gita, { bookId: 'bhagavad-gita', chunkSize: 25 });
    expect(chunks).toHaveLength(28);
    expect(chunks[0].r2Key).toBe('books/bhagavad-gita/chunk-0001.vc1');
    expect(chunks[27].r2Key).toBe('books/bhagavad-gita/chunk-0028.vc1');
  });
});
