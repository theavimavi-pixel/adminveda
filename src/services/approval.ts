import crypto from 'node:crypto';

type Pack = { sha256: string; metadata: { title: string; author?: string; language?: string; epistemologicalCategory?: string } };
type Entry = { action: string; details: string };
export const APPROVED = 'PACK_APPROVED';

/** Covers the text and the attribution sent with it. */
export function fingerprint({ sha256, metadata: m }: Pack): string {
  const fields = [sha256, m.title, m.author, m.language, m.epistemologicalCategory];
  return crypto.createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

/** Fails closed: a broken audit chain means nothing counts as approved. */
export function isApproved(pack: Pack, log: Entry[], chainValid: boolean): boolean {
  const mark = fingerprint(pack);
  return chainValid && log.some((e) => e.action === APPROVED && e.details.startsWith(mark));
}
