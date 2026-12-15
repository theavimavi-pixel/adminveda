export interface Book {
  key: string; // approval fingerprint
  info: { title: string; author?: string; category?: string; sourceFile?: string; driveFileId?: string; sha256: string };
  load: () => Promise<string>;
}
type Passage = { quote: string; page: number | null; size: number; info: Book['info'] };

// Same spelling rules for books and questions (nukta, half-nasal vs anusvara). Quotes are never changed.
const words = (s: string) => s.normalize('NFD').replace(/\u093C/g, '').normalize('NFC').toLowerCase()
  .replace(/[ङञणनम]\u094D(?=[\u0915-\u092E])/g, '\u0902').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

const CONSONANTS = 'k kh g gh n ch chh j jh n t th d dh n t th d dh n n p ph b bh m y r r l l l v sh sh s h'.split(' ');
const STOP = new Set('a an the of in on to is are what does do say about kya hai hain ka ki ke ko me mein se aur क्या है हैं का की के को में से और'.split(' '));

/** Consonant "sound key", so Hinglish karm / gyan finds कर्म / ज्ञान. */
function sound(word: string): string {
  const latin = !/[\u0900-\u097F]/.test(word) ? word : word
    .replace(/ज\u094Dञ/g, 'gy').replace(/^ऋ/, 'r').replace(/^[\u0904-\u0914]/, 'a')
    .replace(/[\u0901\u0902](?=[पफबभम])/g, 'm').replace(/[\u0901\u0902]/g, 'n').replace(/\u0943/g, 'r')
    .replace(/[\u0915-\u0939]/g, (c) => CONSONANTS[c.charCodeAt(0) - 0x915])
    .replace(/[^a-z]/g, '');
  return latin.replace(/w/g, 'v').replace(/z/g, 'j').replace(/f/g, 'ph').replace(/q/g, 'k').replace(/x/g, 'ksh')
    .replace(/^[aeiou]+/, 'a').replace(/(?!^)[aeiou]/g, '').replace(/(.)\1+/g, '$1');
}
const keysOf = (w: string) => (/[\u0900-\u097F]/.test(w) && sound(w).length > 1 ? [w, `~${sound(w)}`] : [w]);

/** Every quote is an exact slice of the approved text. */
function split(text: string, info: Book['info']): Passage[] {
  const out: Passage[] = [];
  let start = -1, end = 0, offset = 0;
  let page: number | null = null;
  const flush = () => {
    if (start >= 0) {
      const quote = text.slice(start, end);
      out.push({ quote, page, size: words(quote).length, info });
    }
    start = -1;
  };
  for (const line of text.split('\n')) {
    const mark = line.match(/^\[Page (\d+)\]\s*$/);
    if (mark) { flush(); page = Number(mark[1]); }
    else if (!line.trim()) flush();
    else {
      if (start >= 0 && offset + line.length - start > 1200) flush();
      if (start < 0) start = offset;
      end = offset + line.length;
    }
    offset += line.length + 1;
  }
  flush();
  return out;
}

export class SearchIndex {
  private cache = new Map<string, Passage[]>();
  private passages: Passage[] = [];
  private postings = new Map<string, Map<number, number>>();
  private average = 1;
  private built = '';

  async rebuild(books: Book[]): Promise<void> {
    const wanted = books.map((b) => b.key).sort().join();
    if (wanted === this.built) return;
    const passages: Passage[] = [];
    let complete = true;
    for (const book of books) {
      try {
        const cached = this.cache.get(book.key) ?? split(await book.load(), book.info);
        this.cache.set(book.key, cached);
        for (const p of cached) passages.push(p);
      } catch (err) {
        complete = false; // a book that fails its integrity check is left out
        console.error(`Not indexed: ${book.info.title}: ${(err as Error).message}`);
      }
    }
    const postings = new Map<string, Map<number, number>>();
    passages.forEach((p, i) => {
      for (const w of words(p.quote).flatMap(keysOf)) {
        let list = postings.get(w);
        if (!list) postings.set(w, (list = new Map()));
        list.set(i, (list.get(i) ?? 0) + 1);
      }
    });
    this.passages = passages;
    this.postings = postings;
    this.average = passages.reduce((n, p) => n + p.size, 0) / (passages.length || 1) || 1;
    this.built = complete ? wanted : '';
  }

  search(query: string, limit = 5) {
    const all = [...new Set(words(query))];
    const content = all.filter((t) => !STOP.has(t));
    const terms = content.length ? content : all;
    const found = new Map<number, { score: number; hits: number }>();
    for (const term of terms) {
      const keys: Array<[string, number]> = [[term, 1]];
      if (/^[a-z]+$/.test(term) && sound(term).length > 1) keys.push([`~${sound(term)}`, 0.5]);
      const best = new Map<number, number>();
      for (const [key, weight] of keys) {
        const list = this.postings.get(key);
        if (!list) continue;
        const idf = Math.log(1 + (this.passages.length - list.size + 0.5) / (list.size + 0.5));
        for (const [i, tf] of list) {
          const s = (weight * idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * this.passages[i].size) / this.average));
          if (s > (best.get(i) ?? 0)) best.set(i, s);
        }
      }
      for (const [i, s] of best) {
        const f = found.get(i) ?? { score: 0, hits: 0 };
        f.score += s;
        f.hits++;
        found.set(i, f);
      }
    }
    return [...found]
      .filter(([, f]) => f.hits >= Math.ceil(terms.length / 2))
      .sort(([, a], [, b]) => b.hits - a.hits || b.score - a.score)
      .slice(0, limit)
      .map(([i, f]) => {
        const { quote, page, info } = this.passages[i];
        return { quote, page, ...info, matchedTerms: f.hits, totalTerms: terms.length };
      });
  }

  /** Several wordings of one question (for example Hindi, English, Sanskrit), merged. */
  searchAll(queries: string[], limit = 5) {
    const merged = new Map<string, ReturnType<SearchIndex['search']>[number]>();
    for (const r of queries.flatMap((q) => this.search(q, limit))) {
      const key = r.sha256 + r.quote;
      const old = merged.get(key);
      if (!old || r.matchedTerms / r.totalTerms > old.matchedTerms / old.totalTerms) merged.set(key, r);
    }
    return [...merged.values()].sort((a, b) => b.matchedTerms / b.totalTerms - a.matchedTerms / a.totalTerms).slice(0, limit);
  }
}
