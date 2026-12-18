import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { requirePermission, resolveActorContext } from '../middleware/rbac';
import type { MasterAiProviderPreference } from '../services/masterAiAssist';
import type { GoogleWorkspaceService } from '../services/googleWorkspaceService';
import { MainAppAlignedPipelineService } from '../services/mainAppAlignedPipeline';
import type { VaultStore } from '../services/vaultStore';
import type { SourceAuthenticityClass } from '../services/verificationState';

const runSchema = z.object({
  sourceType: z.enum(['google_drive', 'direct_upload', 'direct_text']).default('direct_text'),
  driveFileId: z.string().max(120).optional(),
  internalSourceName: z.string().max(240).optional(),
  rawText: z.string().optional(),
  declaredEditionTitle: z.string().max(200).optional(),
  declaredPublisher: z.string().max(200).optional(),
  declaredPublicationYear: z.string().max(40).optional(),
  declaredCitationEvidence: z.string().max(400).optional(),
  sourceClass: z.enum(['A', 'B', 'C', 'D', 'E', 'F', 'G']).optional(),
  preferredAiProvider: z.enum(['auto', 'groq', 'openai', 'disabled']).default('auto'),
});

const verifySchema = z.object({
  passageId: z.string().max(80).optional(),
  requestedStatus: z.enum(['GREEN', 'ORANGE', 'YELLOW', 'RED']),
  sourceClass: z.enum(['A', 'B', 'C', 'D', 'E', 'F', 'G']).optional(),
  editionTitle: z.string().max(200).optional(),
  publisher: z.string().max(200).optional(),
  publicationYear: z.string().max(40).optional(),
  printedEditionPageLabel: z.string().max(60).optional(),
  citationEvidence: z.string().max(500).optional(),
  contradictoryEvidence: z.string().max(500).optional(),
  variantNote: z.string().max(500).optional(),
  clearOcrFlagsAfterManualCheck: z.boolean().optional(),
  reason: z.string().min(3).max(500),
});

