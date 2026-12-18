import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import type { AgentName, FieldApprovalDecision } from '../contracts/vedaflow.v1';
import {
  ALL_ADMIN_ROLES,
  ROLE_PERMISSIONS,
  assertTwoPersonApproval,
  requirePermission,
  resolveActorContext,
} from '../middleware/rbac';
import { EnterpriseControlStore } from '../services/enterpriseStore';
import type { VaultStore } from '../services/vaultStore';

const ingestSchema = z.object({
  sourceChannel: z.enum(['GOOGLE_DRIVE', 'DIRECT_PDF', 'IMAGE_UPLOAD', 'SCAN', 'MEDIA']).default('DIRECT_PDF'),
  internalFilename: z.string().min(1).max(240),
  declaredEditionName: z.string().max(180).optional(),
  documentType: z.enum(['TEXT_PDF', 'SCANNED_PDF', 'IMAGE_SET', 'MANUSCRIPT', 'DIGITAL_TEXT']).default('SCANNED_PDF'),
  pages: z
    .array(
      z.object({
        pageNumber: z.number().int().positive(),
        rawText: z.string(),
        sourceImageRef: z.string().optional(),
        ocrConfidence: z.number().min(0).max(1).optional(),
      }),
    )
    .min(1)
    .max(500),
});

const correctionSchema = z.object({
  correctedText: z.string().optional(),
  scriptureName: z.string().max(200).optional(),
  editionName: z.string().max(200).optional(),
  hindiShortSummary: z.string().max(2000).optional(),
  englishShortSummary: z.string().max(2000).optional(),
  traditionalAuthorOrSpeaker: z.string().max(200).optional(),
  reason: z.string().min(3).max(500),
});

const approvalSchema = z.object({
  decisions: z
    .array(
      z.object({
        fieldPath: z.string().min(1).max(120),
        decision: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'RETURNED_FOR_CORRECTION', 'HOLD_SCHOLAR']),
        note: z.string().max(500).optional(),
      }),
    )
    .min(1),
});

const mediaCreateSchema = z.object({
  mediaType: z.enum(['IMAGE', 'VIDEO']),
  mimeType: z.string().min(3).max(80),
  byteSize: z.number().int().positive(),
  contentHashOrSeed: z.string().min(4).max(500),
  caption: z.string().min(1).max(300),
  language: z.string().max(40).default('hi-en'),
  rightsStatus: z.enum(['VERIFIED_OWNED', 'LICENSED', 'PUBLIC_DOMAIN', 'PENDING_CHECK', 'RESTRICTED']),
});

