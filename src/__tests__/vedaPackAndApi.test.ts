import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { env } from '../config/env';
import { createFounderAdminApp } from '../server';
import { analyzeBookText } from '../services/bookAnalyzer';
import { compressToVedaPack, decodeSegment, decompressFromVedaPack } from '../services/vedaPackCodec';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-founder-test-'));

afterAll(() => {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});

describe('VedaPack v2 Unlimited-Page Lossless Engine & Book Analyzer', () => {
  it('compresses a 10,000-page multilingual corpus with >85% storage savings, Merkle Root proof, O(1) segment read, and 100% lossless recovery', async () => {
    const pages: string[] = [];
    for (let page = 1; page <= 10_000; page++) {
      pages.push(
        `=== Granth Khanda ${Math.ceil(page / 100)} | Page ${page} ===\n` +
          `संस्कृत मूल पाठ (पृष्ठ ${page}): सत्यमेव जयते नानृतं सत्येन पन्था विततो देवयानः॥\n` +
          `IAST (p. ${page}): satyameva jayate nānṛtaṁ satyena panthā vitato devayānaḥ.\n` +
          `Vyakhya: Prishtha ${page} par pramanik granth, bhashya aur itihasik sandarbh.\n`
      );
    }
    const book10kPages = pages.join('\n').normalize('NFC');
    const analysis = analyzeBookText(book10kPages);
    expect(analysis.devanagariVerseMarkers).toBe(10_000);
    expect(analysis.detectedScript).toBe('mixed_indic_latin');

    const packed = await compressToVedaPack(
      book10kPages,
      { title: '10,000-Page Corpus', language: 'sa', epistemologicalCategory: 'primary_scriptural_text' },
      { encrypt: true, secretKey: env.VEDAPACK_SECRET_KEY }
    );

    expect(packed.version).toBe(2);
    expect(packed.roundTripVerified).toBe(true);
    expect(packed.segmentCount).toBeGreaterThan(10);
    expect(packed.compressionSavingsPercent).toBeGreaterThan(85);

    const midText = await decodeSegment(packed.segments[Math.floor(packed.segmentCount / 2)], env.VEDAPACK_SECRET_KEY);
    expect(midText.length).toBe(packed.segments[Math.floor(packed.segmentCount / 2)].charCount);

    const decoded = await decompressFromVedaPack(packed.token, env.VEDAPACK_SECRET_KEY);
    expect(decoded.text).toBe(book10kPages);
    expect(decoded.merkleRoot).toBe(packed.merkleRoot);
  }, 30_000);

  it('fails closed if 1 byte of an encrypted VedaPack v2 segment is tampered with', async () => {
    const packed = await compressToVedaPack('धर्मो रक्षति रक्षितः॥', { title: 'Tamper Test' }, { encrypt: true, secretKey: env.VEDAPACK_SECRET_KEY });
    const seg = packed.segments[0];
    const tampered = { ...seg, token: seg.token.slice(0, -1) + (seg.token.at(-1) === 'A' ? 'B' : 'A') };
    await expect(decodeSegment(tampered, env.VEDAPACK_SECRET_KEY)).rejects.toThrow();
  });
});

describe('Founder Command Center v2 — All 10 Upgrades E2E', () => {
  const app = createFounderAdminApp({ dataDir: tmpDataDir });

  it('blocks unauthenticated requests with 401', async () => {
    const res = await request(app).get('/api/mail/inbox');
    expect(res.status).toBe(401);
  });

  it('verifies smart email triage/resolve/templates, Drive auto-sync scheduler, SHA-256 duplicate prevention, .vpack download/restore, audit log & CSV export', async () => {
    const agent = request.agent(app);

    const loginRes = await agent.post('/api/auth/login').send({
      email: env.FOUNDER_EMAIL,
      password: env.FOUNDER_PASSWORD,
    });
    expect(loginRes.status).toBe(200);

    // 1. Smart triage + templates + resolve ticket
    const inboxRes = await agent.get('/api/mail/inbox?category=report');
    expect(inboxRes.status).toBe(200);
    expect(inboxRes.body.emails[0].priority).toBe('P0-Urgent');

    const tplRes = await agent.get('/api/mail/templates');
    expect(tplRes.body.templates.length).toBeGreaterThanOrEqual(3);

    const resolveRes = await agent.post('/api/mail/resolve').send({
      emailId: inboxRes.body.emails[0].id,
      resolved: true,
    });
    expect(resolveRes.body.resolved).toBe(true);

    // 2. Drive Auto-Sync Scheduler run-now + duplicate prevention on 2nd run
    const run1 = await agent.post('/api/drive/scheduler/run-now');
    expect(run1.status).toBe(200);
    expect(run1.body.lastRunImported).toBe(1);
    expect(run1.body.lastRunSkippedDuplicates).toBe(0);

    const run2 = await agent.post('/api/drive/scheduler/run-now');
    expect(run2.body.lastRunImported).toBe(0);
    expect(run2.body.lastRunSkippedDuplicates).toBe(1);

    // 3. .vpack offline backup download & verified restore
    const listRes = await agent.get('/api/vedapack/list');
    const packId = listRes.body.packs[0].id;

    const dlRes = await agent.get(`/api/vedapack/${packId}/download`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.text.startsWith('VFPCK2M.')).toBe(true);

    const restoreRes = await agent.post('/api/vedapack/restore').send({ token: dlRes.text });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.restored).toBe(true);
    expect(restoreRes.body.integrityVerified).toBe(true);

    // 4. Main VedaFlow Health Telemetry + Audit Trail + Compliance CSV export
    const healthRes = await agent.get('/api/sync/main-health');
    expect(healthRes.status).toBe(200);
    expect(typeof healthRes.body.latencyMs).toBe('number');

    const auditRes = await agent.get('/api/audit/logs');
    expect(auditRes.body.logs.length).toBeGreaterThan(2);

    const csvRes = await agent.get('/api/audit/export.csv');
    expect(csvRes.status).toBe(200);
    expect(csvRes.text).toContain('merkle_root');
  });
});

describe('Admin hardening', () => {
  it('blocks cross-site writes, hides stack details, and exposes a verifiable audit chain', async () => {
    const app = createFounderAdminApp({ dataDir: tmpDataDir });
    const cross = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .send({ passcode: env.FOUNDER_PASSCODE });
    expect(cross.status).toBe(403);

    const agent = request.agent(app);
    const login = await agent.post('/api/auth/login').send({ passcode: env.FOUNDER_PASSCODE });
    expect(login.status).toBe(200);
    expect(String(login.headers['set-cookie'])).toContain('SameSite=Strict');
    expect(login.headers['content-security-policy']).toContain("frame-ancestors 'none'");

    expect((await agent.get('/api/vedapack/not-a-pack/download')).status).toBe(400);
    const chain = await agent.get('/api/audit/verify');
    expect(chain.body.valid).toBe(true);
  });

  it('protects and serves read-only local migration export snapshot', async () => {
    const app = createFounderAdminApp({ dataDir: tmpDataDir });
    expect((await request(app).get('/api/local-migration/export')).status).toBe(401);

    const agent = request.agent(app);
    const login = await agent.post('/api/auth/login').send({ passcode: env.FOUNDER_PASSCODE });
    expect(login.status).toBe(200);

    const exp = await agent.get('/api/local-migration/export');
    expect(exp.status).toBe(200);
    expect(exp.body.format).toBe('vedaflow-founder-vault-migration-v1');
    expect(Array.isArray(exp.body.packs)).toBe(true);
    expect(Array.isArray(exp.body.auditLog)).toBe(true);
  });
});
