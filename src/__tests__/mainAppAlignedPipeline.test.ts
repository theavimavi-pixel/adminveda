import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { env } from '../config/env';
import { createFounderAdminApp } from '../server';
import {
  MainAppAlignedPipelineService,
  buildIdempotentMainAppD1Statements,
} from '../services/mainAppAlignedPipeline';
import { getMasterAiStatus } from '../services/masterAiAssist';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v31-aligned-'));

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('VedaFlow Admin v3.1 — Main-App Aligned Pipeline with Strict Non-AI Gates', () => {
  it('preserves existing Groq and OpenAI configuration slots untouched', () => {
    const status = getMasterAiStatus();
    expect(['auto', 'groq', 'openai', 'disabled']).toContain(status.providerPreference);
    expect(status.groqModels.length).toBeGreaterThan(0);
    expect(status.openaiModels.length).toBeGreaterThan(0);
  });

  it('starts automated extraction as YELLOW (never auto-GREEN), removes fabricated defaults, supports Deny loop, and separates sandbox APPROVED_PENDING_SYNC from live APPROVED_SYNCED', async () => {
    const svc = new MainAppAlignedPipelineService(path.join(tmpDir, 'svc'));

    const session = await svc.runThreeAgentCollection({
      sourceType: 'google_drive',
      internalSourceName: 'private_drive_scan_stotra.pdf',
      rawText: 'जटाटवीगलज्जलप्रवाहपावितस्थले गलेऽवलम्ब्य लम्बितां भुजङ्गतुङ्गमालिकाम्॥ 1 ॥',
      preferredAiProvider: 'disabled',
    });

    // P0: Never auto-GREEN and never fabricated publisher/page/edition
    expect(session.status).toBe('AWAITING_FOUNDER_APPROVAL');
    expect(session.mainAppCard.shloka.verificationStatus).toBe('YELLOW');
    expect(session.mainAppCard.publisher.value).toBeNull();
    expect(session.mainAppCard.printedEditionPageLabel.value).toBeNull();
    expect(session.mainAppCard.editionTitle.value).toBeNull();
    expect(JSON.stringify(session.mainAppCard)).not.toContain('VedaFlow Verified Archive');
    expect(JSON.stringify(session.mainAppCard)).not.toContain('private_drive_scan_stotra.pdf');

    // P0: Publishing Gate blocks YELLOW without evidence & edition
    await expect(
      svc.approveAndSyncToCloudflare({
        sessionId: session.sessionId,
        actor: env.FOUNDER_EMAIL,
        actorRole: 'SUPER_ADMIN',
      }),
    ).rejects.toThrow(/Publishing Gate blocked/i);

    // Founder DENY -> loops back cleanly
    const revised = await svc.denyAndRecheck({
      sessionId: session.sessionId,
      reason: 'Verify speaker and context details again',
      actor: env.FOUNDER_EMAIL,
    });
    expect(revised.revision).toBe(2);
    expect(revised.denialHistory).toHaveLength(1);

    // Explicit human verification with real edition + evidence -> local sandbox marks APPROVED_PENDING_SYNC (NOT APPROVED_SYNCED!)
    const approved = await svc.approveAndSyncToCloudflare({
      sessionId: revised.sessionId,
      actor: env.FOUNDER_EMAIL,
      actorRole: 'SUPER_ADMIN',
      verificationUpgrade: {
        requestedStatus: 'GREEN',
        sourceClass: 'B',
        editionTitle: 'Traditional Shaiva Recension',
        publisher: 'Chaukhamba Sanskrit Sansthan',
        printedEditionPageLabel: '14',
        citationEvidence: 'Chaukhamba Stotra Ratnakara, p. 14',
        clearOcrFlagsAfterManualCheck: true,
        reason: 'Verified against physical printed edition page 14',
      },
    });

    expect(approved.status).toBe('APPROVED_PENDING_SYNC');
    expect(approved.cloudSyncResult?.environment).toBe('local_sandbox_not_connected');
    expect(approved.cloudSyncResult?.completedAt).toBeNull();
    expect(approved.cloudSyncResult?.d1Result.executed).toBe(false);
    expect(approved.cloudSyncResult?.r2Result.executed).toBe(false);

    // Verify parameterized D1 statements use stable canonical answer IDs (no `_v2` revision bloat) and bound params
    const stmts = buildIdempotentMainAppD1Statements({
      session: approved,
      passagesToSync: approved.passages,
      actor: env.FOUNDER_EMAIL,
      actorRole: 'SUPER_ADMIN',
      chunkByPassageId: new Map([[approved.mainAppCard.passageId, { r2Key: 'books/test/chunk-0001.vc1', indexInChunk: 0, encryptedBytes: 256 }]]),
      blindHashByPassageId: new Map([[approved.mainAppCard.passageId, 'abc123']]),
      shouldBumpCorpusEpoch: true,
      corpusVersion: 'v31-test',
    });
    expect(stmts.every((s) => Array.isArray(s.params))).toBe(true);
    expect(stmts.some((s) => s.sql.includes('INSERT OR REPLACE'))).toBe(false);
    expect(stmts.some((s) => s.name.endsWith('_ans_bilingual'))).toBe(true);
    expect(stmts.some((s) => s.sql.includes('corpus_meta'))).toBe(true);
  });

  it('blocks unauthorized role publishing and direct status tampering via HTTP API', async () => {
    const app = createFounderAdminApp({ dataDir: path.join(tmpDir, 'http') });
    expect((await request(app).get('/api/main-aligned/status')).status).toBe(401);

    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ passcode: env.FOUNDER_PASSCODE }).expect(200);

    const runRes = await agent.post('/api/main-aligned/run').send({
      sourceType: 'direct_text',
      rawText: 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥ 2.47 ॥',
      preferredAiProvider: 'disabled',
    });
    expect(runRes.status).toBe(200);
    const sid = runRes.body.session.sessionId;

    // OCR_REVIEWER cannot publish -> 403
    const forbidden = await agent
      .post(`/api/main-aligned/sessions/${sid}/approve`)
      .set('x-admin-role', 'OCR_REVIEWER')
      .send({});
    expect(forbidden.status).toBe(403);

    // Direct status manipulation rejected -> 400
    const tamper = await agent
      .post(`/api/main-aligned/sessions/${sid}/approve`)
      .send({ approvalStatus: 'published' });
    expect(tamper.status).toBe(400);
  });
});