export function createEnterpriseControlRouter(
  auditStore: VaultStore,
  dataDir?: string,
): { router: Router; enterpriseStore: EnterpriseControlStore } {
  const router = Router();
  const enterpriseStore = new EnterpriseControlStore(dataDir, env.ENTERPRISE_AI_BUDGET_ENABLED);

  router.get('/telemetry', requirePermission('read_audit_and_metrics'), (_req: Request, res: Response) => {
    res.json({ ok: true, telemetry: enterpriseStore.getTelemetry() });
  });

  router.get('/roles', requirePermission('read_audit_and_metrics'), (req: Request, res: Response) => {
    const actor = resolveActorContext(req);
    res.json({
      ok: true,
      currentActor: actor,
      roles: ALL_ADMIN_ROLES.map((role) => ({
        role,
        permissions: Array.from(ROLE_PERMISSIONS[role]),
      })),
    });
  });

  router.get('/agents', requirePermission('read_audit_and_metrics'), (_req: Request, res: Response) => {
    res.json({
      ok: true,
      agents: enterpriseStore.getAgentStatuses(),
      jobs: enterpriseStore.listJobs(),
    });
  });

  router.post('/agents/:agentName/control', requirePermission('control_agents'), (req: Request, res: Response) => {
    const agentName = String(req.params.agentName || '').toUpperCase() as AgentName;
    if (!['AGENT_1_OCR', 'AGENT_2_ANALYSIS', 'ADMIN_MASTER'].includes(agentName)) {
      res.status(400).json({ ok: false, error: 'Invalid agentName' });
      return;
    }
    const action = String(req.body?.action || '').toLowerCase();
    if (action !== 'pause' && action !== 'resume') {
      res.status(400).json({ ok: false, error: 'action must be "pause" or "resume"' });
      return;
    }
    const actor = resolveActorContext(req);
    const updated = enterpriseStore.setAgentPaused(agentName, action === 'pause');
    auditStore.appendAudit('ENTERPRISE_AGENT_CONTROL', actor.userId, `${agentName} -> ${action.toUpperCase()} (role=${actor.role})`);
    res.json({ ok: true, agent: updated });
  });

  router.post('/jobs/:jobId/:action', requirePermission('control_agents'), (req: Request, res: Response) => {
    const action = String(req.params.action || '').toLowerCase();
    if (action !== 'retry' && action !== 'cancel' && action !== 'reprocess') {
      res.status(400).json({ ok: false, error: 'Invalid job action' });
      return;
    }
    try {
      const actor = resolveActorContext(req);
      const job = enterpriseStore.controlJob(req.params.jobId, action);
      auditStore.appendAudit('ENTERPRISE_JOB_CONTROL', actor.userId, `Job ${job.jobId} ${action} -> ${job.state}`);
      res.json({ ok: true, job });
    } catch (err) {
      res.status(404).json({ ok: false, error: (err as Error).message });
    }
  });

  // Document Library & Three-Agent Ingestion Pipeline
  router.get('/documents', requirePermission('read_audit_and_metrics'), (_req: Request, res: Response) => {
    res.json({ ok: true, documents: enterpriseStore.listDocuments() });
  });

  router.post('/documents/ingest', requirePermission('ingest_documents'), (req: Request, res: Response) => {
    const parsed = ingestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid ingestion payload' });
      return;
    }
    try {
      const actor = resolveActorContext(req);
      const result = enterpriseStore.ingestDocumentPipeline({
        ...parsed.data,
        internalUploader: actor.userId,
      });
      auditStore.appendAudit(
        'ENTERPRISE_DOCUMENT_INGESTED',
        actor.userId,
        `Document ${result.document.documentId} (${result.document.pageCount} pages, ${result.passages.length} passages, deduped=${result.deduplicated})`,
      );
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // Knowledge Explorer & Passages
  router.get('/passages', requirePermission('read_audit_and_metrics'), (req: Request, res: Response) => {
    const passages = enterpriseStore.listPassages({
      scripture: typeof req.query.scripture === 'string' ? req.query.scripture : undefined,
      edition: typeof req.query.edition === 'string' ? req.query.edition : undefined,
      language: typeof req.query.language === 'string' ? req.query.language : undefined,
      verificationStatus: typeof req.query.verificationStatus === 'string' ? req.query.verificationStatus : undefined,
      publicationState: typeof req.query.publicationState === 'string' ? req.query.publicationState : undefined,
      character: typeof req.query.character === 'string' ? req.query.character : undefined,
      query: typeof req.query.q === 'string' ? req.query.q : undefined,
    });
    res.json({ ok: true, passages });
  });

  router.get('/passages/:id', requirePermission('read_audit_and_metrics'), (req: Request, res: Response) => {
    const view = enterpriseStore.getPassageWithSplitView(req.params.id);
    if (!view) {
      res.status(404).json({ ok: false, error: 'Passage not found' });
      return;
    }
    res.json({ ok: true, ...view });
  });

  router.post('/passages/:id/correct', requirePermission('edit_ocr_corrections'), (req: Request, res: Response) => {
    const parsed = correctionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid correction payload' });
      return;
    }
    try {
      const actor = resolveActorContext(req);
      const passage = enterpriseStore.applyVersionedCorrection({
        canonicalPassageId: req.params.id,
        ...parsed.data,
        actor: actor.userId,
      });
      auditStore.appendAudit(
        'PASSAGE_VERSION_CORRECTED',
        actor.userId,
        `${passage.canonicalPassageId} -> v${passage.currentVersion} (${parsed.data.reason})`,
      );
      res.json({ ok: true, passage });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post('/passages/:id/approve', requirePermission('approve_passages'), (req: Request, res: Response) => {
    const parsed = approvalSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid approval payload' });
      return;
    }
    try {
      const actor = resolveActorContext(req);
      const passage = enterpriseStore.applyFieldApprovals({
        canonicalPassageId: req.params.id,
        decisions: parsed.data.decisions as Array<{ fieldPath: string; decision: FieldApprovalDecision; note?: string }>,
        actor: actor.userId,
      });
      auditStore.appendAudit(
        'PASSAGE_FIELD_APPROVAL',
        actor.userId,
        `${passage.canonicalPassageId} v${passage.currentVersion} -> ${passage.publicationState} (${parsed.data.decisions.length} field decisions)`,
      );
      res.json({ ok: true, passage });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post('/passages/:id/publish', requirePermission('publish_passages'), (req: Request, res: Response) => {
    try {
      const actor = resolveActorContext(req);
      const idempotencyKey = typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined;
      const out = enterpriseStore.publishApprovedPassage({
        canonicalPassageId: req.params.id,
        idempotencyKey,
        actor: actor.userId,
      });
      auditStore.appendAudit(
        'PASSAGE_PUBLISHED_SYNCED',
        actor.userId,
        `${req.params.id} v${out.publishedRecord.contentVersion} epoch=${out.publishedRecord.contentEpoch} deduped=${out.duplicateSkipped}`,
      );
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post('/passages/:id/revoke', requirePermission('revoke_passages'), (req: Request, res: Response) => {
    try {
      const actor = resolveActorContext(req);
      const reason = String(req.body?.reason ?? '').trim();
      const secondApprover = String(req.body?.secondApprover ?? '').trim();
      if (env.ENTERPRISE_SECOND_APPROVER_REQUIRED) {
        assertTwoPersonApproval(actor.userId, secondApprover);
      }
      const out = enterpriseStore.revokePublishedPassage({
        canonicalPassageId: req.params.id,
        reason,
        actor: actor.userId,
        secondApprover: secondApprover || 'single-admin-override',
      });
      auditStore.appendAudit(
        'PASSAGE_REVOKED',
        actor.userId,
        `Revoked ${req.params.id} (secondApprover=${secondApprover}, epoch=${out.contentEpoch}): ${reason}`,
      );
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  router.get('/outbox', requirePermission('read_audit_and_metrics'), (_req: Request, res: Response) => {
    res.json({ ok: true, contentEpoch: enterpriseStore.getContentEpoch(), outbox: enterpriseStore.listOutbox() });
  });

  // Search & Debugging Console
  router.post('/search/debug', requirePermission('read_audit_and_metrics'), (req: Request, res: Response) => {
    const query = String(req.body?.query ?? '').trim();
    if (!query) {
      res.status(400).json({ ok: false, error: 'query is required' });
      return;
    }
    const result = enterpriseStore.simulateMainAppSearch(query);
    res.json({ ok: true, debug: result });
  });

  // Media Management Center
  router.get('/media', requirePermission('read_audit_and_metrics'), (_req: Request, res: Response) => {
    res.json({ ok: true, media: enterpriseStore.listMedia() });
  });

  router.post('/media', requirePermission('manage_media'), (req: Request, res: Response) => {
    const parsed = mediaCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid media payload' });
      return;
    }
    try {
      const actor = resolveActorContext(req);
      const out = enterpriseStore.registerMediaAsset(parsed.data);
      auditStore.appendAudit(
        'MEDIA_REGISTERED',
        actor.userId,
        `Media ${out.asset.mediaId} (${out.asset.mediaType}, rights=${out.asset.rightsStatus}, dup=${out.duplicate})`,
      );
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post('/media/:mediaId/link', requirePermission('manage_media'), (req: Request, res: Response) => {
    const schema = z.object({
      targetType: z.enum(['SCRIPTURE', 'PASSAGE', 'STORY', 'CHARACTER']),
      targetId: z.string().min(1).max(160),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Valid targetType and targetId are required' });
      return;
    }
    try {
      const actor = resolveActorContext(req);
      const asset = enterpriseStore.linkMediaToEntity({
        mediaId: req.params.mediaId,
        targetType: parsed.data.targetType,
        targetId: parsed.data.targetId,
        linkedBy: actor.userId,
      });
      auditStore.appendAudit('MEDIA_LINKED', actor.userId, `${asset.mediaId} -> ${parsed.data.targetType}:${parsed.data.targetId}`);
      res.json({ ok: true, asset });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post('/media/:mediaId/approve', requirePermission('approve_media'), (req: Request, res: Response) => {
    const decision = String(req.body?.decision ?? '').toUpperCase();
    if (decision !== 'APPROVED' && decision !== 'REJECTED' && decision !== 'REVOKED') {
      res.status(400).json({ ok: false, error: 'decision must be APPROVED, REJECTED, or REVOKED' });
      return;
    }
    try {
      const actor = resolveActorContext(req);
      const asset = enterpriseStore.approveMediaAsset({
        mediaId: req.params.mediaId,
        decision,
        actor: actor.userId,
      });
      auditStore.appendAudit('MEDIA_APPROVAL', actor.userId, `${asset.mediaId} -> ${decision}`);
      res.json({ ok: true, asset });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  return { router, enterpriseStore };
}
