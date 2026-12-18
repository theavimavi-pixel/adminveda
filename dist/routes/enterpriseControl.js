"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createEnterpriseControlRouter = createEnterpriseControlRouter;
const express_1 = require("express");
const zod_1 = require("zod");
const env_1 = require("../config/env");
const rbac_1 = require("../middleware/rbac");
const enterpriseStore_1 = require("../services/enterpriseStore");
const ingestSchema = zod_1.z.object({
    sourceChannel: zod_1.z.enum(['GOOGLE_DRIVE', 'DIRECT_PDF', 'IMAGE_UPLOAD', 'SCAN', 'MEDIA']).default('DIRECT_PDF'),
    internalFilename: zod_1.z.string().min(1).max(240),
    declaredEditionName: zod_1.z.string().max(180).optional(),
    documentType: zod_1.z.enum(['TEXT_PDF', 'SCANNED_PDF', 'IMAGE_SET', 'MANUSCRIPT', 'DIGITAL_TEXT']).default('SCANNED_PDF'),
    pages: zod_1.z
        .array(zod_1.z.object({
        pageNumber: zod_1.z.number().int().positive(),
        rawText: zod_1.z.string(),
        sourceImageRef: zod_1.z.string().optional(),
        ocrConfidence: zod_1.z.number().min(0).max(1).optional(),
    }))
        .min(1)
        .max(500),
});
const correctionSchema = zod_1.z.object({
    correctedText: zod_1.z.string().optional(),
    scriptureName: zod_1.z.string().max(200).optional(),
    editionName: zod_1.z.string().max(200).optional(),
    hindiShortSummary: zod_1.z.string().max(2000).optional(),
    englishShortSummary: zod_1.z.string().max(2000).optional(),
    traditionalAuthorOrSpeaker: zod_1.z.string().max(200).optional(),
    reason: zod_1.z.string().min(3).max(500),
});
const approvalSchema = zod_1.z.object({
    decisions: zod_1.z
        .array(zod_1.z.object({
        fieldPath: zod_1.z.string().min(1).max(120),
        decision: zod_1.z.enum(['PENDING', 'APPROVED', 'REJECTED', 'RETURNED_FOR_CORRECTION', 'HOLD_SCHOLAR']),
        note: zod_1.z.string().max(500).optional(),
    }))
        .min(1),
});
const mediaCreateSchema = zod_1.z.object({
    mediaType: zod_1.z.enum(['IMAGE', 'VIDEO']),
    mimeType: zod_1.z.string().min(3).max(80),
    byteSize: zod_1.z.number().int().positive(),
    contentHashOrSeed: zod_1.z.string().min(4).max(500),
    caption: zod_1.z.string().min(1).max(300),
    language: zod_1.z.string().max(40).default('hi-en'),
    rightsStatus: zod_1.z.enum(['VERIFIED_OWNED', 'LICENSED', 'PUBLIC_DOMAIN', 'PENDING_CHECK', 'RESTRICTED']),
});
function createEnterpriseControlRouter(auditStore, dataDir) {
    const router = (0, express_1.Router)();
    const enterpriseStore = new enterpriseStore_1.EnterpriseControlStore(dataDir, env_1.env.ENTERPRISE_AI_BUDGET_ENABLED);
    router.get('/telemetry', (0, rbac_1.requirePermission)('read_audit_and_metrics'), (_req, res) => {
        res.json({ ok: true, telemetry: enterpriseStore.getTelemetry() });
    });
    router.get('/roles', (0, rbac_1.requirePermission)('read_audit_and_metrics'), (req, res) => {
        const actor = (0, rbac_1.resolveActorContext)(req);
        res.json({
            ok: true,
            currentActor: actor,
            roles: rbac_1.ALL_ADMIN_ROLES.map((role) => ({
                role,
                permissions: Array.from(rbac_1.ROLE_PERMISSIONS[role]),
            })),
        });
    });
    router.get('/agents', (0, rbac_1.requirePermission)('read_audit_and_metrics'), (_req, res) => {
        res.json({
            ok: true,
            agents: enterpriseStore.getAgentStatuses(),
            jobs: enterpriseStore.listJobs(),
        });
    });
    router.post('/agents/:agentName/control', (0, rbac_1.requirePermission)('control_agents'), (req, res) => {
        const agentName = String(req.params.agentName || '').toUpperCase();
        if (!['AGENT_1_OCR', 'AGENT_2_ANALYSIS', 'ADMIN_MASTER'].includes(agentName)) {
            res.status(400).json({ ok: false, error: 'Invalid agentName' });
            return;
        }
        const action = String(req.body?.action || '').toLowerCase();
        if (action !== 'pause' && action !== 'resume') {
            res.status(400).json({ ok: false, error: 'action must be "pause" or "resume"' });
            return;
        }
        const actor = (0, rbac_1.resolveActorContext)(req);
        const updated = enterpriseStore.setAgentPaused(agentName, action === 'pause');
        auditStore.appendAudit('ENTERPRISE_AGENT_CONTROL', actor.userId, `${agentName} -> ${action.toUpperCase()} (role=${actor.role})`);
        res.json({ ok: true, agent: updated });
    });
    router.post('/jobs/:jobId/:action', (0, rbac_1.requirePermission)('control_agents'), (req, res) => {
        const action = String(req.params.action || '').toLowerCase();
        if (action !== 'retry' && action !== 'cancel' && action !== 'reprocess') {
            res.status(400).json({ ok: false, error: 'Invalid job action' });
            return;
        }
        try {
            const actor = (0, rbac_1.resolveActorContext)(req);
            const job = enterpriseStore.controlJob(req.params.jobId, action);
            auditStore.appendAudit('ENTERPRISE_JOB_CONTROL', actor.userId, `Job ${job.jobId} ${action} -> ${job.state}`);
            res.json({ ok: true, job });
        }
        catch (err) {
            res.status(404).json({ ok: false, error: err.message });
        }
    });
    // Document Library & Three-Agent Ingestion Pipeline
    router.get('/documents', (0, rbac_1.requirePermission)('read_audit_and_metrics'), (_req, res) => {
        res.json({ ok: true, documents: enterpriseStore.listDocuments() });
    });
    router.post('/documents/ingest', (0, rbac_1.requirePermission)('ingest_documents'), (req, res) => {
        const parsed = ingestSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid ingestion payload' });
            return;
        }
        try {
            const actor = (0, rbac_1.resolveActorContext)(req);
            const result = enterpriseStore.ingestDocumentPipeline({
                ...parsed.data,
                internalUploader: actor.userId,
            });
            auditStore.appendAudit('ENTERPRISE_DOCUMENT_INGESTED', actor.userId, `Document ${result.document.documentId} (${result.document.pageCount} pages, ${result.passages.length} passages, deduped=${result.deduplicated})`);
            res.json({ ok: true, ...result });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    // Knowledge Explorer & Passages
    router.get('/passages', (0, rbac_1.requirePermission)('read_audit_and_metrics'), (req, res) => {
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
    router.get('/passages/:id', (0, rbac_1.requirePermission)('read_audit_and_metrics'), (req, res) => {
        const view = enterpriseStore.getPassageWithSplitView(req.params.id);
        if (!view) {
            res.status(404).json({ ok: false, error: 'Passage not found' });
            return;
        }
        res.json({ ok: true, ...view });
    });
    router.post('/passages/:id/correct', (0, rbac_1.requirePermission)('edit_ocr_corrections'), (req, res) => {
        const parsed = correctionSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid correction payload' });
            return;
        }
        try {
            const actor = (0, rbac_1.resolveActorContext)(req);
            const passage = enterpriseStore.applyVersionedCorrection({
                canonicalPassageId: req.params.id,
                ...parsed.data,
                actor: actor.userId,
            });
            auditStore.appendAudit('PASSAGE_VERSION_CORRECTED', actor.userId, `${passage.canonicalPassageId} -> v${passage.currentVersion} (${parsed.data.reason})`);
            res.json({ ok: true, passage });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/passages/:id/approve', (0, rbac_1.requirePermission)('approve_passages'), (req, res) => {
        const parsed = approvalSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid approval payload' });
            return;
        }
        try {
            const actor = (0, rbac_1.resolveActorContext)(req);
            const passage = enterpriseStore.applyFieldApprovals({
                canonicalPassageId: req.params.id,
                decisions: parsed.data.decisions,
                actor: actor.userId,
            });
            auditStore.appendAudit('PASSAGE_FIELD_APPROVAL', actor.userId, `${passage.canonicalPassageId} v${passage.currentVersion} -> ${passage.publicationState} (${parsed.data.decisions.length} field decisions)`);
            res.json({ ok: true, passage });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/passages/:id/publish', (0, rbac_1.requirePermission)('publish_passages'), (req, res) => {
        try {
            const actor = (0, rbac_1.resolveActorContext)(req);
            const idempotencyKey = typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined;
            const out = enterpriseStore.publishApprovedPassage({
                canonicalPassageId: req.params.id,
                idempotencyKey,
                actor: actor.userId,
            });
            auditStore.appendAudit('PASSAGE_PUBLISHED_SYNCED', actor.userId, `${req.params.id} v${out.publishedRecord.contentVersion} epoch=${out.publishedRecord.contentEpoch} deduped=${out.duplicateSkipped}`);
            res.json({ ok: true, ...out });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/passages/:id/revoke', (0, rbac_1.requirePermission)('revoke_passages'), (req, res) => {
        try {
            const actor = (0, rbac_1.resolveActorContext)(req);
            const reason = String(req.body?.reason ?? '').trim();
            const secondApprover = String(req.body?.secondApprover ?? '').trim();
            if (env_1.env.ENTERPRISE_SECOND_APPROVER_REQUIRED) {
                (0, rbac_1.assertTwoPersonApproval)(actor.userId, secondApprover);
            }
            const out = enterpriseStore.revokePublishedPassage({
                canonicalPassageId: req.params.id,
                reason,
                actor: actor.userId,
                secondApprover: secondApprover || 'single-admin-override',
            });
            auditStore.appendAudit('PASSAGE_REVOKED', actor.userId, `Revoked ${req.params.id} (secondApprover=${secondApprover}, epoch=${out.contentEpoch}): ${reason}`);
            res.json({ ok: true, ...out });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.get('/outbox', (0, rbac_1.requirePermission)('read_audit_and_metrics'), (_req, res) => {
        res.json({ ok: true, contentEpoch: enterpriseStore.getContentEpoch(), outbox: enterpriseStore.listOutbox() });
    });
    // Search & Debugging Console
    router.post('/search/debug', (0, rbac_1.requirePermission)('read_audit_and_metrics'), (req, res) => {
        const query = String(req.body?.query ?? '').trim();
        if (!query) {
            res.status(400).json({ ok: false, error: 'query is required' });
            return;
        }
        const result = enterpriseStore.simulateMainAppSearch(query);
        res.json({ ok: true, debug: result });
    });
    // Media Management Center
    router.get('/media', (0, rbac_1.requirePermission)('read_audit_and_metrics'), (_req, res) => {
        res.json({ ok: true, media: enterpriseStore.listMedia() });
    });
    router.post('/media', (0, rbac_1.requirePermission)('manage_media'), (req, res) => {
        const parsed = mediaCreateSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid media payload' });
            return;
        }
        try {
            const actor = (0, rbac_1.resolveActorContext)(req);
            const out = enterpriseStore.registerMediaAsset(parsed.data);
            auditStore.appendAudit('MEDIA_REGISTERED', actor.userId, `Media ${out.asset.mediaId} (${out.asset.mediaType}, rights=${out.asset.rightsStatus}, dup=${out.duplicate})`);
            res.json({ ok: true, ...out });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/media/:mediaId/link', (0, rbac_1.requirePermission)('manage_media'), (req, res) => {
        const schema = zod_1.z.object({
            targetType: zod_1.z.enum(['SCRIPTURE', 'PASSAGE', 'STORY', 'CHARACTER']),
            targetId: zod_1.z.string().min(1).max(160),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: 'Valid targetType and targetId are required' });
            return;
        }
        try {
            const actor = (0, rbac_1.resolveActorContext)(req);
            const asset = enterpriseStore.linkMediaToEntity({
                mediaId: req.params.mediaId,
                targetType: parsed.data.targetType,
                targetId: parsed.data.targetId,
                linkedBy: actor.userId,
            });
            auditStore.appendAudit('MEDIA_LINKED', actor.userId, `${asset.mediaId} -> ${parsed.data.targetType}:${parsed.data.targetId}`);
            res.json({ ok: true, asset });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/media/:mediaId/approve', (0, rbac_1.requirePermission)('approve_media'), (req, res) => {
        const decision = String(req.body?.decision ?? '').toUpperCase();
        if (decision !== 'APPROVED' && decision !== 'REJECTED' && decision !== 'REVOKED') {
            res.status(400).json({ ok: false, error: 'decision must be APPROVED, REJECTED, or REVOKED' });
            return;
        }
        try {
            const actor = (0, rbac_1.resolveActorContext)(req);
            const asset = enterpriseStore.approveMediaAsset({
                mediaId: req.params.mediaId,
                decision,
                actor: actor.userId,
            });
            auditStore.appendAudit('MEDIA_APPROVAL', actor.userId, `${asset.mediaId} -> ${decision}`);
            res.json({ ok: true, asset });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    return { router, enterpriseStore };
}
