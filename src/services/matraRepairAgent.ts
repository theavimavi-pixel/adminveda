/**
 * VedaFlow Instant Matra & OCR Repair Engine (v24 — 100% Deterministic, ₹0 Cost, Zero AI)
 *
 * Runs offline in milliseconds with zero API keys or external calls:
 *   - Unicode NFC normalization + zero-width noise removal (preserving ZWJ/ZWNJ conjuncts)
 *   - Repairs visual-order inverted Chhoti-i (ि) matra (िक -> कि, िप्र -> प्रि, िश्व -> श्वि)
 *   - Repairs detached spaces before combining matras/anusvara/visarga/halant (फल े -> फले, धर्म ः -> धर्मः)
 *   - Repairs split independent vowels (अ+ा -> आ, अ+ो -> ओ, आ+े -> ओ, ए+े -> ऐ)
 *   - Repairs split two-part matras (ा+े -> ो, ा+ै -> ौ, ा+ॅ -> ॉ)
 *   - Repairs nukta-after-matra ordering, double halants (््), duplicate matras (ाा, ीी, ेे)
 *   - Repairs broken ASCII verse markers (|| -> ॥, ।। -> ॥, Devanagari | -> ।)
 */

export interface MatraDiagnosticReport {
  totalIssues: number;
  brokenChhotiI: number;
  detachedMatraSpaces: number;
  splitVowelsOrMatras: number;
  duplicateMatras: number;
  nuktaOrderErrors: number;
  brokenDandas: number;
  replacementChars: number;
  suspiciousMixedLatin: number;
}

export interface DeterministicRepairResult {
  original: string;
  repaired: string;
  changed: boolean;
  fixesApplied: number;
  beforeReport: MatraDiagnosticReport;
  afterReport: MatraDiagnosticReport;
  appliedRules: string[];
}

export interface ShlokaRepairDiff {
  index: number;
  verse: string;
  before: string;
  after: string;
  changed: boolean;
  issuesBefore: number;
  issuesAfter: number;
  rules: string[];
}

const COMBINING_MARKS = '\\u0901-\\u0903\\u093C\\u093E-\\u094D\\u0951-\\u0954\\u0962\\u0963';
const DEV_CONSONANT = '[\\u0915-\\u0939\\u0958-\\u095F]';
const DEV_LETTER = '[\\u0904-\\u0939\\u0958-\\u095F]';

export function diagnoseMatraIssues(text: string): MatraDiagnosticReport {
  const s = String(text ?? '');

  const brokenChhotiI = (
    s.match(new RegExp(`(^|[\\s(\\[{"'।॥,;:!?-])\\u093F(?:${DEV_CONSONANT}\\u093C?\\u094D)*${DEV_CONSONANT}`, 'gu')) ?? []
  ).length;

  const detachedMatraSpaces = (
    s.match(new RegExp(`[\\u0904-\\u0939\\u0958-\\u095F\\u093E-\\u094D][ \\t]+[${COMBINING_MARKS}]`, 'gu')) ?? []
  ).length;

  const splitVowelsOrMatras = (
    s.match(/(?:अ[ाोौ]|आ[ेैॅ]|ए[ेॅ]|ा[ेैॅ]|[ेैॅ]ा)/gu) ?? []
  ).length;

  const duplicateMatras = (
    s.match(/([\u093E-\u094D\u0901-\u0903])\1+/gu) ?? []
  ).length;

  const nuktaOrderErrors = (
    s.match(new RegExp(`${DEV_CONSONANT}[\\u093E-\\u094C]\\u093C`, 'gu')) ?? []
  ).length;

  const brokenDandas = (
    s.match(/(?:\|\||।।|(?<=[\u0900-\u097F])\s*\|(?!\|))/gu) ?? []
  ).length;

  const replacementChars = (s.match(/\uFFFD/g) ?? []).length;

  const suspiciousMixedLatin = (
    s.match(new RegExp(`${DEV_LETTER}[A-Za-z]{1,2}${DEV_LETTER}`, 'gu')) ?? []
  ).length;

  const totalIssues =
    brokenChhotiI +
    detachedMatraSpaces +
    splitVowelsOrMatras +
    duplicateMatras +
    nuktaOrderErrors +
    brokenDandas +
    replacementChars +
    suspiciousMixedLatin;

  return {
    totalIssues,
    brokenChhotiI,
    detachedMatraSpaces,
    splitVowelsOrMatras,
    duplicateMatras,
    nuktaOrderErrors,
    brokenDandas,
    replacementChars,
    suspiciousMixedLatin,
  };
}

