import { describe, expect, it } from 'vitest';
import {
  diagnoseMatraIssues,
  repairDevanagariMatras,
  repairShlokasDeterministic,
} from '../services/matraRepairAgent';

describe('VedaFlow Matra & OCR Repair Agent', () => {
  it('repairs inverted chhoti-i, detached matra spaces, split vowels/matras, duplicate matras, and broken dandas', () => {
    const broken =
      'िप्रय िकसान | कर्मण्येवाधिकारस्ते मा फल ेषु कदाचन | अानन्द और का ेमल क ीी कथाा म ें धर्म ः रक्षत ि ||';
    const before = diagnoseMatraIssues(broken);
    expect(before.totalIssues).toBeGreaterThan(5);

    const res = repairDevanagariMatras(broken);
    expect(res.changed).toBe(true);
    expect(res.repaired).toContain('प्रिय किसान');
    expect(res.repaired).toContain('फलेषु');
    expect(res.repaired).toContain('आनन्द');
    expect(res.repaired).toContain('कोमल की कथा');
    expect(res.repaired).toContain('धर्मः रक्षति');
    expect(res.repaired).toContain('।');
    expect(res.repaired).toContain('॥');
    expect(res.afterReport.totalIssues).toBe(0);
  });

  it('preserves clean Sanskrit shlokas untouched including valid final halant', () => {
    const clean = 'तत्सवितुर्वरेण्यं भर्गो देवस्य धीमहि। धियो यो नः प्रचोदयात्॥';
    const res = repairDevanagariMatras(clean);
    expect(res.repaired).toBe(clean);
    expect(res.afterReport.totalIssues).toBe(0);
  });

  it('batch-repairs shloka lists and reports diffs cleanly', () => {
    const list = [
      { verse: '1', sanskrit: 'सत्यम ेव जयत े ||' },
      { verse: '2', sanskrit: 'धर्मो रक्षति रक्षितः॥' },
    ];
    const out = repairShlokasDeterministic(list);
    expect(out.totalChanged).toBe(1);
    expect(out.shlokas[0].sanskrit).toBe('सत्यमेव जयते ॥');
    expect(out.shlokas[1].sanskrit).toBe('धर्मो रक्षति रक्षितः॥');
  });
});