export function createMainAlignedRouter(
  googleService: GoogleWorkspaceService,
  auditStore: VaultStore,
  dataDir?: string,
): { router: Router; pipeline: MainAppAlignedPipelineService } {
  const router = Router();
  const pipeline = new MainAppAlignedPipelineService(dataDir);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 80 * 1024 * 1024, files: 1 } });

  router.get('/status', requirePermission('read_audit_and_metrics'), (_req: Request, res: Response) => {
    res.json({ ok: true, status: pipeline.getStatus() });
  });

  router.get('/sessions', requirePermission('read_audit_and_metrics'), (_req: Request, res: Response) => {
    res.json({ ok: true, sessions: pipeline.listSessions() });
  });

  router.get('/sessions/:id', requirePermission('read_audit_and_metrics'), (req: Request, res: Response) => {
    const s = pipeline.getSession(req.params.id);
    if (!s) {
      res.status(404).json({ ok: false, error: 'Session not found' });
      return;
    }
    res.json({ ok: true, session: s });
  });

  router.get('/sync-operations', requirePermission('read_audit_and_metrics'), (_req: Request, res: Response) => {
    res.json({ ok: true, operations: pipeline.listSyncOperations() });
  });

  // Collect full book (all pages/passages) -> Minor Agent 1 -> Minor Agent 2 -> Existing OpenAI/Groq -> Master Agent
  router.post('/run', requirePermission('ingest_documents'), upload.single('file'), async (req: Request, res: Response) => {
    try {
      const parsed = runSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid pipeline request' });
        return;
      }

      const actor = resolveActorContext(req);
      let rawText = parsed.data.rawText ?? '';
      let rawFileBuffer: Buffer | undefined;
      let sourceName = parsed.data.internalSourceName || 'direct-input.txt';
      let sourceType = parsed.data.sourceType;
      let driveFileId = parsed.data.driveFileId?.trim();

      if (driveFileId) {
        sourceType = 'google_drive';
        const pulled = await googleService.downloadAndExtractDriveFile(driveFileId);
        sourceName = pulled.name;
        rawText = pulled.text;
      } else if (req.file && req.file.buffer) {
        sourceType = 'direct_upload';
        sourceName = req.file.originalname;
        rawFileBuffer = req.file.buffer;
        rawText = await googleService.extractTextFromBuffer(req.file.buffer, req.file.originalname, req.file.mimetype);
      }

      if (!rawText.trim()) {
        res.status(400).json({ ok: false, error: 'Provide a Google Drive file, file upload, or text input.' });
        return;
      }

      const session = await pipeline.runThreeAgentCollection({
        sourceType,
        internalSourceName: sourceName,
        internalDriveFileId: driveFileId,
        rawText,
        rawFileBuffer,
        declaredEditionTitle: parsed.data.declaredEditionTitle,
        declaredPublisher: parsed.data.declaredPublisher,
        declaredPublicationYear: parsed.data.declaredPublicationYear,
        declaredCitationEvidence: parsed.data.declaredCitationEvidence,
        sourceClass: parsed.data.sourceClass as SourceAuthenticityClass | undefined,
        preferredAiProvider: parsed.data.preferredAiProvider as MasterAiProviderPreference,
      });

      auditStore.appendAudit(
        'MAIN_ALIGNED_PIPELINE_RUN',
        actor.userId,
        `Session ${session.sessionId} r${session.revision} (${session.passages.length} passages, ${session.reconciliationReport.totalPdfPages} pages, initialStatus=${session.mainAppCard.shloka.verificationStatus})`,
      );
      res.json({ ok: true, session });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // Centralized Verification Status Transition endpoint (blocks unauthorized / evidence-less GREEN)
  router.post('/sessions/:id/verify-status', requirePermission('verify_scripture_refs'), (req: Request, res: Response) => {
    const parsed = verifySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid verification payload' });
      return;
    }
    try {
      const actor = resolveActorContext(req);
      const session = pipeline.verifySessionPassage({
        sessionId: req.params.id,
        ...parsed.data,
        sourceClass: parsed.data.sourceClass as SourceAuthenticityClass | undefined,
        actor: actor.userId,
        actorRole: actor.role,
      });
      auditStore.appendAudit(
        'VERIFICATION_STATUS_TRANSITION',
        actor.userId,
        `Session ${session.sessionId} -> ${parsed.data.requestedStatus} (role=${actor.role}, reason=${parsed.data.reason})`,
      );
      res.json({ ok: true, session });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // Founder Final Approve -> Centralized Publishing Gate -> Durable R2-then-D1 Sync (or honest APPROVED_PENDING_SYNC)
  router.post('/sessions/:id/approve', requirePermission('publish_passages'), async (req: Request, res: Response) => {
    try {
      const actor = resolveActorContext(req);
      // Reject direct raw status/approval manipulation outside controlled verificationUpgrade schema
      if (req.body?.approvalStatus || req.body?.edits?.verificationStatus || req.body?.edits?.approval_status) {
        res.status(400).json({
          ok: false,
          error: 'Direct manipulation of approvalStatus or verificationStatus is forbidden. Use verificationUpgrade with evidence.',
        });
        return;
      }

      let verificationUpgrade:
        | {
            requestedStatus: 'GREEN' | 'ORANGE' | 'YELLOW' | 'RED';
            sourceClass?: SourceAuthenticityClass;
            editionTitle?: string;
            publisher?: string;
            publicationYear?: string;
            printedEditionPageLabel?: string;
            citationEvidence?: string;
            variantNote?: string;
            clearOcrFlagsAfterManualCheck?: boolean;
            reason: string;
          }
        | undefined;

      if (req.body?.verificationUpgrade) {
        const vp = verifySchema.safeParse(req.body.verificationUpgrade);
        if (!vp.success) {
          res.status(400).json({ ok: false, error: vp.error.issues[0]?.message || 'Invalid verificationUpgrade payload' });
          return;
        }
        verificationUpgrade = {
          ...vp.data,
          sourceClass: vp.data.sourceClass as SourceAuthenticityClass | undefined,
        };
      }

      const session = await pipeline.approveAndSyncToCloudflare({
        sessionId: req.params.id,
        actor: actor.userId,
        actorRole: actor.role,
        verificationUpgrade,
      });

      auditStore.appendAudit(
        'FOUNDER_APPROVED_MAIN_SYNC',
        actor.userId,
        `Approved ${session.sessionId} -> status=${session.status} (env=${session.cloudSyncResult?.environment}, d1=${session.cloudSyncResult?.d1Result.succeededCount}/${session.cloudSyncResult?.d1Result.statementCount}, r2=${session.cloudSyncResult?.r2Result.verifiedCount}/${session.cloudSyncResult?.r2Result.expectedCount})`,
      );
      res.json({ ok: true, session });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // Safe Recovery Retry for PARTIAL_SYNC / SYNC_FAILED / APPROVED_PENDING_SYNC
  router.post('/sessions/:id/retry-sync', requirePermission('publish_passages'), async (req: Request, res: Response) => {
    try {
      const actor = resolveActorContext(req);
      const session = await pipeline.retrySyncOperation({
        sessionId: req.params.id,
        actor: actor.userId,
        actorRole: actor.role,
      });
      auditStore.appendAudit(
        'SYNC_RETRY_EXECUTED',
        actor.userId,
        `Retry sync ${session.sessionId} -> status=${session.status} (${session.cloudSyncResult?.reconciliation.status})`,
      );
      res.json({ ok: true, session });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // Founder Deny -> Send back to Minor Agents & Master Agent
  router.post('/sessions/:id/deny', requirePermission('approve_passages'), async (req: Request, res: Response) => {
    try {
      const actor = resolveActorContext(req);
      const reason = String(req.body?.reason ?? '').trim();
      if (!reason) {
        res.status(400).json({ ok: false, error: 'Deny reason is required so agents can re-check accurately.' });
        return;
      }
      const preferredAiProvider =
        req.body?.preferredAiProvider === 'groq' ||
        req.body?.preferredAiProvider === 'openai' ||
        req.body?.preferredAiProvider === 'disabled'
          ? (req.body.preferredAiProvider as MasterAiProviderPreference)
          : undefined;

      const session = await pipeline.denyAndRecheck({
        sessionId: req.params.id,
        reason,
        actor: actor.userId,
        preferredAiProvider,
      });
      auditStore.appendAudit(
        'FOUNDER_DENIED_RECHECK_LOOP',
        actor.userId,
        `Denied ${session.sessionId} -> rechecked to r${session.revision}`,
      );
      res.json({ ok: true, session });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  return { router, pipeline };
}