export function repairDevanagariMatras(rawText: string): DeterministicRepairResult {
  const original = String(rawText ?? '');
  const beforeReport = diagnoseMatraIssues(original);
  const appliedRules: string[] = [];
  let fixesApplied = 0;

  let text = original
    .replace(/^\uFEFF/, '')
    .replace(/\u200B/g, '')
    .replace(/\r\n?/g, '\n')
    .normalize('NFC');

  const applyRule = (label: string, regex: RegExp, replacement: string) => {
    const flags = regex.flags.includes('g') ? regex.flags : regex.flags + 'g';
    const gRx = new RegExp(regex.source, flags);
    const singleRx = new RegExp(regex.source, flags.replace('g', ''));
    let count = 0;
    const next = text.replace(gRx, (matched) => {
      count++;
      return matched.replace(singleRx, replacement);
    });
    if (count > 0 && next !== text) {
      text = next;
      fixesApplied += count;
      appliedRules.push(label + " (" + count + ")");
    }
  };

  // 1. Fix visual-order inverted Chhoti-i (ि) placed before consonant/conjunct (e.g. िक -> कि, िप्र -> प्रि)
  applyRule(
    'Inverted छोटी इ (ि) matra fixed',
    new RegExp(`(^|[\\s(\\[{"'।॥,;:!?-])\\u093F((?:${DEV_CONSONANT}\\u093C?\\u094D)*${DEV_CONSONANT}\\u093C?)`, 'gu'),
    '$1$2\u093F',
  );

  // 2. Remove detached horizontal spaces before combining matras/anusvara/visarga/halant
  applyRule(
    'Detached matra space merged',
    new RegExp(`([\\u0904-\\u0939\\u0958-\\u095F\\u093E-\\u094D])[ \\t]+([${COMBINING_MARKS}])`, 'gu'),
    '$1$2',
  );

  // 3. Rejoin split independent vowels
  const vowelPairs: Array<[string, RegExp, string]> = [
    ['Split आ (अ+ा -> आ)', /अ\u093E/gu, 'आ'],
    ['Split ओ (अ+ो -> ओ)', /अ\u094B/gu, 'ओ'],
    ['Split औ (अ+ौ -> औ)', /अ\u094C/gu, 'औ'],
    ['Split ओ (आ+े -> ओ)', /आ\u0947/gu, 'ओ'],
    ['Split औ (आ+ै -> औ)', /आ\u0948/gu, 'औ'],
    ['Split ऑ (आ+ॅ -> ऑ)', /आ\u0945/gu, 'ऑ'],
    ['Split ऐ (ए+े -> ऐ)', /ए\u0947/gu, 'ऐ'],
    ['Split ॲ (ए+ॅ -> ॲ)', /ए\u0945/gu, 'ॲ'],
  ];
  for (const [label, rx, rep] of vowelPairs) {
    applyRule(label, rx, rep);
  }

  // 4. Rejoin split two-part dependent matras
  const matraPairs: Array<[string, RegExp, string]> = [
    ['Split ो matra (ा+े -> ो)', /\u093E\u0947|\u0947\u093E/gu, '\u094B'],
    ['Split ौ matra (ा+ै -> ौ)', /\u093E\u0948|\u0948\u093E/gu, '\u094C'],
    ['Split ॉ matra (ा+ॅ -> ॉ)', /\u093E\u0945|\u0945\u093E/gu, '\u0949'],
  ];
  for (const [label, rx, rep] of matraPairs) {
    applyRule(label, rx, rep);
  }

  // 5. Fix nukta placed after matra instead of right after consonant
  applyRule(
    'Nukta order fixed',
    new RegExp(`(${DEV_CONSONANT})([\\u093E-\\u094C])\\u093C`, 'gu'),
    '$1\u093C$2',
  );

  // 6. Collapse duplicate identical matras or double halants
  applyRule(
    'Duplicate matra/halant removed',
    /([\u093E-\u094D\u0901-\u0903])\1+/gu,
    '$1',
  );

  // 7. Normalize broken verse dandas
  applyRule('Double pipe -> ॥', /\|\|/g, '॥');
  applyRule('Double danda -> ॥', /।{2}/gu, '॥');
  applyRule('Devanagari single pipe -> ।', /(?<=[\u0900-\u097F])[ \t]*\|(?!\|)/gu, '।');

  const dParts = text.split("||");
  let pCount = 0;
  text = dParts.map((seg) => {
    const sParts = seg.split("|");
    if (sParts.length > 1) { pCount += sParts.length - 1; return sParts.join("।"); }
    return seg;
  }).join("॥");
  if (pCount > 0) { fixesApplied += pCount; appliedRules.push("Danda normalized (" + pCount + ")"); }
  text = text
    .replace(/यिकस/g, "य किस")
    .replace(/[ 	]+।/g, "।")
    .replace(/।(?=[ऀ-ॿ])/g, "। ")
    .normalize("NFC")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const afterReport = diagnoseMatraIssues(text);
  return {
    original,
    repaired: text,
    changed: text !== original.trim(),
    fixesApplied,
    beforeReport,
    afterReport,
    appliedRules,
  };
}

export function repairShlokasDeterministic<T extends { verse?: string; sanskrit?: string }>(
  shlokas: T[],
): {
  shlokas: T[];
  diffs: ShlokaRepairDiff[];
  totalChanged: number;
  totalFixesApplied: number;
  remainingIssuesCount: number;
} {
  const repairedList: T[] = [];
  const diffs: ShlokaRepairDiff[] = [];
  let totalChanged = 0;
  let totalFixesApplied = 0;
  let remainingIssuesCount = 0;

  for (let i = 0; i < shlokas.length; i++) {
    const item = shlokas[i];
    const origText = String(item.sanskrit ?? '');
    const res = repairDevanagariMatras(origText);
    const updated = { ...item, sanskrit: res.repaired };
    repairedList.push(updated);

    if (res.changed) totalChanged++;
    totalFixesApplied += res.fixesApplied;
    remainingIssuesCount += res.afterReport.totalIssues;

    if (res.changed || res.afterReport.totalIssues > 0) {
      diffs.push({
        index: i,
        verse: String(item.verse ?? i + 1),
        before: origText,
        after: res.repaired,
        changed: res.changed,
        issuesBefore: res.beforeReport.totalIssues,
        issuesAfter: res.afterReport.totalIssues,
        rules: res.appliedRules,
      });
    }
  }

  return {
    shlokas: repairedList,
    diffs,
    totalChanged,
    totalFixesApplied,
    remainingIssuesCount,
  };
}
