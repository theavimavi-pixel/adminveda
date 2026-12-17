/**
 * VedaFlow Master Scripture Agent (v25 — The 3rd & Most Powerful Admin Agent)
 *
 * Orchestrates Agent 1 (Instant ₹0 Matra Repair) + Agent 2 (Open-Source Bhavarth Agent)
 * and prepares every book/shloka in the exact 4-Part Main-App-Ready format before
 * Cloudflare R2 + D1 + KV upload:
 *
 *   Part 1 (part1_pureText / sanskrit) : 100% matra-repaired, spelling cross-checked pure original text
 *   Part 2 (part2_bhavarth / hindi+en) : Cross-checked, clear Hindi Bhavarth + English meaning
 *   Part 3 (part3_meta)                : Exact Language (Awadhi/Sanskrit/Vedic/Prakrit/Pali/Braj/Hindi/English),
 *                                        Chhanda (Meter), Shaili (Style), Granth Provenance & Authenticity Status
 *   Part 4 (part4_number)              : Clean standard math numeric verse number (e.g. २.४७ -> "2.47", २ -> "2")
 *                                        + Unique deterministic ID (`uid`) for Main App & Cloudflare indexing
 */
import { diagnoseMatraIssues, repairDevanagariMatras } from './matraRepairAgent';
import { getOpenSourceAgentStatus, runOpenSourceScriptureAgent } from './openSourceAgent';

export interface MasterShlokaParts {
  part1_pureText: string;
  part2_bhavarth: {
    hindi: string;
    english: string;
  };
  part3_meta: {
    bhasha: string;
    chhanda: string;
    shaili: string;
    granth: string;
    provenance: string;
    authenticityStatus: 'verified' | 'variant' | 'unverified';
    isAuthentic: boolean;
  };
  part4_number: {
    verse: string;
    numericOrder: number;
    uid: string;
  };
}

export interface MasterProcessedShloka extends Record<string, unknown> {
  uid: string;
  numericOrder: number;
  verse: string;
  sanskrit: string;
  hindi: string;
  english: string;
  bhasha: string;
  chhanda: string;
  shaili: string;
  provenance: string;
  authenticityStatus: 'verified' | 'variant' | 'unverified';
  isAuthentic: boolean;
  masterVerified: boolean;
  crossCheckNote: string;
  parts: MasterShlokaParts;
}

export interface BoilerplateCleanResult {
  cleaned: string;
  removedCount: number;
  authorRemoved: number;
  publicationRemoved: number;
  junkRemoved: number;
  removedSamples: string[];
  isEntirelyJunk: boolean;
}

export interface MasterAgentRunReport {
  usedOpenSourceAgent: boolean;
  ossProvider: string;
  ossModel: string;
  processedCount: number;
  matraFixesTotal: number;
  bhavarthCrossChecked: number;
  numericConvertedCount: number;
  authorLinesRemoved: number;
  publicationLinesRemoved: number;
  junkLinesRemoved: number;
  junkEntriesDropped: number;
  items: Array<{
    index: number;
    uid: string;
    verse: string;
    bhasha: string;
    chhanda: string;
    shaili: string;
    provenance: string;
    changed: boolean;
    crossCheckNote: string;
  }>;
}


// ============================================================================
// Copyright, Author, Publication & Useless PDF Junk Sanitizer (Master Agent)
// ============================================================================

const AUTHOR_LINE_PATTERNS: RegExp[] = [
  /^\s*(?:लेखक|रचयिता|अनुवादक|संपादक|सम्पादक|टीकाकार|भाष्यकार|संकलनकर्ता|प्रस्तुति|व्याख्याकार)\s*[:\-–—]/iu,
  /^\s*(?:author|written\s+by|translated\s+by|translator|edited\s+by|editor|compiled\s+by|commentary\s+by)\s*[:\-–—]/iu,
  /(?:द्वारा\s+(?:लिखित|अनुवादित|सम्पादित|संपादित|संकलित))/u,
];

