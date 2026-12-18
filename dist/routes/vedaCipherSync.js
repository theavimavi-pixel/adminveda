"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createVedaCipherSyncRouter = createVedaCipherSyncRouter;
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const zod_1 = require("zod");
const env_1 = require("../config/env");
const vedaCipher_1 = require("../services/vedaCipher");
const cloudflareEdgeSync_1 = require("../services/cloudflareEdgeSync");
const matraRepairAgent_1 = require("../services/matraRepairAgent");
const openSourceAgent_1 = require("../services/openSourceAgent");
const masterScriptureAgent_1 = require("../services/masterScriptureAgent");
const shlokaItemSchema = zod_1.z
    .object({
    verse: zod_1.z.string().optional(),
    chapter: zod_1.z.union([zod_1.z.number(), zod_1.z.string()]).optional(),
    sanskrit: zod_1.z.string().optional(),
    hindi: zod_1.z.string().optional(),
    hinglish: zod_1.z.string().optional(),
    english: zod_1.z.string().optional(),
    bhasha: zod_1.z.string().optional(),
    chhanda: zod_1.z.string().optional(),
    shaili: zod_1.z.string().optional(),
})
    .passthrough();
const pushBookSchema = zod_1.z.object({
    bookId: zod_1.z.string().min(1).max(120),
    title: zod_1.z.string().min(1).max(200),
    language: zod_1.z.string().max(60).optional(),
    chunkSize: zod_1.z.number().int().min(1).max(200).optional(),
    dryRun: zod_1.z.boolean().optional(),
    shlokas: zod_1.z.array(shlokaItemSchema).min(1),
});
function summarizeShlokaDiagnostics(shlokas) {
    let totalIssues = 0;
    let affectedShlokas = 0;
    const totals = {
        brokenChhotiI: 0,
        detachedMatraSpaces: 0,
        splitVowelsOrMatras: 0,
        duplicateMatras: 0,
        nuktaOrderErrors: 0,
        brokenDandas: 0,
        replacementChars: 0,
        suspiciousMixedLatin: 0,
    };
    const perShlokaIssues = [];
    for (const s of shlokas) {
        const d = (0, matraRepairAgent_1.diagnoseMatraIssues)(String(s.sanskrit ?? ''));
        perShlokaIssues.push(d.totalIssues);
        if (d.totalIssues > 0) {
            affectedShlokas++;
            totalIssues += d.totalIssues;
            totals.brokenChhotiI += d.brokenChhotiI;
            totals.detachedMatraSpaces += d.detachedMatraSpaces;
            totals.splitVowelsOrMatras += d.splitVowelsOrMatras;
            totals.duplicateMatras += d.duplicateMatras;
            totals.nuktaOrderErrors += d.nuktaOrderErrors;
            totals.brokenDandas += d.brokenDandas;
            totals.replacementChars += d.replacementChars;
            totals.suspiciousMixedLatin += d.suspiciousMixedLatin;
        }
    }
    return { totalIssues, affectedShlokas, breakdown: totals, perShlokaIssues };
}
function createVedaCipherSyncRouter(googleService, store) {
    const router = (0, express_1.Router)();
    const bookPreviewUpload = (0, multer_1.default)({
        storage: multer_1.default.memoryStorage(),
        limits: { fileSize: 80 * 1024 * 1024, files: 1 },
    });
    const deityUpload = (0, multer_1.default)({
        storage: multer_1.default.memoryStorage(),
        limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    });
    router.get('/status', (_req, res) => {
        res.json({
            ok: true,
            edge: (0, cloudflareEdgeSync_1.getCloudflareEdgeStatus)(),
            matraAgent: {
                deterministicReady: true,
            },
            openSourceAgent: (0, openSourceAgent_1.getOpenSourceAgentStatus)(),
            masterAgent: { ready: true, partsCount: 4, collaboratesWith: ['instant_matra_agent', 'open_source_agent'] },
        });
    });
    router.post('/test-roundtrip', (req, res) => {
        try {
            const sampleText = typeof req.body?.text === 'string' && req.body.text.trim()
                ? req.body.text
                : 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन। मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥';
            const key = env_1.env.VEDA_MASTER_KEY.trim();
            const indexKey = env_1.env.VEDA_INDEX_KEY.trim();
            if (!/^[0-9a-fA-F]{64}$/.test(key)) {
                res.status(400).json({ ok: false, error: 'VEDA_MASTER_KEY (64-char hex) is not configured.' });
                return;
            }
            const payload = { sampleText, ts: new Date().toISOString() };
            const rawBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
            const encrypted = (0, vedaCipher_1.encryptChunk)(payload, key, env_1.env.VEDA_ACTIVE_KEY_ID || 'k1');
            const decrypted = (0, vedaCipher_1.decryptChunk)(encrypted, {
                [env_1.env.VEDA_ACTIVE_KEY_ID || 'k1']: key,
            });
            const exactMatch = JSON.stringify(payload) === JSON.stringify(decrypted);
            const blindIndex = indexKey.length >= 16 ? (0, vedaCipher_1.makeBlindIndex)(sampleText, indexKey) : null;
            res.json({
                ok: exactMatch,
                rawBytes,
                encryptedBytes: encrypted.length,
                exactMatch,
                blindIndexPreview: blindIndex ? `${blindIndex.slice(0, 24)}...` : null,
            });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    // ==================== 2-STEP PRE-SYNC REVIEW & CONFIRMATION GATE ====================
    router.post('/preview-drive/:fileId', async (req, res) => {
        try {
            const fileId = String(req.params.fileId || '').trim();
            if (!/^[A-Za-z0-9_-]{5,100}$/.test(fileId)) {
                res.status(400).json({ ok: false, error: 'Invalid Google Drive fileId' });
                return;
            }
            const { name, text } = await googleService.downloadAndExtractDriveFile(fileId);
            const shlokas = (0, vedaCipher_1.splitBookTextToShlokas)(text);
            if (shlokas.length === 0) {
                res.status(400).json({ ok: false, error: `No extractable text found in "${name}"` });
                return;
            }
            const cleanTitle = (typeof req.body?.title === 'string' && req.body.title.trim()) ||
                name.replace(/\.[^.]+$/, '');
            const bookId = (typeof req.body?.bookId === 'string' && req.body.bookId.trim()) ||
                cleanTitle
                    .toLowerCase()
                    .replace(/[^a-z0-9_-]+/g, '-')
                    .replace(/^-+|-+$/g, '') ||
                `drive-${fileId.slice(0, 10)}`;
            const language = typeof req.body?.language === 'string' ? req.body.language : 'sanskrit-hindi';
            const chunkSize = Number(req.body?.chunkSize) || 25;
            let plan = null;
            try {
                plan = await (0, cloudflareEdgeSync_1.pushBookToCloudflareEdge)({
                    bookId,
                    title: cleanTitle,
                    language,
                    shlokas,
                    chunkSize,
                    dryRun: true,
                });
            }
            catch {
                plan = {
                    bookId,
                    title: cleanTitle,
                    totalShlokas: shlokas.length,
                    totalChunks: Math.ceil(shlokas.length / chunkSize),
                    rawBytes: Buffer.byteLength(JSON.stringify(shlokas), 'utf8'),
                    encryptedBytes: 0,
                    savingsPercent: 0,
                    r2Uploaded: 0,
                    d1Indexed: shlokas.length,
                    kvIndexed: Math.min(shlokas.length, env_1.env.CF_KV_WRITE_CAP),
                    d1Updated: false,
                    dryRun: true,
                    keyId: env_1.env.VEDA_ACTIVE_KEY_ID || 'k1',
                };
            }
            const diagnostics = summarizeShlokaDiagnostics(shlokas);
            res.json({
                ok: true,
                source: 'google_drive',
                sourceFile: name,
                driveFileId: fileId,
                bookId,
                title: cleanTitle,
                language,
                chunkSize,
                plan,
                diagnostics,
                openSourceAgent: (0, openSourceAgent_1.getOpenSourceAgentStatus)(),
                shlokas,
            });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/preview-upload', bookPreviewUpload.single('file'), async (req, res) => {
        try {
            let text = typeof req.body?.text === 'string' ? req.body.text : '';
            let sourceFile = 'direct-text.txt';
            if (req.file && req.file.buffer) {
                sourceFile = req.file.originalname;
                text = await googleService.extractTextFromBuffer(req.file.buffer, req.file.originalname, req.file.mimetype);
            }
            if (!text.trim()) {
                res.status(400).json({ ok: false, error: 'Provide a PDF/DOCX/TXT/Image file or paste text to preview.' });
                return;
            }
            const shlokas = (0, vedaCipher_1.splitBookTextToShlokas)(text);
            if (shlokas.length === 0) {
                res.status(400).json({ ok: false, error: 'No extractable shlokas/paragraphs found.' });
                return;
            }
            const cleanTitle = (typeof req.body?.title === 'string' && req.body.title.trim()) ||
                sourceFile.replace(/\.[^.]+$/, '');
            const bookId = (typeof req.body?.bookId === 'string' && req.body.bookId.trim()) ||
                cleanTitle
                    .toLowerCase()
                    .replace(/[^a-z0-9_-]+/g, '-')
                    .replace(/^-+|-+$/g, '') ||
                `upload-${Date.now()}`;
            const language = typeof req.body?.language === 'string' ? req.body.language : 'sanskrit-hindi';
            const chunkSize = Number(req.body?.chunkSize) || 25;
            let plan = null;
            try {
                plan = await (0, cloudflareEdgeSync_1.pushBookToCloudflareEdge)({
                    bookId,
                    title: cleanTitle,
                    language,
                    shlokas,
                    chunkSize,
                    dryRun: true,
                });
            }
            catch {
                plan = {
                    bookId,
                    title: cleanTitle,
                    totalShlokas: shlokas.length,
                    totalChunks: Math.ceil(shlokas.length / chunkSize),
                    rawBytes: Buffer.byteLength(JSON.stringify(shlokas), 'utf8'),
                    encryptedBytes: 0,
                    savingsPercent: 0,
                    r2Uploaded: 0,
                    d1Indexed: shlokas.length,
                    kvIndexed: Math.min(shlokas.length, env_1.env.CF_KV_WRITE_CAP),
                    d1Updated: false,
                    dryRun: true,
                    keyId: env_1.env.VEDA_ACTIVE_KEY_ID || 'k1',
                };
            }
            const diagnostics = summarizeShlokaDiagnostics(shlokas);
            res.json({
                ok: true,
                source: 'direct_upload',
                sourceFile,
                bookId,
                title: cleanTitle,
                language,
                chunkSize,
                plan,
                diagnostics,
                openSourceAgent: (0, openSourceAgent_1.getOpenSourceAgentStatus)(),
                shlokas,
            });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    // Step 2: Explicit Founder Confirmation Gate -> Push Reviewed/Repaired Shlokas + Bhavarth to Cloudflare R2 + D1 + KV
    router.post('/confirm-push', async (req, res) => {
        try {
            const parsed = pushBookSchema.parse(req.body);
            const result = await (0, cloudflareEdgeSync_1.pushBookToCloudflareEdge)({ ...parsed, dryRun: false });
            store.appendAudit('REVIEWED_BOOK_EDGE_PUSH', env_1.env.FOUNDER_EMAIL, `Founder reviewed & confirmed "${result.title}" (${result.totalShlokas} shlokas, ${result.totalChunks} R2 chunks, ${result.d1Indexed} D1 rows, ${result.kvIndexed} KV keys, ${result.savingsPercent}% saved)`);
            res.json({ ok: true, result });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/push-book', async (req, res) => {
        try {
            const parsed = pushBookSchema.parse(req.body);
            const result = await (0, cloudflareEdgeSync_1.pushBookToCloudflareEdge)(parsed);
            store.appendAudit('VEDACIPHER_EDGE_PUSH', env_1.env.FOUNDER_EMAIL, `Pushed "${result.title}" (${result.totalChunks} chunks, ${result.savingsPercent}% saved, dryRun=${result.dryRun})`);
            res.json({ ok: true, result });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/sync-drive/:fileId', async (req, res) => {
        try {
            const fileId = String(req.params.fileId || '').trim();
            if (!/^[A-Za-z0-9_-]{5,100}$/.test(fileId)) {
                res.status(400).json({ ok: false, error: 'Invalid Google Drive fileId' });
                return;
            }
            const { name, text } = await googleService.downloadAndExtractDriveFile(fileId);
            const shlokas = (0, vedaCipher_1.splitBookTextToShlokas)(text);
            if (shlokas.length === 0) {
                res.status(400).json({ ok: false, error: `No extractable text found in "${name}"` });
                return;
            }
            const cleanTitle = (typeof req.body?.title === 'string' && req.body.title.trim()) ||
                name.replace(/\.[^.]+$/, '');
            const bookId = (typeof req.body?.bookId === 'string' && req.body.bookId.trim()) ||
                cleanTitle
                    .toLowerCase()
                    .replace(/[^a-z0-9_-]+/g, '-')
                    .replace(/^-+|-+$/g, '') ||
                `drive-${fileId.slice(0, 10)}`;
            const dryRun = Boolean(req.body?.dryRun);
            const result = await (0, cloudflareEdgeSync_1.pushBookToCloudflareEdge)({
                bookId,
                title: cleanTitle,
                language: typeof req.body?.language === 'string' ? req.body.language : 'sanskrit-hindi',
                shlokas,
                chunkSize: Number(req.body?.chunkSize) || 25,
                dryRun,
            });
            store.appendAudit('DRIVE_TO_CLOUDFLARE_EDGE', env_1.env.FOUNDER_EMAIL, `Stateless sync "${result.title}" (${result.totalShlokas} shlokas, ${result.totalChunks} chunks, ${result.savingsPercent}% saved, dryRun=${result.dryRun})`);
            res.json({ ok: true, result });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    // ==================== TOOL 1: INSTANT ₹0 MATRA REPAIR ENGINE (ZERO AI) ====================
    router.post('/matra-agent/repair', (req, res) => {
        try {
            if (Array.isArray(req.body?.shlokas)) {
                const shlokas = zod_1.z.array(shlokaItemSchema).min(1).parse(req.body.shlokas);
                const out = (0, matraRepairAgent_1.repairShlokasDeterministic)(shlokas);
                const diagnostics = summarizeShlokaDiagnostics(out.shlokas);
                res.json({
                    ok: true,
                    mode: 'instant_rules',
                    totalChanged: out.totalChanged,
                    totalFixesApplied: out.totalFixesApplied,
                    remainingIssuesCount: out.remainingIssuesCount,
                    diagnostics,
                    diffs: out.diffs.slice(0, 100),
                    shlokas: out.shlokas,
                });
                return;
            }
            const text = typeof req.body?.text === 'string' ? req.body.text : '';
            if (!text.trim()) {
                res.status(400).json({ ok: false, error: 'Tooti matra wala text paste karein.' });
                return;
            }
            const result = (0, matraRepairAgent_1.repairDevanagariMatras)(text);
            res.json({ ok: true, mode: 'instant_rules', result });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    // ==================== TOOL 2: OPEN-SOURCE AI SCRIPTURE AGENT (MATRA + BHAVARTH, NO GEMINI) ====================
    router.post('/oss-agent/process', async (req, res) => {
        try {
            const task = req.body?.task === 'matra_only' || req.body?.task === 'bhavarth_only'
                ? req.body.task
                : 'matra_and_bhavarth';
            // Case 1: Batch shlokas from Pre-Sync Review Gate (up to 10 shlokas per call)
            if (Array.isArray(req.body?.shlokas)) {
                const shlokas = zod_1.z.array(shlokaItemSchema).min(1).parse(req.body.shlokas);
                const targetIndices = Array.isArray(req.body?.indices)
                    ? req.body.indices
                        .map(Number)
                        .filter((n) => Number.isInteger(n) && n >= 0 && n < shlokas.length)
                        .slice(0, 10)
                    : [];
                const candidates = targetIndices.length > 0
                    ? targetIndices.map((idx) => ({
                        index: idx,
                        verse: String(shlokas[idx].verse ?? idx + 1),
                        text: String(shlokas[idx].sanskrit ?? ''),
                    }))
                    : shlokas.slice(0, 10).map((s, idx) => ({
                        index: idx,
                        verse: String(s.verse ?? idx + 1),
                        text: String(s.sanskrit ?? ''),
                    }));
                const ossOut = await (0, openSourceAgent_1.runOpenSourceScriptureAgent)({ items: candidates, task });
                const updated = shlokas.map((s) => ({ ...s }));
                let totalChanged = 0;
                let bhavarthAdded = 0;
                for (const it of ossOut.items) {
                    if (it.index >= 0 && it.index < updated.length) {
                        const cur = { ...updated[it.index] };
                        if (task !== 'bhavarth_only' && it.after && it.after !== cur.sanskrit) {
                            cur.sanskrit = it.after;
                            totalChanged++;
                        }
                        if (task !== 'matra_only') {
                            if (it.hindi) {
                                cur.hindi = it.hindi;
                                bhavarthAdded++;
                            }
                            if (it.english)
                                cur.english = it.english;
                            if (it.bhasha)
                                cur.bhasha = it.bhasha;
                            if (it.chhanda)
                                cur.chhanda = it.chhanda;
                            if (it.shaili)
                                cur.shaili = it.shaili;
                        }
                        updated[it.index] = cur;
                    }
                }
                const diagnostics = summarizeShlokaDiagnostics(updated);
                store.appendAudit('OPENSOURCE_AGENT_PROCESS', env_1.env.FOUNDER_EMAIL, `Open-Source Agent (${ossOut.provider}/${ossOut.model}, task=${task}) processed ${ossOut.items.length} shloka(s): ${totalChanged} matras fixed, ${bhavarthAdded} bhavarth extracted`);
                res.json({
                    ok: true,
                    provider: ossOut.provider,
                    model: ossOut.model,
                    task,
                    processedCount: ossOut.items.length,
                    totalChanged,
                    bhavarthAdded,
                    diagnostics,
                    diffs: ossOut.items,
                    shlokas: updated,
                });
                return;
            }
            // Case 2: Standalone text from Tab 6 Workbench
            const text = typeof req.body?.text === 'string' ? req.body.text : '';
            if (!text.trim()) {
                res.status(400).json({ ok: false, error: 'Sanskrit/Hindi/Awadhi shloka text paste karein.' });
                return;
            }
            const ossOut = await (0, openSourceAgent_1.runOpenSourceScriptureAgent)({
                items: [{ index: 0, verse: '1', text }],
                task,
            });
            const item = ossOut.items[0];
            const beforeReport = (0, matraRepairAgent_1.diagnoseMatraIssues)(text);
            const afterReport = (0, matraRepairAgent_1.diagnoseMatraIssues)(item.after);
            res.json({
                ok: true,
                provider: ossOut.provider,
                model: ossOut.model,
                task,
                result: {
                    original: text,
                    repaired: item.after,
                    changed: item.changed,
                    hindi: item.hindi,
                    english: item.english,
                    bhasha: item.bhasha,
                    chhanda: item.chhanda,
                    shaili: item.shaili,
                    note: item.note,
                    beforeReport,
                    afterReport,
                },
            });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    // ==================== TOOL 3: MASTER SCRIPTURE AGENT (4-PART CROSS-CHECK & STRUCTURING) ====================
    router.post('/master-agent/process', async (req, res) => {
        try {
            const useOpenSourceAgent = req.body?.useOpenSourceAgent !== false;
            const bookId = String(req.body?.bookId || 'granth').trim();
            const bookTitle = String(req.body?.bookTitle || req.body?.title || '').trim();
            // Case 1: Batch shlokas from Pre-Sync Review Gate
            if (Array.isArray(req.body?.shlokas)) {
                const shlokas = zod_1.z.array(shlokaItemSchema).min(1).parse(req.body.shlokas);
                const indices = Array.isArray(req.body?.indices)
                    ? req.body.indices
                        .map(Number)
                        .filter((n) => Number.isInteger(n) && n >= 0 && n < shlokas.length)
                    : undefined;
                const out = await (0, masterScriptureAgent_1.runMasterScriptureAgent)({
                    bookId,
                    bookTitle,
                    shlokas,
                    indices,
                    useOpenSourceAgent,
                });
                const diagnostics = summarizeShlokaDiagnostics(out.shlokas);
                store.appendAudit('MASTER_AGENT_CROSSCHECK', env_1.env.FOUNDER_EMAIL, `Master Agent verified ${out.report.processedCount} shloka(s) in 4-part format (OSS=${out.report.usedOpenSourceAgent ? out.report.ossModel : 'offline'}, matraFixes=${out.report.matraFixesTotal}, numericConverted=${out.report.numericConvertedCount})`);
                res.json({
                    ok: true,
                    shlokas: out.shlokas,
                    diagnostics,
                    report: out.report,
                });
                return;
            }
            // Case 2: Standalone single shloka test from Tab 6
            const text = typeof req.body?.text === 'string' ? req.body.text : '';
            if (!text.trim()) {
                res.status(400).json({ ok: false, error: 'Master Agent ke liye shloka/chaupai text paste karein.' });
                return;
            }
            const out = await (0, masterScriptureAgent_1.runMasterScriptureAgent)({
                bookId: bookId || 'standalone',
                bookTitle: bookTitle || '',
                shlokas: [{ verse: String(req.body?.verse || ''), sanskrit: text }],
                useOpenSourceAgent,
            });
            res.json({
                ok: true,
                item: out.shlokas[0],
                report: out.report,
            });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    // ==================== CLOUDFLARE D1 + R2 SAVED DATA VIEWER ====================
    router.get('/d1/books', async (_req, res) => {
        try {
            const books = await (0, cloudflareEdgeSync_1.listEdgeBooksFromD1)();
            res.json({ ok: true, books });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.get('/d1/books/:bookId/chunk/:index', async (req, res) => {
        try {
            const bookId = String(req.params.bookId || '').trim();
            const idx = Number(req.params.index);
            if (!bookId || !Number.isInteger(idx) || idx < 0) {
                res.status(400).json({ ok: false, error: 'Valid bookId and chunk index required' });
                return;
            }
            const chunk = await (0, cloudflareEdgeSync_1.readEdgeBookChunkFromR2)(bookId, idx);
            res.json({ ok: true, chunk });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.delete('/d1/books/:bookId', async (req, res) => {
        try {
            const bookId = String(req.params.bookId || '').trim();
            const out = await (0, cloudflareEdgeSync_1.deleteEdgeBookFromCloudflare)(bookId);
            store.appendAudit('EDGE_BOOK_DELETED', env_1.env.FOUNDER_EMAIL, `Deleted edge book ${bookId} (${out.chunksDeleted} R2 chunks)`);
            res.json({ ok: true, ...out });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.get('/d1/ai-cache', async (req, res) => {
        try {
            const limit = Number(req.query.limit || 50);
            const search = typeof req.query.q === 'string' ? req.query.q : '';
            const items = await (0, cloudflareEdgeSync_1.listAiCacheFromD1)(limit, search);
            res.json({ ok: true, items });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.get('/d1/ai-cache/item', async (req, res) => {
        try {
            const key = typeof req.query.key === 'string' ? req.query.key.trim() : '';
            if (!key) {
                res.status(400).json({ ok: false, error: 'cache key required' });
                return;
            }
            const item = await (0, cloudflareEdgeSync_1.readAiCacheItemFromD1)(key);
            if (!item) {
                res.status(404).json({ ok: false, error: 'Saved answer not found in D1' });
                return;
            }
            res.json({ ok: true, item });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.delete('/d1/ai-cache/item', async (req, res) => {
        try {
            const key = typeof req.query.key === 'string' ? req.query.key.trim() : '';
            if (!key) {
                res.status(400).json({ ok: false, error: 'cache key required' });
                return;
            }
            await (0, cloudflareEdgeSync_1.deleteAiCacheItemFromD1)(key);
            store.appendAudit('D1_AI_CACHE_DELETED', env_1.env.FOUNDER_EMAIL, `Deleted cached scripture entry ${key.slice(0, 32)}`);
            res.json({ ok: true, deleted: true });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    // ==================== DEITY SHARE CARD GALLERY (Drive / Upload -> R2 10GB + D1 Metadata) ====================
    router.get('/deities', async (_req, res) => {
        try {
            const deities = await (0, cloudflareEdgeSync_1.listDeitiesFromD1)();
            res.json({ ok: true, presets: cloudflareEdgeSync_1.DEITY_PRESETS, deities });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/deities/sync-drive/:fileId', async (req, res) => {
        try {
            const fileId = String(req.params.fileId || '').trim();
            if (!/^[A-Za-z0-9_-]{5,100}$/.test(fileId)) {
                res.status(400).json({ ok: false, error: 'Invalid Google Drive fileId' });
                return;
            }
            const deityId = String(req.body?.deityId || '').trim();
            const nameHi = String(req.body?.nameHi || '').trim();
            const nameEn = String(req.body?.nameEn || '').trim();
            const isPrimary = req.body?.isPrimary === true || req.body?.isPrimary === 'true';
            const keywords = typeof req.body?.keywords === 'string' ? req.body.keywords : undefined;
            const { name, mimeType, buffer } = await googleService.downloadRawDriveFile(fileId);
            const record = await (0, cloudflareEdgeSync_1.syncDeityToCloudflareEdge)({
                deityId: deityId || name.replace(/\.[^.]+$/, ''),
                nameHi,
                nameEn,
                isPrimary,
                keywords,
                buffer,
                contentType: mimeType,
                filename: name,
            });
            store.appendAudit('DEITY_EDGE_SYNC', env_1.env.FOUNDER_EMAIL, `Synced deity photo "${record.nameHi}" (${record.deityId}, primary=${record.isPrimary}, ${record.bytes}B -> R2 + D1)`);
            res.json({ ok: true, deity: record });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.post('/deities/upload', deityUpload.single('file'), async (req, res) => {
        try {
            if (!req.file || !req.file.buffer) {
                res.status(400).json({ ok: false, error: 'Select a PNG, JPG, or WebP deity image (max 8 MB).' });
                return;
            }
            const deityId = String(req.body?.deityId || req.file.originalname.replace(/\.[^.]+$/, '')).trim();
            const nameHi = String(req.body?.nameHi || '').trim();
            const nameEn = String(req.body?.nameEn || '').trim();
            const isPrimary = req.body?.isPrimary === 'true' || req.body?.isPrimary === true;
            const keywords = typeof req.body?.keywords === 'string' ? req.body.keywords : undefined;
            const record = await (0, cloudflareEdgeSync_1.syncDeityToCloudflareEdge)({
                deityId,
                nameHi,
                nameEn,
                isPrimary,
                keywords,
                buffer: req.file.buffer,
                contentType: req.file.mimetype,
                filename: req.file.originalname,
            });
            store.appendAudit('DEITY_EDGE_UPLOAD', env_1.env.FOUNDER_EMAIL, `Uploaded deity photo "${record.nameHi}" (${record.deityId}, primary=${record.isPrimary}, ${record.bytes}B -> R2 + D1)`);
            res.json({ ok: true, deity: record });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    router.delete('/deities/:deityId', async (req, res) => {
        try {
            const deityId = String(req.params.deityId || '').trim();
            await (0, cloudflareEdgeSync_1.deleteDeityFromEdge)(deityId);
            store.appendAudit('DEITY_EDGE_DELETED', env_1.env.FOUNDER_EMAIL, `Removed deity photo ${deityId} from R2 + D1`);
            res.json({ ok: true, deleted: true });
        }
        catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });
    return router;
}
