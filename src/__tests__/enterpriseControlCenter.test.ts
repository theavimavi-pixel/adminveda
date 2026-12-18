import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { env } from '../config/env';
import { createFounderAdminApp } from '../server';
import {
  BudgetGateError,
  assertEnterpriseAiBudgetAllowed,
  runAdminMasterCrossVerification,
  runAgent1OcrExtraction,
  runAgent2ScriptureAnalysis,
} from '../services/enterpriseAgents';
import { EnterpriseControlStore } from '../services/enterpriseStore';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-enterprise-v28-'));

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('VedaFlow Enterprise Three-Agent Pipeline & Control Center (v28)', () => {
  it('Agent 1 preserves exact Sanskrit originalExtractedText, detects missing/duplicate pages, and flags OCR errors without silent mutation', () => {
    const rawDirty = 'िप्रय िकसान | कर्मण्येवाधिकारस्ते मा फल ेषु कदाचन ||';
    const cleanText = 'जटाटवीगलज्जलप्रवाहपावितस्थले गलेऽवलम्ब्य लम्बितां भुजङ्गतुङ्गमालिकाम्॥';

    const pkg = runAgent1OcrExtraction({
      documentId: 'doc_test_1',
      jobId: 'job_test_1',
      documentType: 'SCANNED_PDF',
      pages: [
        { pageNumber: 1, rawText: rawDirty },
        // page 2 intentionally missing
        { pageNumber: 3, rawText: cleanText },
        { pageNumber: 4, rawText: cleanText }, // duplicate of page 3
      ],
    });

    expect(pkg.missingPages).toEqual([2]);
    expect(pkg.duplicatePages).toHaveLength(1);
    expect(pkg.duplicatePages[0].pageNumber).toBe(4);
    expect(pkg.duplicatePages[0].duplicateOfPage).toBe(3);

    // Original extracted text must NEVER be silently mutated by Agent 1
    expect(pkg.blocks[0].originalExtractedText).toBe(rawDirty);
    expect(pkg.blocks[0].approvedCorrectedText).toBeNull();
    expect(pkg.blocks[0].sanskritFlags).toContain('MATRA_UNCERTAIN');
    expect(pkg.status).toBe('PARTIAL_WITH_FLAGS');
  });

  it('Agent 2 identifies scripture from content (never PDF filename), separates commentary, and labels practical lessons as INTERPRETATION', () => {
    const extraction = runAgent1OcrExtraction({
      documentId: 'doc_test_2',
      jobId: 'job_test_2',
      pages: [
        {
          pageNumber: 1,
          rawText:
            'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥ 2.47 ॥\n\n' +
            'भाष्य: यह निष्काम कर्मयोग का प्रसिद्ध श्लोक है।',
        },
      ],
    });

    const knowledgeList = runAgent2ScriptureAnalysis({
      extraction,
      internalSourceFilename: 'shiv_puran_wrong_filename.pdf',
      declaredEditionName: 'BORI Critical Edition',
    });

    expect(knowledgeList).toHaveLength(1);
    const k = knowledgeList[0];
    expect(k.scriptureIdentity.scriptureName).toContain('श्रीमद्भगवद्गीता');
    expect(k.uncertaintyFlags).toContain('FILENAME_CONTRADICTS_CONTENT_IGNORED');
    expect(k.textLayer.commentarySeparated).toContain('भाष्य');
    expect(k.practicalLessons.length).toBeGreaterThan(0);
    expect(k.practicalLessons[0].classification).toBe('INTERPRETATION');
  });

  it('Admin Master Agent detects cross-edition textual variants (ORANGE), never marks uncertain documents GREEN, and blocks AI self-approval', () => {
    const extraction = runAgent1OcrExtraction({
      documentId: 'doc_test_3',
      jobId: 'job_test_3',
      pages: [
        {
          pageNumber: 1,
          rawText: 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥ 2.47 ॥',
        },
      ],
    });
    const k = runAgent2ScriptureAnalysis({
      extraction,
      declaredEditionName: 'Traditional Recension B',
    })[0];

    const report = runAdminMasterCrossVerification({
      extraction,
      knowledge: k,
      versionNumber: 1,
      existingCorpus: [
        {
          canonicalPassageId: 'vf_gita_existing_ed_a',
          scriptureId: 'bhagavad-gita',
          editionName: 'BORI Critical Edition',
          verseOrPassageNumber: '2.47',
          originalText: 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गस्त्वकर्मणि॥ 2.47 ॥',
        },
      ],
    });

    expect(report.requiresHumanApproval).toBe(true);
    expect(report.variantConflicts.length).toBeGreaterThan(0);
    expect(report.overallStatus).toBe('ORANGE');
  });

  it('Enforces default-disabled AI budget gate and forbids paid fallback', () => {
    expect(() =>
      assertEnterpriseAiBudgetAllowed({ aiServicesEnabled: false, maxExternalCallsPerJob: 5, allowPaidFallback: false }, 0),
    ).toThrow(BudgetGateError);
    expect(() =>
      assertEnterpriseAiBudgetAllowed({ aiServicesEnabled: true, maxExternalCallsPerJob: 2, allowPaidFallback: false }, 2),
    ).toThrow(/Paid fallback is strictly prohibited/i);
  });

  it('Prevents shiv tandav stotr kisne bola from ever falling back to Bhagavad Gita 2.47 and returns Ravana once verified & published', () => {
    const store = new EnterpriseControlStore(path.join(tmpDir, 'store-search'), false);

    // Ingest, approve, and publish ONLY Bhagavad Gita 2.47
    const gitaRes = store.ingestDocumentPipeline({
      sourceChannel: 'DIRECT_PDF',
      internalFilename: 'secret_uploader_gita_copy.pdf',
      internalUploader: 'founder-private-id',
      declaredEditionName: 'BORI Critical Edition',
      pages: [
        {
          pageNumber: 1,
          rawText: 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥ 2.47 ॥',
        },
      ],
    });
    const gitaId = gitaRes.passages[0].canonicalPassageId;

    // Unapproved passage cannot be published or searched
    expect(() => store.publishApprovedPassage({ canonicalPassageId: gitaId, actor: 'founder' })).toThrow(/Explicit human approval/i);
    expect(store.simulateMainAppSearch('कर्मण्येवाधिकारस्ते').matched).toBe(false);

    // Approve selected fields ONLY (exclude practicalLessons[0])
    store.applyFieldApprovals({
      canonicalPassageId: gitaId,
      actor: 'founder',
      decisions: [
        { fieldPath: 'textLayer.originalText', decision: 'APPROVED' },
        { fieldPath: 'scriptureIdentity', decision: 'APPROVED' },
        { fieldPath: 'summaries.hindi', decision: 'APPROVED' },
        { fieldPath: 'summaries.english', decision: 'APPROVED' },
      ],
    });

    const pubGita = store.publishApprovedPassage({ canonicalPassageId: gitaId, actor: 'founder' });
    expect(pubGita.publishedRecord.practicalLessons).toBeUndefined();
    // Strictly verify zero internal filename / uploader leak in Main App contract
    const pubJson = JSON.stringify(pubGita.publishedRecord);
    expect(pubJson).not.toContain('secret_uploader_gita_copy.pdf');
    expect(pubJson).not.toContain('founder-private-id');

    // Regression check: querying "shiv tandav stotr kisne bola" MUST NOT return Bhagavad Gita 2.47!
    const missCheck = store.simulateMainAppSearch('shiv tandav stotr kisne bola');
    expect(missCheck.matched).toBe(false);
    expect(missCheck.verificationStatus).toBe('YELLOW');
    expect(missCheck.retrievedPassages).toHaveLength(0);

    // Now ingest, approve, and publish Shiv Tandav Stotra
    const shivRes = store.ingestDocumentPipeline({
      sourceChannel: 'GOOGLE_DRIVE',
      internalFilename: 'drive_scan_stotra_09.pdf',
      internalUploader: 'founder-private-id',
      declaredEditionName: 'Traditional Shaiva Recension',
      pages: [
        {
          pageNumber: 1,
          rawText: 'जटाटवीगलज्जलप्रवाहपावितस्थले गलेऽवलम्ब्य लम्बितां भुजङ्गतुङ्गमालिकाम्॥ 1 ॥',
        },
      ],
    });
    const shivId = shivRes.passages[0].canonicalPassageId;
    store.applyFieldApprovals({
      canonicalPassageId: shivId,
      actor: 'founder',
      decisions: [
        { fieldPath: 'textLayer.originalText', decision: 'APPROVED' },
        { fieldPath: 'scriptureIdentity', decision: 'APPROVED' },
        { fieldPath: 'summaries.hindi', decision: 'APPROVED' },
        { fieldPath: 'summaries.english', decision: 'APPROVED' },
        { fieldPath: 'context', decision: 'APPROVED' },
      ],
    });
    const pubShiv = store.publishApprovedPassage({ canonicalPassageId: shivId, actor: 'founder' });
    expect(pubShiv.duplicateSkipped).toBe(false);
    // Idempotent duplicate publish is skipped cleanly
    const pubShivDup = store.publishApprovedPassage({ canonicalPassageId: shivId, actor: 'founder' });
    expect(pubShivDup.duplicateSkipped).toBe(true);

    const hitCheck = store.simulateMainAppSearch('shiv tandav stotr kisne bola');
    expect(hitCheck.matched).toBe(true);
    expect(hitCheck.intentDetected).toBe('AUTHORSHIP_ATTRIBUTION');
    expect(hitCheck.retrievedPassages[0].scriptureName).toContain('शिव ताण्डव स्तोत्र');
    expect(hitCheck.retrievedPassages[0].traditionalAuthorOrSpeaker).toContain('Ravana');

    // Revocation immediately removes passage from Main App retrieval and invalidates cache
    store.revokePublishedPassage({
      canonicalPassageId: shivId,
      reason: 'Edition verification update',
      actor: 'admin-a',
      secondApprover: 'admin-b',
    });
    expect(store.simulateMainAppSearch('shiv tandav stotr kisne bola').matched).toBe(false);
  });

  it('Enforces RBAC permissions, media rights gating, versioned corrections, and resumable job checkpoints via HTTP API', async () => {
    const app = createFounderAdminApp({ dataDir: path.join(tmpDir, 'http-api') });
    const agent = request.agent(app);

    const login = await agent.post('/api/auth/login').send({ passcode: env.FOUNDER_PASSCODE });
    expect(login.status).toBe(200);

    // Ingest via API
    const ing = await agent.post('/api/enterprise/documents/ingest').send({
      sourceChannel: 'DIRECT_PDF',
      internalFilename: 'test_book.pdf',
      declaredEditionName: 'Critical Ed 1',
      pages: [
        { pageNumber: 1, rawText: 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥ 2.47 ॥' },
      ],
    });
    expect(ing.status).toBe(200);
    const passageId = ing.body.passages[0].canonicalPassageId;

    // OCR_REVIEWER can submit a versioned correction but CANNOT publish (403)
    const corr = await agent
      .post(`/api/enterprise/passages/${passageId}/correct`)
      .set('x-admin-role', 'OCR_REVIEWER')
      .send({ correctedText: 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥ 2.47 ॥', reason: 'Verified danda spacing against scan' });
    expect(corr.status).toBe(200);
    expect(corr.body.passage.currentVersion).toBe(2);

    const forbiddenPub = await agent
      .post(`/api/enterprise/passages/${passageId}/publish`)
      .set('x-admin-role', 'OCR_REVIEWER')
      .send({});
    expect(forbiddenPub.status).toBe(403);

    // Media pipeline: deduplication + rights enforcement (RESTRICTED cannot be approved)
    const m1 = await agent.post('/api/enterprise/media').send({
      mediaType: 'IMAGE',
      mimeType: 'image/webp',
      byteSize: 42000,
      contentHashOrSeed: 'unique-shiva-art-v1',
      caption: 'Kailash illustration',
      language: 'hi-en',
      rightsStatus: 'RESTRICTED',
    });
    expect(m1.status).toBe(200);
    expect(m1.body.duplicate).toBe(false);
    expect(m1.body.asset.r2PublicKey).toBeNull();

    const mDup = await agent.post('/api/enterprise/media').send({
      mediaType: 'IMAGE',
      mimeType: 'image/webp',
      byteSize: 42000,
      contentHashOrSeed: 'unique-shiva-art-v1',
      caption: 'Duplicate upload',
      language: 'hi-en',
      rightsStatus: 'RESTRICTED',
    });
    expect(mDup.body.duplicate).toBe(true);

    const blockedApprove = await agent
      .post(`/api/enterprise/media/${m1.body.asset.mediaId}/approve`)
      .send({ decision: 'APPROVED' });
    expect(blockedApprove.status).toBe(400);

    // Resumable job recovery test
    const jobStore = new EnterpriseControlStore(path.join(tmpDir, 'jobs'), false);
    const failedJob = jobStore.createResumableJob({
      agentName: 'AGENT_1_OCR',
      totalPages: 120,
      simulateFailAtPage: 47,
    });
    expect(failedJob.state).toBe('FAILED');
    expect(failedJob.checkpoint.lastProcessedPage).toBe(46);

    const resumed = jobStore.controlJob(failedJob.jobId, 'retry');
    expect(resumed.state).toBe('COMPLETED');
    expect(resumed.checkpoint.lastProcessedPage).toBe(120);
  });
});
