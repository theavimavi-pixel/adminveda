import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  validateCloudflareD1Response,
  type D1BatchExecutionReport,
  type D1StatementSpec,
  type R2UploadVerificationResult,
} from '../services/cloudflareEdgeSync';
import {
  buildStateKeyRing,
  decryptJsonEnvelope,
  encryptJsonEnvelope,
  readEncryptedStateFile,
  writeEncryptedStateFile,
} from '../services/encryptedFileStore';
import {
  MainAppAlignedPipelineService,
  type SyncTransportAdapter,
} from '../services/mainAppAlignedPipeline';
import { evaluatePublishingGate } from '../services/publishingGate';
import {
  VerificationIntegrityError,
  computeInitialAutomatedStatus,
  transitionVerificationStatus,
} from '../services/verificationState';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v31-remediation-'));
const KEY_K1 = crypto.randomBytes(32).toString('hex');
const KEY_K2 = crypto.randomBytes(32).toString('hex');

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('P0: Centralized Verification Status Integrity', () => {
  it('forbids automatic YELLOW -> GREEN upgrade and requires human reviewer + evidence + non-Class-G', () => {
    expect(computeInitialAutomatedStatus({ hasVariantConflict: false, hasExplicitContradiction: false })).toBe('YELLOW');
    expect(computeInitialAutomatedStatus({ hasVariantConflict: true, hasExplicitContradiction: false })).toBe('ORANGE');

    expect(() =>
      transitionVerificationStatus({
        targetId: 'p1',
        claimText: 'Gita 2.47',
        currentStatus: 'YELLOW',
        requestedStatus: 'GREEN',
        sourceClass: 'A',
        supportingEvidence: 'BORI Critical Edition Vol 1 p. 22',
        isHumanReviewer: false,
        actor: 'SYSTEM',
        actorRole: 'SYSTEM_PIPELINE',
        reason: 'Auto upgrade attempt',
      }),
    ).toThrow(VerificationIntegrityError);

    // Missing evidence cannot be marked RED
    expect(() =>
      transitionVerificationStatus({
        targetId: 'p1',
        claimText: 'Gita 2.47',
        currentStatus: 'YELLOW',
        requestedStatus: 'RED',
        sourceClass: 'B',
        contradictoryEvidence: '',
        isHumanReviewer: true,
        actor: 'admin@vedaflow.me',
        actorRole: 'ADMIN',
        reason: 'Missing evidence should not become RED',
      }),
    ).toThrow(/positive contradictory evidence/i);

    // Class G cannot become GREEN
    expect(() =>
      transitionVerificationStatus({
        targetId: 'p1',
        claimText: 'Gita 2.47',
        currentStatus: 'YELLOW',
        requestedStatus: 'GREEN',
        sourceClass: 'G',
        supportingEvidence: 'Random blog link',
        isHumanReviewer: true,
        actor: 'admin@vedaflow.me',
        actorRole: 'ADMIN',
        reason: 'Class G attempt',
      }),
    ).toThrow(/Class G/i);

    // Unauthorized role cannot upgrade to GREEN
    expect(() =>
      transitionVerificationStatus({
        targetId: 'p1',
        claimText: 'Gita 2.47',
        currentStatus: 'YELLOW',
        requestedStatus: 'GREEN',
        sourceClass: 'A',
        supportingEvidence: 'BORI Critical Edition p. 22',
        isHumanReviewer: true,
        actor: 'ocr@vedaflow.me',
        actorRole: 'OCR_REVIEWER',
        reason: 'Unauthorized upgrade',
      }),
    ).toThrow(/not authorized/i);

    // Valid human transition YELLOW -> GREEN creates immutable audit record
    const ok = transitionVerificationStatus({
      targetId: 'p1',
      claimText: 'Gita 2.47',
      currentStatus: 'YELLOW',
      requestedStatus: 'GREEN',
      sourceClass: 'A',
      supportingEvidence: 'BORI Critical Edition, Bhishma Parva, p. 22',
      hasUnresolvedOcrFlags: false,
      ocrConfidence: 0.96,
      isHumanReviewer: true,
      actor: 'founder@vedaflow.me',
      actorRole: 'SUPER_ADMIN',
      reason: 'Verified verbatim against BORI print',
    });
    expect(ok.fromStatus).toBe('YELLOW');
    expect(ok.toStatus).toBe('GREEN');
    expect(ok.transitionId).toMatch(/^vtr_/);
  });
});

