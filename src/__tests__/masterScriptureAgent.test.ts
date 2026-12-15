import { describe, expect, it } from 'vitest';
import {
  devanagariToAsciiDigits,
  detectScriptureMetadata,
  extractNumericVerseNumber,
  runMasterScriptureAgent,
  sanitizePdfBoilerplate,
} from '../services/masterScriptureAgent';

describe('VedaFlow Master Scripture Agent (v25)', () => {
  it('converts Hindi/Devanagari numerals to clean math digits and extracts verse numbers', () => {
    expect(devanagariToAsciiDigits('अध्याय २, श्लोक ४७')).toBe('अध्याय 2, श्लोक 47');
    expect(extractNumericVerseNumber('कर्मण्येवाधिकारस्ते मा फलेषु कदाचन॥ २.४७ ॥', '', 1)).toEqual({
      verse: '2.47',
      convertedFromHindi: true,
    });
    expect(extractNumericVerseNumber('रघुकुल रीति सदा चली आई। दोहा २', '', 1)).toEqual({
      verse: '2',
      convertedFromHindi: true,
    });
  });

  it('accurately detects Awadhi Ramcharitmanas vs Sanskrit Gita/Yajurveda metadata', () => {
    const awadhi = detectScriptureMetadata('रघुकुल रीति सदा चली आई। प्रान जाई पर बचन न जाई॥');
    expect(awadhi.bhasha).toContain('अवधी');
    expect(awadhi.granth).toContain('श्रीरामचरितमानस');
    expect(awadhi.chhanda).toContain('चौपाई');

    const gita = detectScriptureMetadata('कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥');
    expect(gita.bhasha).toContain('संस्कृत');
    expect(gita.granth).toContain('श्रीमद्भगवद्गीता');
  });

  it('produces exact 4-part Main-App-ready structure with unique UIDs', async () => {
    const out = await runMasterScriptureAgent({
      bookId: 'ramcharitmanas',
      bookTitle: 'श्रीरामचरितमानस',
      shlokas: [
        { verse: '२', sanskrit: 'रघुकुल र ीति सदा चल ी आई | प्रान जाई पर बचन न जाई ||' },
      ],
      useOpenSourceAgent: false,
    });

    const item = out.shlokas[0];
    expect(item.masterVerified).toBe(true);
    expect(item.verse).toBe('2');
    expect(item.uid).toBe('vf_ramcharitmanas_2_0001');
    expect(item.parts.part1_pureText).toContain('रघुकुल रीति सदा चली आई।');
    expect(item.parts.part3_meta.bhasha).toContain('अवधी');
    expect(item.parts.part4_number.verse).toBe('2');
    expect(out.report.numericConvertedCount).toBe(1);
  });

  it('strips author names, publication/copyright lines, URLs, prices, and drops pure junk pages', async () => {
    const dirty = [
      'लेखक: पं. रामशरण शर्मा',
      'गीता प्रेस गोरखपुर • सर्वाधिकार सुरक्षित © 2024',
      'ISBN: 978-81-293-0001-0 | मूल्य: ₹50 | www.example.com',
      '[Page 12]',
      'रघुकुल रीति सदा चली आई। प्रान जाई पर बचन न जाई॥ २ ॥',
    ].join('\n');

    const cleaned = sanitizePdfBoilerplate(dirty);
    expect(cleaned.authorRemoved).toBe(1);
    expect(cleaned.publicationRemoved).toBe(2);
    expect(cleaned.junkRemoved).toBe(1);
    expect(cleaned.isEntirelyJunk).toBe(false);
    expect(cleaned.cleaned).toBe('रघुकुल रीति सदा चली आई। प्रान जाई पर बचन न जाई॥ २ ॥');

    const out = await runMasterScriptureAgent({
      bookId: 'ramcharitmanas',
      bookTitle: 'श्रीरामचरितमानस',
      shlokas: [
        { verse: '1', sanskrit: 'विषय-सूची\nगीता प्रेस गोरखपुर\nCopyright © 2025 All Rights Reserved' },
        { verse: '२', sanskrit: dirty },
      ],
      useOpenSourceAgent: false,
    });

    expect(out.report.junkEntriesDropped).toBe(1);
    expect(out.shlokas).toHaveLength(1);
    expect(out.shlokas[0].sanskrit).toBe('रघुकुल रीति सदा चली आई। प्रान जाई पर बचन न जाई॥ २ ॥');
    expect(out.shlokas[0].verse).toBe('2');
  });
});