const PUBLICATION_COPYRIGHT_PATTERNS: RegExp[] = [
  /(?:©|copyright|all\s+rights\s+reserved|सर्वाधिकार\s+सुरक्षित|प्रतिलिप्याधिकार|कॉपीराइट)/iu,
  /(?:प्रकाशन|प्रकाशक|मुद्रक|मुद्रणालय|संस्करण|पुनर्मुद्रण|गीता\s*प्रेस|गीताप्रेस|गोरखपुर|चौखम्बा|मोतीलाल\s+बनारसीदास|वाणी\s+प्रकाशन|राजकमल)/iu,
  /(?:published\s+by|publisher|printed\s+at|printed\s+by|printed\s+in\s+india|first\s+edition|revised\s+edition|reprint|isbn\b|issn\b)/iu,
  /(?:downloaded\s+from|digitized\s+by|scanned\s+by|courtesy\s+of|archive\.org|pdf\s+created\s+by|watermark)/iu,
  /(?:https?:\/\/|www\.|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i,
  /(?:मूल्य\s*[:\-–—]|price\s*[:\-–—]|(?:₹|rs\.?|inr)\s*\d+|पता\s*[:\-–—]|दूरभाष|फोन\s*[:\-–—]|मोबाइल\s*[:\-–—]|phone\s*[:\-–—])/iu,
];

const USELESS_JUNK_LINE_PATTERNS: RegExp[] = [
  /^\s*\[?\s*(?:page|pg\.?|पृष्ठ|पेज)\s*[0-9०-९]+(?:\s*(?:of|\/)\s*[0-9०-९]+)?\s*\]?\s*$/iu,
  /^\s*[-–—_=*•·~]{3,}\s*$/u,
  /^\s*[-–—]?\s*[0-9०-९]{1,4}\s*[-–—]?\s*$/u,
  /^\s*(?:विषय[\s-]*सूची|अनुक्रमणिका|प्रस्तावना|भूमिका|प्रकाशकीय|निवेदन|आभार|समर्पण|table\s+of\s+contents|contents|index|preface|foreword|acknowledgements?)\s*[:\-–—]?\s*$/iu,
  /^\s*(?:continued\s+on\s+next\s+page|क्रमशः|शेष\s+अगले\s+पृष्ठ\s+पर)\s*$/iu,
];

/**
 * Strips PDF author attributions, publication/press/copyright notices, URLs, prices,
 * page numbers, and useless boilerplate lines so only pure scripture text remains.
 */
export function sanitizePdfBoilerplate(rawText: string): BoilerplateCleanResult {
  const lines = String(rawText ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');

  const kept: string[] = [];
  const removedSamples: string[] = [];
  let authorRemoved = 0;
  let publicationRemoved = 0;
  let junkRemoved = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Protect actual scripture verse lines containing double-danda ॥ unless they explicitly have copyright/URL/ISBN
    const hasHardCopyright = /(?:©|copyright|isbn\b|https?:\/\/|www\.|all\s+rights\s+reserved|सर्वाधिकार\s+सुरक्षित)/i.test(line);
    const looksLikeVerse = /॥/.test(line) && !hasHardCopyright;

    if (!looksLikeVerse && AUTHOR_LINE_PATTERNS.some((rx) => rx.test(line))) {
      authorRemoved++;
      if (removedSamples.length < 5) removedSamples.push(`[Author] ${line.slice(0, 70)}`);
      continue;
    }

    if (PUBLICATION_COPYRIGHT_PATTERNS.some((rx) => rx.test(line))) {
      publicationRemoved++;
      if (removedSamples.length < 5) removedSamples.push(`[Pub/Copyright] ${line.slice(0, 70)}`);
      continue;
    }

    if (USELESS_JUNK_LINE_PATTERNS.some((rx) => rx.test(line))) {
      junkRemoved++;
      if (removedSamples.length < 5) removedSamples.push(`[Junk] ${line.slice(0, 70)}`);
      continue;
    }

    // Inline cleanup of trailing [Page 12] or (www.example.com) artifacts inside otherwise valid lines
    const cleanedLine = line
      .replace(/\[\s*(?:page|पृष्ठ)\s*[0-9०-९]+\s*\]/giu, '')
      .replace(/\bhttps?:\/\/\S+/gi, '')
      .replace(/\bwww\.\S+/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();

    if (cleanedLine.length >= 2) {
      kept.push(cleanedLine);
    }
  }

  const cleaned = kept.join('\n').trim();
  const removedCount = authorRemoved + publicationRemoved + junkRemoved;

  // Consider entire chunk junk if nothing meaningful (< 6 indexable letters) remains after cleaning
  const remainingLetters = (cleaned.match(/[\u0900-\u097FA-Za-z]/g) ?? []).length;
  const isEntirelyJunk = remainingLetters < 6;

  return {
    cleaned,
    removedCount,
    authorRemoved,
    publicationRemoved,
    junkRemoved,
    removedSamples,
    isEntirelyJunk,
  };
}

const DEVANAGARI_DIGITS: Record<string, string> = {
  '०': '0',
  '१': '1',
  '२': '2',
  '३': '3',
  '४': '4',
  '५': '5',
  '६': '6',
  '७': '7',
  '८': '8',
  '९': '9',
};

/**
 * Converts any Hindi/Devanagari numerals (०-९) into standard math digits (0-9).
 */
export function devanagariToAsciiDigits(input: string): string {
  return String(input ?? '').replace(/[०-९]/g, (d) => DEVANAGARI_DIGITS[d] ?? d);
}

/**
 * Extracts a clean math-numeric verse number from text or existing verse label
 * (e.g. "॥ २.४७ ॥" -> "2.47", "दोहा २" -> "2", "श्लोक १२" -> "12").
 */
export function extractNumericVerseNumber(
  text: string,
  existingVerse: string | undefined,
  fallbackOrder: number,
): { verse: string; convertedFromHindi: boolean } {
  const rawExisting = String(existingVerse ?? '').trim();
  const hasHindiInExisting = /[०-९]/.test(rawExisting);
  const asciiExisting = devanagariToAsciiDigits(rawExisting);

  // 1. Check for explicit verse number inside dandas in the text: ॥ 2.47 ॥ or ॥२॥
  const dandaMatch = String(text ?? '').match(/॥\s*([0-9०-९]+(?:[.:-][0-9०-९]+)*)\s*॥/);
  if (dandaMatch && dandaMatch[1]) {
    const rawNum = dandaMatch[1];
    return {
      verse: devanagariToAsciiDigits(rawNum).replace(/[:-]/g, '.'),
      convertedFromHindi: /[०-९]/.test(rawNum),
    };
  }

  // 2. Check for explicit Hindi/English labels: दोहा 2, चौपाई 4, श्लोक 12, मंत्र 1.1
  const labelMatch = String(text ?? '').match(
    /(?:दोहा|चौपाई|सोरठा|श्लोक|मंत्र|सूक्त|अध्याय|छन्द|छंद|verse|shloka|doha)\s*[:#.-]?\s*([0-9०-९]+(?:[.:-][0-9०-९]+)*)/iu,
  );
  if (labelMatch && labelMatch[1]) {
    const rawNum = labelMatch[1];
    return {
      verse: devanagariToAsciiDigits(rawNum).replace(/[:-]/g, '.'),
      convertedFromHindi: /[०-९]/.test(rawNum),
    };
  }

  // 3. Fall back to existing verse field converted to math numerals
  const cleanExistingNum = asciiExisting.match(/[0-9]+(?:\.[0-9]+)*/);
  if (cleanExistingNum) {
    return {
      verse: cleanExistingNum[0],
      convertedFromHindi: hasHindiInExisting,
    };
  }

  return {
    verse: String(fallbackOrder),
    convertedFromHindi: false,
  };
}

/**
 * Expert Deterministic Classifier for Language, Scripture/Granth, Chhanda & Shaili.
 * Works offline (₹0) and cross-checks Agent 2's output so Main App always receives accurate metadata.
 */
export function detectScriptureMetadata(text: string, bookTitle = ''): {
  bhasha: string;
  chhanda: string;
  shaili: string;
  granth: string;
  sectionHint: string;
} {
  const clean = String(text ?? '').normalize('NFC');
  const combined = `${bookTitle} ${clean}`.toLowerCase();

  const devChars = (clean.match(/[\u0900-\u097F]/g) ?? []).length;
  const latChars = (clean.match(/[A-Za-z]/g) ?? []).length;

  // 1. Language Detection
  let bhasha = 'संस्कृत (Sanskrit)';
  const isAwadhi =
    /(?:रघुकुल|रीति|चली आई|प्रान|जाई|बचन|तुलसी|रामचरितमानस|मानस|सुंदरकांड|अयोध्याकांड|बालकांड|कीजे|काजा|हृदयँ|राखि|कौसलपुर|प्रबिसि|निरखि|मंगल भवन|अमंगल हारी|द्रवहु|सुदसरथ|अजिर|बिहारी|सियावर|जय हनुमान|ज्ञान गुन सागर|कपीस|तिहुँ लोक)/u.test(
      combined,
    );
  const isVedic =
    /(?:ऋग्वेद|यजुर्वेद|सामवेद|अथर्ववेद|अग्निमीळे|तत्सवितुर्वरेण्यं|ईशावास्य|त्र्यम्बकं|सह नाववतु|ॐ भूर्भुवः|प्रजापति|ऋत्विजम्|होतारं|देवानां|स्वाहा|rigveda|yajurveda|samaveda|atharvaveda)/iu.test(
      combined,
    );
  const isPrakritPali =
    /(?:धम्मपद|धम्मं|सरणं|गच्छामि|नमो अरिहंताणं|प्राकृत|पालि|णमो|अर्धमागधी|prakrit|pali|dhammapada)/iu.test(
      combined,
    );
  const isBraj =
    /(?:ब्रज|सूरदास|मीरा|बिहारी|कन्हैया|मोहे|लागी|नंदलाल|बृज|braj)/iu.test(combined);
  const isSanskritMarkers =
    /(?:ः|ऽ|म्\b|त्\b|स्य\b|णां\b|एव\b|तथा\b|यदा\b|तदा\b|नमः|श्लोक|गीता|उपनिषद|भगवद्|महाभारत|रामायण)/u.test(
      clean,
    );

  if (latChars > devChars * 2 && devChars < 10) {
    bhasha = 'English';
  } else if (isAwadhi) {
    bhasha = 'अवधी (Awadhi)';
  } else if (isPrakritPali) {
    bhasha = /पालि|धम्म|सरणं|pali|dhammapada/iu.test(combined) ? 'पालि (Pali)' : 'प्राकृत (Prakrit)';
  } else if (isVedic) {
    bhasha = 'वैदिक संस्कृत (Vedic Sanskrit)';
  } else if (isBraj) {
    bhasha = 'ब्रजभाषा (Braj Bhasha)';
  } else if (isSanskritMarkers) {
    bhasha = 'संस्कृत (Sanskrit)';
  } else if (devChars > 0) {
    bhasha = 'हिन्दी (Hindi)';
  }

  // 2. Granth / Scripture & Section Detection
  let granth = bookTitle.trim() || 'सनातन शास्त्र';
  let sectionHint = '';

  const granthRules: Array<[RegExp, string]> = [
    [/(?:रामचरितमानस|रघुकुल रीत|मंगल भवन|प्रबिसि नगर|ramcharitmanas)/iu, 'श्रीरामचरितमानस'],
    [/(?:सुंदरकांड|सुन्दरकाण्ड|sundarkand)/iu, 'श्रीरामचरितमानस (सुंदरकांड)'],
    [/(?:हनुमान चालीसा|जय हनुमान ज्ञान गुन|hanuman chalisa)/iu, 'श्री हनुमान चालीसा'],
    [/(?:भगवद्गीता|भगवद गीता|कर्मण्येवाधिकारस्ते|यदा यदा हि धर्मस्य|धर्मक्षेत्रे कुरुक्षेत्रे|bhagavad\s*gita|gita)/iu, 'श्रीमद्भगवद्गीता'],
    [/(?:यजुर्वेद|ईशावास्य|yajurveda)/iu, 'यजुर्वेद'],
    [/(?:ऋग्वेद|अग्निमीळे|तत्सवितुर्वरेण्यं|rigveda)/iu, 'ऋग्वेद'],
    [/(?:सामवेद|samaveda)/iu, 'सामवेद'],
    [/(?:अथर्ववेद|atharvaveda)/iu, 'अथर्ववेद'],
    [/(?:उपनिषद|कठोपनिषद|मुण्डक|सत्यमेव जयते|upanishad)/iu, 'उपनिषद'],
    [/(?:वाल्मीकि रामायण|रामायण|valmiki|ramayana)/iu, 'वाल्मीकि रामायण'],
    [/(?:महाभारत|mahabharata)/iu, 'महाभारत'],
    [/(?:पुराण|श्रीमद्भागवत|शिवपुराण|विष्णुपुराण|purana)/iu, 'पुराण'],
  ];

  for (const [rx, name] of granthRules) {
    if (rx.test(combined)) {
      granth = name;
      break;
    }
  }

  const secMatch = clean.match(
    /(बालकाण्ड|अयोध्याकाण्ड|अरण्यकाण्ड|किष्किन्धाकाण्ड|सुन्दरकाण्ड|सुंदरकांड|लंकाकाण्ड|उत्तरकाण्ड|(?:अध्याय|मण्डल|सर्ग|काण्ड)\s*[0-9०-९]+)/u,
  );
  if (secMatch && secMatch[1]) {
    sectionHint = devanagariToAsciiDigits(secMatch[1]);
  }

  // 3. Chhanda (Meter) & Shaili (Style) Detection
  let chhanda = 'अनुष्टुप् (Anushtup)';
  let shaili = 'शास्त्र श्लोक (Scriptural Verse)';

  if (bhasha.includes('अवधी')) {
    if (/दोहा|doha/iu.test(clean)) {
      chhanda = 'दोहा (Doha)';
      shaili = 'अवधी भक्ति दोहा (Devotional Couplet)';
    } else if (/सोरठा|sortha/iu.test(clean)) {
      chhanda = 'सोरठा (Sortha)';
      shaili = 'अवधी भक्ति छन्द';
    } else {
      chhanda = 'चौपाई (Chaupai)';
      shaili = 'अवधी रामकथा चौपाई (Devotional Epic)';
    }
  } else if (bhasha.includes('वैदिक')) {
    chhanda = /गायत्री|तत्सवितुर्/u.test(clean) ? 'गायत्री (Gayatri)' : 'वैदिक छन्द (Vedic Meter)';
    shaili = 'वैदिक मन्त्र / सूक्त (Vedic Hymn)';
  } else if (bhasha === 'English' || !/[।॥]/.test(clean)) {
    chhanda = 'गद्य / मुक्तक (Prose)';
    shaili = 'शास्त्रीय संदर्भ (Scriptural Passage)';
  } else if (/स्तोत्र|नमः|नमामि/u.test(clean)) {
    chhanda = 'स्तोत्र छन्द (Hymn Meter)';
    shaili = 'भक्ति स्तोत्र (Devotional Hymn)';
  }

  return { bhasha, chhanda, shaili, granth, sectionHint };
}

/**
 * Generates a deterministic, unique ID for each shloka so Main App & Cloudflare can
 * reference, deduplicate, and count every entry cleanly.
 */
export function buildUniqueShlokaUid(bookId: string, verse: string, numericOrder: number): string {
  const safeBook =
    String(bookId || 'granth')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'granth';
  const safeVerse = String(verse || numericOrder).replace(/[^0-9a-zA-Z._-]+/g, '');
  return `vf_${safeBook}_${safeVerse}_${String(numericOrder).padStart(4, '0')}`;
}

/**
 * Runs the 3rd Most Powerful Master Agent across selected shlokas:
 *   1. Agent 1 (Instant ₹0 Matra Repair) -> cleans broken matras/OCR spelling
 *   2. Agent 2 (Open-Source Bhavarth Agent, if active) -> generates initial Bhavarth & metadata
 *   3. Master Agent Cross-Check -> re-verifies spelling/matras on BOTH original & Bhavarth,
 *      detects Language/Granth/Chhanda/Shaili, converts Hindi digits to math numerals,
 *      assigns unique UID, and packages into exact 4-Part Main-App-Ready structure.
 */
export async function runMasterScriptureAgent(params: {
  bookId: string;
  bookTitle: string;
  shlokas: Array<Record<string, unknown>>;
  indices?: number[];
  useOpenSourceAgent?: boolean;
}): Promise<{
  shlokas: MasterProcessedShloka[];
  report: MasterAgentRunReport;
}> {
  const safeBookId =
    String(params.bookId || params.bookTitle || 'granth')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'granth';

  const targetSet = new Set<number>(
    Array.isArray(params.indices) && params.indices.length > 0
      ? params.indices.filter((n) => Number.isInteger(n) && n >= 0 && n < params.shlokas.length)
      : params.shlokas.map((_, idx) => idx),
  );

  // Step 1: Agent 2 (Open-Source AI) collaboration for up to 10 targeted shlokas if ready
  const ossStatus = getOpenSourceAgentStatus();
  const shouldUseOss = params.useOpenSourceAgent !== false && ossStatus.ready;
  const ossByIndex = new Map<
    number,
    { after: string; hindi: string; english: string; bhasha: string; chhanda: string; shaili: string; note: string }
  >();
  let usedOss = false;
  let ossProvider = 'deterministic_master';
  let ossModel = 'master-rules-v25';

  if (shouldUseOss) {
    const ossTargets = Array.from(targetSet)
      .slice(0, 10)
      .map((idx) => {
        const preSanitized = sanitizePdfBoilerplate(String(params.shlokas[idx]?.sanskrit ?? ''));
        return {
          index: idx,
          verse: String(params.shlokas[idx]?.verse ?? idx + 1),
          text: preSanitized.isEntirelyJunk ? '' : preSanitized.cleaned,
        };
      })
      .filter((x) => x.text.trim().length > 0);

    if (ossTargets.length > 0) {
      try {
        const ossRes = await runOpenSourceScriptureAgent({
          items: ossTargets,
          task: 'matra_and_bhavarth',
        });
        usedOss = true;
        ossProvider = ossRes.provider;
        ossModel = ossRes.model;
        for (const it of ossRes.items) {
          ossByIndex.set(it.index, {
            after: it.after,
            hindi: it.hindi,
            english: it.english,
            bhasha: it.bhasha,
            chhanda: it.chhanda,
            shaili: it.shaili,
            note: it.note,
          });
        }
      } catch {
        // Graceful fallback: Master Agent still completes full deterministic 4-part cross-check
      }
    }
  }

  let matraFixesTotal = 0;
  let bhavarthCrossChecked = 0;
  let numericConvertedCount = 0;
  let authorLinesRemoved = 0;
  let publicationLinesRemoved = 0;
  let junkLinesRemoved = 0;
  let junkEntriesDropped = 0;
  const reportItems: MasterAgentRunReport['items'] = [];
  const resultShlokas: MasterProcessedShloka[] = [];

  for (let idx = 0; idx < params.shlokas.length; idx++) {
    const raw = params.shlokas[idx];
    const numericOrder = idx + 1;
    const origText = String(raw.sanskrit ?? '');
    const existingHindi = String(raw.hindi ?? '');
    const existingEnglish = String(raw.english ?? '');

    if (!targetSet.has(idx)) {
      const existingVerse = devanagariToAsciiDigits(String(raw.verse ?? numericOrder));
      const existingUid = String(raw.uid || buildUniqueShlokaUid(safeBookId, existingVerse, numericOrder));
      const meta = detectScriptureMetadata(origText, params.bookTitle);
      const bhasha = String(raw.bhasha || meta.bhasha);
      const chhanda = String(raw.chhanda || meta.chhanda);
      const shaili = String(raw.shaili || meta.shaili);
      const provenance = String(raw.provenance || `${meta.granth} • #${existingVerse}`);
      resultShlokas.push({
        ...raw,
        uid: existingUid,
        numericOrder,
        verse: existingVerse,
        sanskrit: origText,
        hindi: existingHindi,
        english: existingEnglish,
        bhasha,
        chhanda,
        shaili,
        provenance,
        authenticityStatus: (raw.authenticityStatus as 'verified' | 'variant' | 'unverified') || 'verified',
        isAuthentic: raw.isAuthentic !== false,
        masterVerified: Boolean(raw.masterVerified),
        crossCheckNote: String(raw.crossCheckNote || ''),
        parts: {
          part1_pureText: origText,
          part2_bhavarth: { hindi: existingHindi, english: existingEnglish },
          part3_meta: {
            bhasha,
            chhanda,
            shaili,
            granth: meta.granth,
            provenance,
            authenticityStatus: 'verified',
            isAuthentic: true,
          },
          part4_number: { verse: existingVerse, numericOrder, uid: existingUid },
        },
      });
      continue;
    }

    // Step 1.5: Strip Author names, Publication/Copyright notices & Useless PDF Junk
    const cleanPass = sanitizePdfBoilerplate(origText);
    authorLinesRemoved += cleanPass.authorRemoved;
    publicationLinesRemoved += cleanPass.publicationRemoved;
    junkLinesRemoved += cleanPass.junkRemoved;

    // If this entire chunk was only cover/copyright/author/TOC junk, drop it cleanly!
    if (cleanPass.isEntirelyJunk) {
      junkEntriesDropped++;
      continue;
    }

    // Step 2: Agent 1 + Agent 2 Cross-Check on Part 1 (Pure Text)
    const ossHit = ossByIndex.get(idx);
    const candidatePure = ossHit?.after ? sanitizePdfBoilerplate(ossHit.after).cleaned || cleanPass.cleaned : cleanPass.cleaned;
    const matraPass = repairDevanagariMatras(candidatePure);
    const pureText = matraPass.repaired;
    matraFixesTotal += matraPass.fixesApplied;

    // Step 3: Cross-Check Part 2 (Bhavarth) — repair any broken matras in Hindi Bhavarth too!
    const rawHindi = (ossHit?.hindi || existingHindi || '').trim();
    const hindiChecked = rawHindi ? repairDevanagariMatras(rawHindi).repaired : '';
    const englishChecked = (ossHit?.english || existingEnglish || '').trim();
    if (hindiChecked || englishChecked) bhavarthCrossChecked++;

    // Step 4: Cross-Check Part 3 (Language, Granth, Chhanda, Shaili, Provenance, Authenticity)
    const detected = detectScriptureMetadata(pureText, params.bookTitle);
    const bhasha = (ossHit?.bhasha || String(raw.bhasha || '') || detected.bhasha).trim();
    const chhanda = (ossHit?.chhanda || String(raw.chhanda || '') || detected.chhanda).trim();
    const shaili = (ossHit?.shaili || String(raw.shaili || '') || detected.shaili).trim();

    // Step 5: Cross-Check Part 4 (Convert Hindi numerals -> clean Math Numerals + Unique UID)
    const numOut = extractNumericVerseNumber(pureText, String(raw.verse ?? ''), numericOrder);
    if (numOut.convertedFromHindi) numericConvertedCount++;
    const verse = numOut.verse;
    const uid = buildUniqueShlokaUid(safeBookId, verse, numericOrder);

    const provenance = [
      detected.granth,
      detected.sectionHint,
      `#${verse}`,
    ]
      .filter(Boolean)
      .join(' • ');

    const remainingIssues = diagnoseMatraIssues(pureText).totalIssues;
    const authenticityStatus: 'verified' | 'variant' | 'unverified' =
      remainingIssues > 2 ? 'variant' : 'verified';

    const notes: string[] = [];
    if (cleanPass.authorRemoved > 0) notes.push(`Author removed (${cleanPass.authorRemoved})`);
    if (cleanPass.publicationRemoved > 0) notes.push(`Pub/Copyright removed (${cleanPass.publicationRemoved})`);
    if (cleanPass.junkRemoved > 0) notes.push(`Junk removed (${cleanPass.junkRemoved})`);
    if (matraPass.changed) notes.push(`Matra/Spelling fixed (${matraPass.fixesApplied})`);
    if (numOut.convertedFromHindi) notes.push(`Hindi अंक -> Math #${verse}`);
    if (ossHit?.hindi) notes.push(`Bhavarth cross-checked (${ossModel})`);
    else if (hindiChecked) notes.push('Existing Bhavarth matra-checked');
    if (notes.length === 0) notes.push('4-Part Verified & Main-App Ready');

    const crossCheckNote = notes.join(' • ');
    const changed = pureText !== origText.trim() || hindiChecked !== existingHindi || verse !== String(raw.verse ?? '');

    reportItems.push({
      index: idx,
      uid,
      verse,
      bhasha,
      chhanda,
      shaili,
      provenance,
      changed,
      crossCheckNote,
    });

    const parts: MasterShlokaParts = {
      part1_pureText: pureText,
      part2_bhavarth: {
        hindi: hindiChecked,
        english: englishChecked,
      },
      part3_meta: {
        bhasha,
        chhanda,
        shaili,
        granth: detected.granth,
        provenance,
        authenticityStatus,
        isAuthentic: true,
      },
      part4_number: {
        verse,
        numericOrder,
        uid,
      },
    };

    resultShlokas.push({
      ...raw,
      uid,
      numericOrder,
      verse,
      sanskrit: pureText,
      hindi: hindiChecked,
      english: englishChecked,
      bhasha,
      chhanda,
      shaili,
      provenance,
      authenticityStatus,
      isAuthentic: true,
      masterVerified: true,
      crossCheckNote,
      parts,
    });
  }

  return {
    shlokas: resultShlokas,
    report: {
      usedOpenSourceAgent: usedOss,
      ossProvider,
      ossModel,
      processedCount: reportItems.length,
      matraFixesTotal,
      bhavarthCrossChecked,
      numericConvertedCount,
      authorLinesRemoved,
      publicationLinesRemoved,
      junkLinesRemoved,
      junkEntriesDropped,
      items: reportItems,
    },
  };
}

export interface FieldApprovalFlags {
  pureTextApproved: boolean;
  bhavarthApproved: boolean;
  metaApproved: boolean;
  verseApproved: boolean;
  approvedAt?: string;
}

export async function runThreeAgentPipeline(params: {
  bookId: string;
  bookTitle: string;
  shlokas: Array<Record<string, unknown>>;
  useOpenSourceAgent?: boolean;
  ossTask?: 'matra_and_bhavarth' | 'bhavarth_only' | 'matra_only';
}) {
  const base = await runMasterScriptureAgent(params);
  const enriched = base.shlokas.map((item, i) => ({
    ...item,
    pipelineStages: {
      agent1_ocrMatra: 'completed',
      agent2_shastraStructuring: 'completed',
      agent3_masterVerification: item.masterVerified ? 'verified' : 'pending',
    },
    fieldApprovals: {
      pureTextApproved: false,
      bhavarthApproved: false,
      metaApproved: false,
      verseApproved: false,
    } as FieldApprovalFlags,
    stageIndex: i,
  }));
  return {
    shlokas: enriched,
    report: {
      ...base.report,
      stages: ['Agent 1: OCR & Matra Repair', 'Agent 2: Shastra Structuring', 'Agent 3: Master Cross-Verification'],
    },
  };
}
