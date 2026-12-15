import os from 'node:os';
import pdfParse from 'pdf-parse';
import { createWorker } from 'tesseract.js';
import { hasText, ocrPages } from './pageOcr';

export interface BookAnalysis {
  charCount: number;
  wordCount: number;
  estimatedPages: number;
  devanagariVerseMarkers: number;
  detectedScript: 'devanagari' | 'latin' | 'mixed_indic_latin';
  suggestedLanguage: 'sa' | 'hi' | 'en';
  ocrUsed?: boolean;
  ocrPageCount?: number;
  citationMeta?: CitationMetadata;
}

export interface CitationMetadata {
  detectedGranthTitle: string | null;
  detectedAcharyaOrAuthor: string | null;
  detectedEditionOrPublisher: string | null;
  mandalaOrAdhyayaMarkers: number;
  hasVerifiableVerseNumbers: boolean;
}

/**
 * Extracts structured citation hints (Mandala/Adhyaya/Shloka numbers, Acharya, Publisher)
 * from raw scripture text so VedaFlow can enforce authentic academic provenance.
 */
export function extractCitationMetadata(text: string): CitationMetadata {
  const nfc = text.normalize('NFC');
  const lines = nfc
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const firstHeader = lines.slice(0, 8).join(' | ');
  const detectedGranthTitle = lines[0] && lines[0].length <= 120 ? lines[0] : null;

  const acharyaMatch = firstHeader.match(
    /(?:आचार्य|भाष्यकार|Author|Acharya|Commentary by)[:\-\s]+([^\n|]{3,80})/i
  );
  const publisherMatch = firstHeader.match(
    /(?:प्रकाशन|संस्करण|Publisher|Edition|Press)[:\-\s]+([^\n|]{3,80})/i
  );

  const mandalaOrAdhyayaMarkers =
    nfc.match(/(?:मण्डल|अध्याय|सर्ग|काण्ड|प्रपाठक|Adhyaya|Mandala|Chapter)\s*[\d०-९]+/gi)?.length ?? 0;

  const hasVerifiableVerseNumbers = /[॥|]\s*[\d०-९]+(?:\.[\d०-९]+)*\s*[॥|]/.test(nfc);

  return {
    detectedGranthTitle,
    detectedAcharyaOrAuthor: acharyaMatch ? acharyaMatch[1].trim() : null,
    detectedEditionOrPublisher: publisherMatch ? publisherMatch[1].trim() : null,
    mandalaOrAdhyayaMarkers,
    hasVerifiableVerseNumbers,
  };
}

/**
 * Runs Sanskrit + Hindi + English OCR (tesseract.js + pdf-to-img) when a PDF buffer
 * is scanned/image-only (yields fewer than 50 selectable characters).
 */
export async function extractPdfBufferWithOcr(
  pdfBuffer: Buffer,
  existingExtractedText = ''
): Promise<{ text: string; ocrUsed: boolean; ocrPageCount: number }> {
  // Read typed text page by page, so one typed page cannot hide scanned ones.
  const native: string[] = [];
  let pageCount = 0;
  try {
    const parsed = await pdfParse(pdfBuffer, {
      pagerender: async (page) => {
        const { items } = await page.getTextContent();
        let text = '';
        let lastY: number | undefined;
        for (const item of items) {
          const y = item.transform[5];
          text += lastY === undefined || lastY === y ? item.str : `\n${item.str}`;
          lastY = y;
        }
        native[page.pageIndex] = text;
        return text;
      },
    });
    pageCount = parsed.numpages;
  } catch (err) {
    if (!hasText(existingExtractedText)) throw err;
    return { text: existingExtractedText.trim(), ocrUsed: false, ocrPageCount: 0 };
  }
  if (pageCount > 0 && Array.from({ length: pageCount }, (_, i) => native[i]).every((t) => hasText(t))) {
    return { text: existingExtractedText.trim() || native.join('\n\n'), ocrUsed: false, ocrPageCount: 0 };
  }

  type PdfRenderer = (
    input: Buffer,
    options?: { scale?: number }
  ) => Promise<AsyncIterable<Buffer>>;

  const dynamicImport = new Function('specifier', 'return import(specifier)') as (
    specifier: string
  ) => Promise<{ pdf: PdfRenderer }>;
  const { pdf } = await dynamicImport('pdf-to-img');

  const document = await pdf(pdfBuffer, { scale: 2.0 });
  const size = Math.max(1, Math.min(4, os.availableParallelism() - 1));
  const { pages, total, ocrCount } = await ocrPages(document, native, () => createWorker(['san', 'hin', 'eng']), size);
  if (!pages.some(Boolean)) return { text: '', ocrUsed: ocrCount > 0, ocrPageCount: ocrCount };
  const text = Array.from({ length: total }, (_, i) => `[Page ${i + 1}]\n${pages[i] || '(no text found)'}`).join('\n\n');
  return { text, ocrUsed: ocrCount > 0, ocrPageCount: ocrCount };
}

/**
 * Analyzes an extracted book before compression/push to give the Founder instant
 * visibility into page volume, Sanskrit/Devanagari danda (।/॥) verse counts,
 * script mix, and verifiable citation markers.
 */
export function analyzeBookText(
  text: string,
  options?: { ocrUsed?: boolean; ocrPageCount?: number }
): BookAnalysis {
  const nfc = text.normalize('NFC');
  const charCount = nfc.length;
  const wordCount = nfc.trim() ? nfc.trim().split(/\s+/).length : 0;
  const estimatedPages =
    options?.ocrPageCount && options.ocrPageCount > 0
      ? options.ocrPageCount
      : Math.max(1, Math.ceil(wordCount / 300));

  const devanagariMatches = nfc.match(/[\u0900-\u097F]/g)?.length ?? 0;
  const latinMatches = nfc.match(/[A-Za-z]/g)?.length ?? 0;
  const verseMarkers = nfc.match(/[।॥]/g)?.length ?? 0;

  let detectedScript: BookAnalysis['detectedScript'] = 'latin';
  if (devanagariMatches > 0 && latinMatches > 0) {
    detectedScript = 'mixed_indic_latin';
  } else if (devanagariMatches > 0) {
    detectedScript = 'devanagari';
  }

  let suggestedLanguage: BookAnalysis['suggestedLanguage'] = 'en';
  if (devanagariMatches > latinMatches) {
    suggestedLanguage = verseMarkers > 0 ? 'sa' : 'hi';
  } else if (devanagariMatches > 0) {
    suggestedLanguage = 'hi';
  }

  return {
    charCount,
    wordCount,
    estimatedPages,
    devanagariVerseMarkers: verseMarkers,
    detectedScript,
    suggestedLanguage,
    ocrUsed: options?.ocrUsed ?? false,
    ocrPageCount: options?.ocrPageCount ?? 0,
    citationMeta: extractCitationMetadata(nfc),
  };
}