describe('P0: Centralized Publishing Gate & Fabricated Metadata Rejection', () => {
  it('blocks fabricated placeholders, YELLOW/RED records, missing page reference, and missing citation evidence', () => {
    const blocked = evaluatePublishingGate({
      sourceId: 'src_1',
      sourceSha256: 'a'.repeat(64),
      scriptureTitle: 'Bhagavad Gita',
      editionTitle: 'प्रमाणित शास्त्र संस्करण', // fabricated placeholder
      editionPublisher: { value: 'VedaFlow Verified Archive', provenance: 'user_supplied_unverified' },
      divisionPath: 'Adhyaya 2',
      verseNumber: '2.47',
      originalText: 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन॥',
      physicalPdfPageIndex: 0, // invalid
      printedEditionPageLabel: { value: null, provenance: 'missing' },
      citationEvidence: '',
      sourceClass: 'B',
      verificationStatus: 'YELLOW',
      hasVariantRepresentation: false,
      hasHumanReview: true,
      reviewerId: 'founder@vedaflow.me',
      reviewerRole: 'SUPER_ADMIN',
      hasUnresolvedMandatoryIssues: false,
      hasDuplicateConflict: false,
      hasHindiOrEnglishMeaning: true,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reasons.length).toBeGreaterThanOrEqual(4);
  });
});

describe('P0: Cloudflare API Response Validation & Durable R2-then-D1 Sync Recovery', () => {
  it('rejects HTTP 200 Cloudflare D1 payloads that contain success=false or statement errors', () => {
    expect(() =>
      validateCloudflareD1Response({ success: false, errors: [{ code: 7500, message: 'SQLITE_CONSTRAINT' }] }, 'stmt_1'),
    ).toThrow(/success=false/i);

    expect(() =>
      validateCloudflareD1Response({ success: true, errors: [], result: [{ success: false, error: 'no such table' }] }, 'stmt_2'),
    ).toThrow(/statement #1 failed/i);

    const ok = validateCloudflareD1Response(
      { success: true, errors: [], result: [{ success: true, meta: { changes: 1, rows_read: 2, rows_written: 1 } }] },
      'stmt_ok',
    );
    expect(ok.success).toBe(true);
    expect(ok.changes).toBe(1);
  });

  it('handles R2 failure before D1, R2-success + D1-failure (PARTIAL_SYNC), safe retry without duplicate R2 upload, and idempotent NO-OP on second sync', async () => {
    let failR2 = false;
    let failD1 = true;
    const r2UploadLog: string[] = [];
    let d1Executions = 0;

    const mockTransport: SyncTransportAdapter = {
      isConfigured: () => true,
      masterKeyHex: KEY_K1,
      async uploadAndVerifyR2(r2Key, packet, expectedSha256): Promise<R2UploadVerificationResult> {
        if (failR2) throw new Error('Simulated R2 outage');
        r2UploadLog.push(r2Key);
        return {
          executed: true,
          r2Key,
          expectedBytes: packet.length,
          verifiedBytes: packet.length,
          sha256: expectedSha256,
          etag: '"mock-etag"',
          existsVerified: true,
        };
      },
      async executeD1Batch(statements: D1StatementSpec[]): Promise<D1BatchExecutionReport> {
        d1Executions++;
        if (failD1) {
          return {
            executed: true,
            httpCalls: 2,
            statementCount: statements.length,
            succeededCount: 1,
            failedCount: 1,
            totalChanges: 1,
            totalRowsRead: 1,
            totalRowsWritten: 1,
            statements: [
              { name: statements[0].name, success: true, changes: 1, rowsRead: 1, rowsWritten: 1 },
              { name: statements[1].name, success: false, changes: 0, rowsRead: 0, rowsWritten: 0, error: 'Simulated D1 timeout' },
            ],
          };
        }
        return {
          executed: true,
          httpCalls: statements.length,
          statementCount: statements.length,
          succeededCount: statements.length,
          failedCount: 0,
          totalChanges: statements.length,
          totalRowsRead: statements.length,
          totalRowsWritten: statements.length,
          statements: statements.map((s) => ({ name: s.name, success: true, changes: 1, rowsRead: 1, rowsWritten: 1 })),
        };
      },
    };

    const svc = new MainAppAlignedPipelineService(path.join(tmpDir, 'durable-sync'), mockTransport);

    // Multi-page full book ingestion (3 pages, page 2 empty, 2 valid passages)
    const session = await svc.runThreeAgentCollection({
      sourceType: 'direct_text',
      internalSourceName: 'full_book.pdf',
      rawText: [
        'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥ 2.47 ॥',
        '',
        'जटाटवीगलज्जलप्रवाहपावितस्थले गलेऽवलम्ब्य लम्बितां भुजङ्गतुङ्गमालिकाम्॥ 1 ॥',
      ].join('\n---PAGE---\n'),
      preferredAiProvider: 'disabled',
    });

    // P1: Full-book processing must extract BOTH passages (not just blocks[0]!)
    expect(session.passages).toHaveLength(2);
    expect(session.reconciliationReport.totalPdfPages).toBe(3);
    expect(session.reconciliationReport.skippedPages).toEqual([2]);
    expect(session.passages[0].physicalPdfPageIndex).toBe(1);
    expect(session.passages[1].physicalPdfPageIndex).toBe(3);

    // Attempt 1: R2 fails -> SYNC_FAILED with 0 D1 calls!
    failR2 = true;
    const r2Failed = await svc.approveAndSyncToCloudflare({
      sessionId: session.sessionId,
      actor: 'founder@vedaflow.me',
      actorRole: 'SUPER_ADMIN',
      verificationUpgrade: {
        requestedStatus: 'GREEN',
        sourceClass: 'B',
        editionTitle: 'BORI Critical Edition',
        publisher: 'Bhandarkar Oriental Research Institute',
        citationEvidence: 'BORI Critical Edition Vol 1, verified manually',
        clearOcrFlagsAfterManualCheck: true,
        reason: 'Manual verification passed',
      },
    });
    expect(r2Failed.status).toBe('SYNC_FAILED');
    expect(d1Executions).toBe(0);

    // Attempt 2: R2 succeeds, D1 fails -> PARTIAL_SYNC (verified R2 objects recorded!)
    failR2 = false;
    failD1 = true;
    const partial = await svc.retrySyncOperation({
      sessionId: session.sessionId,
      actor: 'founder@vedaflow.me',
      actorRole: 'SUPER_ADMIN',
    });
    expect(partial.status).toBe('PARTIAL_SYNC');
    expect(partial.archiveManifest.originalArchiveVerifiedInR2).toBe(true);
    const uploadsAfterPartial = r2UploadLog.length;
    expect(uploadsAfterPartial).toBeGreaterThanOrEqual(2);

    // Attempt 3: Retry after D1 recovers -> skips already-verified R2 uploads and finishes APPROVED_SYNCED!
    failD1 = false;
    const synced = await svc.retrySyncOperation({
      sessionId: session.sessionId,
      actor: 'founder@vedaflow.me',
      actorRole: 'SUPER_ADMIN',
    });
    expect(synced.status).toBe('APPROVED_SYNCED');
    expect(r2UploadLog.length).toBe(uploadsAfterPartial); // Zero duplicate R2 re-uploads!
    expect(synced.cloudSyncResult?.corpusEpochBumped).toBe(true);
    const epochAfterFirst = synced.lastCorpusVersion;

    // Attempt 4: Identical re-sync -> NO-OP (0 D1 writes, 0 R2 uploads, NO corpus epoch bump!)
    const d1BeforeNoop = d1Executions;
    const noop = await svc.retrySyncOperation({
      sessionId: session.sessionId,
      actor: 'founder@vedaflow.me',
      actorRole: 'SUPER_ADMIN',
    });
    expect(noop.cloudSyncResult?.reconciliation.status).toBe('NO_OP_IDENTICAL');
    expect(noop.cloudSyncResult?.corpusEpochBumped).toBe(false);
    expect(noop.lastCorpusVersion).toBe(epochAfterFirst);
    expect(d1Executions).toBe(d1BeforeNoop);
  });
});

describe('P1: AES-256-GCM Encrypted Local State, Key Rotation & Tamper Detection', () => {
  it('encrypts state files at rest, supports k1->k2 key rotation, and fails closed on wrong key or tampering', () => {
    const ringV1 = buildStateKeyRing({ activeKeyId: 'k1', keys: { k1: KEY_K1 } });
    const ringV2 = buildStateKeyRing({ activeKeyId: 'k2', keys: { k1: KEY_K1, k2: KEY_K2 } });
    const wrongRing = buildStateKeyRing({ activeKeyId: 'k1', keys: { k1: KEY_K2 } });

    const testFile = path.join(tmpDir, 'secret-state.json');
    const payload = { secretPassage: 'सत्यमेव जयते', reviewer: 'founder@vedaflow.me' };

    writeEncryptedStateFile(testFile, payload, ringV1);
    const rawDisk = fs.readFileSync(testFile, 'utf8');
    // Plaintext must NEVER appear on disk
    expect(rawDisk.startsWith('VFENC1:k1:')).toBe(true);
    expect(rawDisk).not.toContain('सत्यमेव जयते');
    expect(rawDisk).not.toContain('founder@vedaflow.me');

    // Rotated keyring reads k1 envelope seamlessly
    const readV2 = readEncryptedStateFile<typeof payload>(testFile, ringV2);
    expect(readV2?.encrypted).toBe(true);
    expect(readV2?.data).toEqual(payload);

    // Wrong key fails closed
    expect(() => readEncryptedStateFile(testFile, wrongRing)).toThrow(/decryption failed/i);

    // Tampered ciphertext fails closed
    const tampered = rawDisk.slice(0, -1) + (rawDisk.at(-1) === 'A' ? 'B' : 'A');
    expect(() => decryptJsonEnvelope(tampered, testFile, ringV1)).toThrow(/decryption failed/i);

    // Re-encrypt under k2
    const envK2 = encryptJsonEnvelope(payload, testFile, ringV2);
    expect(envK2.startsWith('VFENC1:k2:')).toBe(true);
    expect(decryptJsonEnvelope(envK2, testFile, ringV2).data).toEqual(payload);
  });
});
