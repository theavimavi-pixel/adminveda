"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createFounderAdminApp = createFounderAdminApp;
const biometricAuth_1 = require("./routes/biometricAuth");
const bookVault_1 = require("./routes/bookVault");
const vedaCipherSync_1 = require("./routes/vedaCipherSync");
const enterpriseControl_1 = require("./routes/enterpriseControl");
const mainAligned_1 = require("./routes/mainAligned");
const review_1 = require("./routes/review");
const search_1 = require("./routes/search");
const node_crypto_1 = __importDefault(require("node:crypto"));
const promises_1 = __importDefault(require("node:fs/promises"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
const cookie_parser_1 = __importDefault(require("cookie-parser"));
const cors_1 = __importDefault(require("cors"));
const express_1 = __importDefault(require("express"));
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
const helmet_1 = __importDefault(require("helmet"));
const multer_1 = __importDefault(require("multer"));
const zod_1 = require("zod");
const env_1 = require("./config/env");
const founderAuth_1 = require("./middleware/founderAuth");
const bookAnalyzer_1 = require("./services/bookAnalyzer");
const driveScheduler_1 = require("./services/driveScheduler");
const driveNetwork_1 = require("./services/driveNetwork");
const googleWorkspaceService_1 = require("./services/googleWorkspaceService");
const mainAppSyncService_1 = require("./services/mainAppSyncService");
const vaultStore_1 = require("./services/vaultStore");
const vedaPackCodec_1 = require("./services/vedaPackCodec");
const REPLY_TEMPLATES = [
    {
        id: 'institution_onboarding',
        label: 'Institution Onboarding & API Key',
        body: 'Namaste,\n\nVedaFlow Institution Plan mein aapka swagat hai. Aapke department ke liye X-API-Key aur dedicated corpus review workspace activate kiya ja raha hai. Kripya apne primary admin email ki pushti karein.\n\nRegards,\nVedaFlow Founder Office',
    },
    {
        id: 'citation_report_ack',
        label: 'Citation Report Acknowledged',
        body: 'Namaste,\n\nAapki citation/edition report prapt hui hai. VedaFlow ki strict editorial policy ke anusaar is document ko quarantine/review mein rakha gaya hai jab tak critical edition verify nahi ho jaata.\n\nDhanyavaad,\nVedaFlow Quality & Verification Team',
    },
    {
        id: 'billing_invoice',
        label: 'Billing & GST Invoice Copy',
        body: 'Namaste,\n\nAapke Scholar/Institution subscription ka official invoice aapke VedaFlow /billing dashboard par download ke liye uplabdh hai. Agar aapko custom GST details update karni hain toh reply mein GSTIN bhejein.\n\nRegards,\nVedaFlow Support',
    },
];
function classifyPriority(email) {
    const hay = `${email.subject} ${email.body}`.toLowerCase();
    if (/security|breach|citation|mismatch|corrupt|down|payment failed|fraud|urgent/i.test(hay)) {
        return 'P0-Urgent';
    }
    if (/institution|university|api key|enterprise|billing|invoice/i.test(hay)) {
        return 'P1-High';
    }
    return 'P2-Normal';
}
function createFounderAdminApp(options) {
    const app = (0, express_1.default)();
    app.set('trust proxy', 1);
    const store = new vaultStore_1.VaultStore(options?.dataDir);
    const googleService = new googleWorkspaceService_1.GoogleWorkspaceService(options?.dataDir);
    const syncService = new mainAppSyncService_1.MainAppSyncService(store);
    const network = new driveNetwork_1.DriveNetwork(googleService, store, options?.dataDir);
    const restoreToken = async (token) => {
        const d = await (0, vedaPackCodec_1.decompressFromVedaPack)(token, env_1.env.VEDAPACK_SECRET_KEY);
        syncService.storePack(await (0, vedaPackCodec_1.compressToVedaPack)(d.text, d.metadata, { encrypt: d.encrypted, secretKey: env_1.env.VEDAPACK_SECRET_KEY }));
    };
    if (env_1.env.NODE_ENV !== 'test')
        network.start(restoreToken);
    const scheduler = new driveScheduler_1.DriveAutoSyncScheduler(async () => {
        const files = await googleService.listDriveBooks();
        let imported = 0;
        let skippedDuplicates = 0;
        const failed = [];
        for (const file of files) {
            try {
                // Unchanged since it was imported: do not download or OCR it again.
                if (store.getAllPacks().some(([, p]) => p.metadata.driveFileId === file.id && (p.metadata.createdAt ?? '') >= file.modifiedTime)) {
                    skippedDuplicates++;
                    continue;
                }
                const { name, text } = await googleService.downloadAndExtractDriveFile(file.id);
                if (!text.trim()) {
                    continue;
                }
                const nfcSha = (0, vedaPackCodec_1.sha256Hex)(Buffer.from(text.normalize('NFC'), 'utf8'));
                if (syncService.findDuplicate(nfcSha)) {
                    skippedDuplicates++;
                    continue;
                }
                const analysis = (0, bookAnalyzer_1.analyzeBookText)(text);
                const pack = await (0, vedaPackCodec_1.compressToVedaPack)(text, {
                    title: analysis.citationMeta?.detectedGranthTitle || name.replace(/\.[^.]+$/, ''),
                    sourceFile: name,
                    driveFileId: file.id,
                    language: analysis.suggestedLanguage,
                    author: analysis.citationMeta?.detectedAcharyaOrAuthor || 'Personal Google Drive Auto-Sync',
                    epistemologicalCategory: 'traditional_interpretation',
                }, { encrypt: true, secretKey: env_1.env.VEDAPACK_SECRET_KEY });
                syncService.storePack(pack);
                imported++;
            }
            catch (err) {
                failed.push(`${file.name}: ${err.message}`);
            }
        }
        store.appendAudit('DRIVE_AUTO_SYNC', 'scheduler', `Imported ${imported} new book(s), skipped ${skippedDuplicates} duplicate(s).`);
        return { imported, skippedDuplicates, failed };
    });
    const ALLOWED_UPLOAD_EXT = new Set(['.pdf', '.docx', '.txt', '.md', '.csv', '.json', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.vpack']);
    const upload = (0, multer_1.default)({
        dest: node_path_1.default.join(node_os_1.default.tmpdir(), 'vedaflow-founder-uploads'),
        limits: { fileSize: 500 * 1024 * 1024, files: 1 },
        fileFilter: (_req, file, cb) => {
            cb(null, ALLOWED_UPLOAD_EXT.has(node_path_1.default.extname(file.originalname).toLowerCase()));
        },
    });
    // Pending Google OAuth `state` values (anti login-CSRF), valid for 10 minutes.
    const oauthStates = new Map();
    const extraOrigins = env_1.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
    const requestOrigin = (req) => `${req.protocol}://${req.get('host')}`;
    app.disable('x-powered-by');
    app.use((0, helmet_1.default)({
        contentSecurityPolicy: {
            useDefaults: false,
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.tailwindcss.com'],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
                fontSrc: ["'self'", 'https://fonts.gstatic.com'],
                imgSrc: ["'self'", 'data:'],
                connectSrc: ["'self'"],
                manifestSrc: ["'self'"],
                workerSrc: ["'self'"],
                objectSrc: ["'none'"],
                baseUri: ["'none'"],
                formAction: ["'self'"],
                frameAncestors: ["'none'"],
            },
        },
        hsts: { maxAge: 63_072_000, includeSubDomains: true, preload: true },
        referrerPolicy: { policy: 'no-referrer' },
        crossOriginResourcePolicy: { policy: 'same-origin' },
    }));
    app.use((0, cors_1.default)({
        origin: (origin, cb) => cb(null, !origin || extraOrigins.includes(origin)),
        credentials: true,
    }));
    app.use((0, cookie_parser_1.default)());
    // Behind Cloudflare: the public tunnel hostname is useless on its own. /api only answers when the Worker adds this secret.
    if (env_1.env.PROXY_SECRET) {
        app.use('/api', (req, res, next) => {
            const given = Buffer.from(req.get('x-proxy-secret') ?? '');
            const want = Buffer.from(env_1.env.PROXY_SECRET);
            if (req.path === '/health' || (given.length === want.length && node_crypto_1.default.timingSafeEqual(given, want))) {
                next();
                return;
            }
            res.status(403).json({ error: 'Direct access blocked. Use the admin site.' });
        });
    }
    // CSRF defence: browsers always send Origin on cross-site writes; reject any that is not ours.
    app.use((req, res, next) => {
        if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
            next();
            return;
        }
        const origin = req.get('origin');
        const site = req.get('sec-fetch-site');
        const ok = origin
            ? origin === requestOrigin(req) || extraOrigins.includes(origin)
            : !site || site === 'same-origin' || site === 'none';
        if (!ok) {
            res.status(403).json({ error: 'Cross-site request blocked' });
            return;
        }
        next();
    });
    // Big payloads only where they are needed; everything else is capped at 1 MB.
    app.use('/api/vedapack', express_1.default.json({ limit: '50mb' }));
    app.use('/api/vedacipher', express_1.default.json({ limit: '50mb' }));
    app.use('/api/enterprise', express_1.default.json({ limit: '50mb' }));
    app.use('/api/main-aligned', express_1.default.json({ limit: '50mb' }));
    app.use(express_1.default.json({ limit: '1mb' }));
    // Brute-force protection: 10 failed logins / 15 min / IP (successful logins do not count).
    app.use(['/api/auth/login', '/api/founder/auth', '/api/auth/biometric/verify'], (0, express_rate_limit_1.default)({
        windowMs: 15 * 60_000,
        max: 10,
        standardHeaders: true,
        legacyHeaders: false,
        skipSuccessfulRequests: true,
        message: { error: 'Too many failed attempts. Try again later.' },
    }));
    // Strict path-parameter shapes (pack ids look like vp_<12 hex>; Drive ids are url-safe).
    app.param('packId', (_req, res, next, value) => {
        if (/^vp_[a-f0-9]{12}$/.test(String(value)))
            next();
        else
            res.status(400).json({ error: 'Invalid pack id' });
    });
    app.param('fileId', (_req, res, next, value) => {
        if (/^[A-Za-z0-9_-]{5,100}$/.test(String(value)))
            next();
        else
            res.status(400).json({ error: 'Invalid file id' });
    });
    app.use('/api', (0, express_rate_limit_1.default)({
        windowMs: 60_000,
        max: 150,
        standardHeaders: true,
        legacyHeaders: false,
    }));
    const publicDir = node_path_1.default.resolve(__dirname, '../public');
    app.use(express_1.default.static(publicDir));
    app.use('/v1', (0, express_rate_limit_1.default)({ windowMs: 60_000, max: env_1.env.SEARCH_RATE_PER_MIN }), (0, search_1.createSearchRouter)(env_1.env.MAIN_APP_API_KEY, store, env_1.env.VEDAPACK_SECRET_KEY));
    if (env_1.env.DRIVE_AUTO_SYNC_MINUTES > 0) {
        scheduler.start(env_1.env.DRIVE_AUTO_SYNC_MINUTES);
        void scheduler.triggerNow();
    }
    app.use('/api/bookvault/review', founderAuth_1.requireFounderAuth, (0, review_1.createReviewRouter)(store, env_1.env.VEDAPACK_SECRET_KEY));
    app.use('/api/bookvault', founderAuth_1.requireFounderAuth, (0, bookVault_1.createBookVaultRouter)(env_1.env.VEDAPACK_SECRET_KEY, (b, n, m) => googleService.extractTextFromBuffer(b, n, m)));
    app.use('/api/vedacipher', founderAuth_1.requireFounderAuth, (0, vedaCipherSync_1.createVedaCipherSyncRouter)(googleService, store));
    const { router: enterpriseRouter } = (0, enterpriseControl_1.createEnterpriseControlRouter)(store, options?.dataDir);
    app.use('/api/enterprise', founderAuth_1.requireFounderAuth, enterpriseRouter);
    const { router: mainAlignedRouter } = (0, mainAligned_1.createMainAlignedRouter)(googleService, store, options?.dataDir);
    app.use('/api/main-aligned', founderAuth_1.requireFounderAuth, mainAlignedRouter);
    app.get('/api/health', (_req, res) => {
        res.json({
            status: 'ok',
            service: 'vedaflow-founder-admin',
            vedaPackVersion: 2,
            version: '3.1.0-enterprise',
            featuresCount: 16,
            node: process.version,
        });
    });
    // 1. Founder Auth + Audit (Supports 8-Digit ETN-style Passcode AND Legacy Email/Password)
    const handlePasscodeLogin = (req, res) => {
        const schema = zod_1.z.object({ passcode: zod_1.z.string().regex(/^\d{8,12}$/, 'Passcode must be 8 to 12 digits') });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid passcode format' });
            return;
        }
        if (!(0, founderAuth_1.verifyFounderPasscode)(parsed.data.passcode)) {
            store.appendAudit('LOGIN_FAILED', env_1.env.FOUNDER_EMAIL, 'Invalid 8-digit founder passcode attempt');
            res.status(401).json({ error: 'Invalid founder passcode' });
            return;
        }
        (0, founderAuth_1.issueFounderSessionCookie)(res, env_1.env.FOUNDER_EMAIL);
        store.appendAudit('LOGIN_SUCCESS', env_1.env.FOUNDER_EMAIL, 'Founder authenticated via 8-Digit Passcode');
        res.json({ authenticated: true, email: env_1.env.FOUNDER_EMAIL, method: 'passcode' });
    };
    app.post('/api/founder/auth', handlePasscodeLogin);
    app.post('/api/auth/login', (req, res) => {
        if (typeof req.body?.passcode === 'string') {
            handlePasscodeLogin(req, res);
            return;
        }
        const schema = zod_1.z.object({ email: zod_1.z.string().email(), password: zod_1.z.string().min(1) });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Valid 8-digit passcode or email/password required' });
            return;
        }
        if (!(0, founderAuth_1.verifyFounderCredentials)(parsed.data.email, parsed.data.password)) {
            store.appendAudit('LOGIN_FAILED', parsed.data.email, 'Invalid founder credentials attempt');
            res.status(401).json({ error: 'Invalid founder credentials' });
            return;
        }
        (0, founderAuth_1.issueFounderSessionCookie)(res, env_1.env.FOUNDER_EMAIL);
        store.appendAudit('LOGIN_SUCCESS', env_1.env.FOUNDER_EMAIL, 'Founder authenticated to Command Center');
        res.json({ authenticated: true, email: env_1.env.FOUNDER_EMAIL, method: 'credentials' });
    });
    app.post('/api/auth/logout', (_req, res) => {
        (0, founderAuth_1.clearFounderSessionCookie)(res);
        store.appendAudit('LOGOUT', env_1.env.FOUNDER_EMAIL, 'Founder session terminated');
        res.json({ authenticated: false });
    });
    app.get('/api/auth/me', (req, res) => {
        const session = (0, founderAuth_1.verifySessionCookie)(req.cookies?.vf_founder_session);
        if (!session) {
            res.json({ authenticated: false, demoHintEmail: env_1.env.DEMO_MODE ? env_1.env.FOUNDER_EMAIL : undefined });
            return;
        }
        res.json({ authenticated: true, email: session.email });
    });
    app.use('/api/auth/biometric', (0, biometricAuth_1.createBiometricAuthRouter)(store, options?.dataDir));
    // 2. Dashboard Stats + Main App Telemetry
    app.get('/api/dashboard/stats', founderAuth_1.requireFounderAuth, async (_req, res) => {
        try {
            await googleService.ensureReady();
            const [emails, driveFiles] = await Promise.all([
                googleService.listCompanyEmails('all'),
                googleService.listDriveBooks(),
            ]);
            res.json({
                google: googleService.getStatus(),
                scheduler: scheduler.getStatus(),
                emails: {
                    total: emails.length,
                    support: emails.filter((e) => e.category === 'support').length,
                    report: emails.filter((e) => e.category === 'report').length,
                    unresolved: emails.filter((e) => !store.isEmailResolved(e.id)).length,
                },
                drive: { availableBooks: driveFiles.length },
                storage: syncService.getStorageStats(),
                auditCount: store.getAuditLog().length,
                mainAppTarget: env_1.env.VEDAFLOW_MAIN_API_URL,
                mainAppApiKeyConfigured: Boolean(env_1.env.VEDAFLOW_ADMIN_API_KEY),
            });
        }
        catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
    app.get('/api/sync/main-health', founderAuth_1.requireFounderAuth, async (_req, res) => {
        const health = await syncService.checkMainAppHealth();
        res.json(health);
    });
    // 3. Google Workspace OAuth
    app.get('/api/google/status', founderAuth_1.requireFounderAuth, async (_req, res) => {
        await googleService.ensureReady();
        res.json(googleService.getStatus());
    });
    app.get('/api/google/auth-url', founderAuth_1.requireFounderAuth, (_req, res) => {
        try {
            const now = Date.now();
            for (const [k, exp] of oauthStates)
                if (exp < now)
                    oauthStates.delete(k);
            const state = node_crypto_1.default.randomBytes(16).toString('hex');
            oauthStates.set(state, now + 10 * 60_000);
            res.json({ url: googleService.getAuthUrl(state) });
        }
        catch (err) {
            res.status(400).json({ error: err.message });
        }
    });
    app.get('/api/google/callback', async (req, res) => {
        const code = typeof req.query.code === 'string' ? req.query.code : '';
        const state = typeof req.query.state === 'string' ? req.query.state : '';
        const stateExp = oauthStates.get(state);
        oauthStates.delete(state);
        if (!stateExp || stateExp < Date.now()) {
            res.status(400).send('Invalid or expired OAuth state. Start the Google connection again from the dashboard.');
            return;
        }
        if (!code) {
            res.status(400).send('Missing OAuth authorization code');
            return;
        }
        try {
            const { email } = await googleService.handleOAuthCallback(code);
            store.appendAudit('GOOGLE_CONNECTED', env_1.env.FOUNDER_EMAIL, `Connected personal Google account ${email}`);
            res.redirect('/dashboard.html?google=connected');
        }
        catch (err) {
            res.status(500).send(`Google OAuth failed: ${err.message}`);
        }
    });
    // 4. Smart Email Triage, Templates & Resolve Status
    app.get('/api/mail/templates', founderAuth_1.requireFounderAuth, (_req, res) => {
        res.json({ templates: REPLY_TEMPLATES });
    });
    app.get('/api/mail/inbox', founderAuth_1.requireFounderAuth, async (req, res) => {
        const cat = req.query.category === 'support' || req.query.category === 'report' ? req.query.category : 'all';
        try {
            const raw = await googleService.listCompanyEmails(cat);
            const emails = raw.map((e) => ({
                ...e,
                priority: classifyPriority(e),
                resolved: store.isEmailResolved(e.id),
            }));
            res.json({ emails });
        }
        catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
    app.post('/api/mail/resolve', founderAuth_1.requireFounderAuth, (req, res) => {
        const schema = zod_1.z.object({ emailId: zod_1.z.string().min(1), resolved: zod_1.z.boolean() });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'emailId and resolved boolean required' });
            return;
        }
        store.setEmailResolved(parsed.data.emailId, parsed.data.resolved);
        store.appendAudit(parsed.data.resolved ? 'EMAIL_RESOLVED' : 'EMAIL_REOPENED', env_1.env.FOUNDER_EMAIL, `Email ${parsed.data.emailId} marked ${parsed.data.resolved ? 'resolved' : 'open'}`);
        res.json({ emailId: parsed.data.emailId, resolved: parsed.data.resolved });
    });
    app.post('/api/mail/reply', founderAuth_1.requireFounderAuth, async (req, res) => {
        const schema = zod_1.z.object({
            to: zod_1.z.string().min(3),
            subject: zod_1.z.string().min(1),
            body: zod_1.z.string().min(1),
            threadId: zod_1.z.string().optional(),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid reply payload' });
            return;
        }
        try {
            const result = await googleService.sendReplyEmail(parsed.data.to, parsed.data.subject, parsed.data.body, parsed.data.threadId);
            store.appendAudit('EMAIL_REPLIED', env_1.env.FOUNDER_EMAIL, `Replied to ${parsed.data.to} (${parsed.data.subject})`);
            res.json(result);
        }
        catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
    // 5. Google Drive Books + Auto-Sync Scheduler
    app.get('/api/drive/files', founderAuth_1.requireFounderAuth, async (_req, res) => {
        try {
            const files = await googleService.listDriveBooks();
            res.json({ files });
        }
        catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
    app.get('/api/drives', founderAuth_1.requireFounderAuth, (_req, res) => res.json(network.status()));
    app.post('/api/drives/recover', founderAuth_1.requireFounderAuth, async (_req, res) => {
        const r = await network.recover(restoreToken);
        store.appendAudit('DRIVES_RECOVERED', env_1.env.FOUNDER_EMAIL, `Agents restored ${r.restored.length} pack(s) from drives`);
        res.json(r);
    });
    app.post('/api/drives/sync', founderAuth_1.requireFounderAuth, async (_req, res) => res.json(await network.syncOnce()));
    app.get('/api/drive/scheduler', founderAuth_1.requireFounderAuth, (_req, res) => {
        res.json(scheduler.getStatus());
    });
    app.post('/api/drive/scheduler/start', founderAuth_1.requireFounderAuth, (req, res) => {
        const minutes = Number(req.body?.intervalMinutes ?? 15);
        const status = scheduler.start(minutes);
        store.appendAudit('SCHEDULER_STARTED', env_1.env.FOUNDER_EMAIL, `Drive auto-sync every ${status.intervalMinutes}m`);
        res.json(status);
    });
    app.post('/api/drive/scheduler/stop', founderAuth_1.requireFounderAuth, (_req, res) => {
        const status = scheduler.stop();
        store.appendAudit('SCHEDULER_STOPPED', env_1.env.FOUNDER_EMAIL, 'Drive auto-sync paused');
        res.json(status);
    });
    app.post('/api/drive/scheduler/run-now', founderAuth_1.requireFounderAuth, async (_req, res) => {
        const status = await scheduler.triggerNow();
        res.json(status);
    });
    app.post('/api/drive/import/:fileId', founderAuth_1.requireFounderAuth, async (req, res) => {
        try {
            const { name, text } = await googleService.downloadAndExtractDriveFile(req.params.fileId);
            const analysis = (0, bookAnalyzer_1.analyzeBookText)(text);
            const nfcSha = (0, vedaPackCodec_1.sha256Hex)(Buffer.from(text.normalize('NFC'), 'utf8'));
            const dup = syncService.findDuplicate(nfcSha);
            if (dup) {
                res.json({
                    packId: dup.id,
                    duplicate: true,
                    analysis,
                    version: dup.pack.version,
                    segmentCount: dup.pack.segmentCount,
                    merkleRoot: dup.pack.merkleRoot,
                    originalBytes: dup.pack.originalBytes,
                    compressedBinaryBytes: dup.pack.compressedBinaryBytes,
                    charCount: dup.pack.charCount,
                    compressionSavingsPercent: dup.pack.compressionSavingsPercent,
                    sha256: dup.pack.sha256,
                    roundTripVerified: true,
                    message: 'Exact duplicate already exists in VedaPack Vault — skipped redundant storage.',
                });
                return;
            }
            const pack = await (0, vedaPackCodec_1.compressToVedaPack)(text, {
                title: req.body?.title || analysis.citationMeta?.detectedGranthTitle || name.replace(/\.[^.]+$/, ''),
                sourceFile: name,
                driveFileId: req.params.fileId,
                language: req.body?.language || analysis.suggestedLanguage,
                author: req.body?.author || analysis.citationMeta?.detectedAcharyaOrAuthor || 'Personal Google Drive Vault',
                epistemologicalCategory: req.body?.epistemologicalCategory || 'traditional_interpretation',
            }, { encrypt: req.body?.encrypt !== false, secretKey: env_1.env.VEDAPACK_SECRET_KEY });
            const { packId, duplicate } = syncService.storePack(pack);
            store.appendAudit('DRIVE_BOOK_IMPORTED', env_1.env.FOUNDER_EMAIL, `Imported "${pack.metadata.title}" (${pack.segmentCount} segs, ${pack.compressionSavingsPercent}% saved)`);
            res.json({
                packId,
                duplicate,
                analysis,
                version: pack.version,
                segmentCount: pack.segmentCount,
                merkleRoot: pack.merkleRoot,
                originalBytes: pack.originalBytes,
                compressedBinaryBytes: pack.compressedBinaryBytes,
                charCount: pack.charCount,
                compressionSavingsPercent: pack.compressionSavingsPercent,
                sha256: pack.sha256,
                roundTripVerified: pack.roundTripVerified,
                tokenPreview: `${pack.token.slice(0, 64)}...`,
            });
        }
        catch (err) {
            res.status(400).json({ error: err.message });
        }
    });
    // 6. VedaPack Direct Compress, Duplicate Guard, Download .vpack Backup & Restore
    app.post('/api/vedapack/compress', founderAuth_1.requireFounderAuth, upload.single('file'), async (req, res) => {
        const tempPath = req.file?.path;
        try {
            let text = typeof req.body?.text === 'string' ? req.body.text : '';
            let sourceFile = 'direct-text.txt';
            if (req.file && tempPath) {
                sourceFile = req.file.originalname;
                const fileBuf = await promises_1.default.readFile(tempPath);
                text = await googleService.extractTextFromBuffer(fileBuf, req.file.originalname, req.file.mimetype);
            }
            if (!text.trim()) {
                res.status(400).json({ error: 'Provide either a book file (PDF/DOCX/TXT/MD, up to 500 MB) or text content' });
                return;
            }
            const analysis = (0, bookAnalyzer_1.analyzeBookText)(text);
            const nfcSha = (0, vedaPackCodec_1.sha256Hex)(Buffer.from(text.normalize('NFC'), 'utf8'));
            const dup = syncService.findDuplicate(nfcSha);
            if (dup) {
                res.json({
                    packId: dup.id,
                    duplicate: true,
                    analysis,
                    version: dup.pack.version,
                    segmentCount: dup.pack.segmentCount,
                    merkleRoot: dup.pack.merkleRoot,
                    originalBytes: dup.pack.originalBytes,
                    compressedBinaryBytes: dup.pack.compressedBinaryBytes,
                    charCount: dup.pack.charCount,
                    compressionSavingsPercent: dup.pack.compressionSavingsPercent,
                    sha256: dup.pack.sha256,
                    roundTripVerified: true,
                    message: 'Exact duplicate detected via SHA-256 — reused existing VedaPack.',
                });
                return;
            }
            const encrypt = req.body?.encrypt !== 'false' && req.body?.encrypt !== false;
            const pack = await (0, vedaPackCodec_1.compressToVedaPack)(text, {
                title: req.body?.title || analysis.citationMeta?.detectedGranthTitle || sourceFile.replace(/\.[^.]+$/, ''),
                sourceFile,
                language: req.body?.language || analysis.suggestedLanguage,
                author: req.body?.author || analysis.citationMeta?.detectedAcharyaOrAuthor || 'Founder Upload',
                epistemologicalCategory: req.body?.epistemologicalCategory || 'traditional_interpretation',
            }, { encrypt, secretKey: env_1.env.VEDAPACK_SECRET_KEY });
            const { packId, duplicate } = syncService.storePack(pack);
            store.appendAudit('VEDAPACK_CREATED', env_1.env.FOUNDER_EMAIL, `Packed "${pack.metadata.title}" (${pack.originalBytes}B -> ${pack.compressedBinaryBytes}B, ${pack.compressionSavingsPercent}% saved)`);
            res.json({
                packId,
                duplicate,
                analysis,
                version: pack.version,
                segmentCount: pack.segmentCount,
                merkleRoot: pack.merkleRoot,
                originalBytes: pack.originalBytes,
                compressedBinaryBytes: pack.compressedBinaryBytes,
                charCount: pack.charCount,
                compressionSavingsPercent: pack.compressionSavingsPercent,
                sha256: pack.sha256,
                roundTripVerified: pack.roundTripVerified,
                token: pack.token.length <= 200_000 ? pack.token : `${pack.token.slice(0, 64)}... (stored in vault as ${packId})`,
            });
        }
        catch (err) {
            res.status(400).json({ error: err.message });
        }
        finally {
            if (tempPath) {
                await promises_1.default.unlink(tempPath).catch(() => undefined);
            }
        }
    });
    app.get('/api/vedapack/:packId/download', founderAuth_1.requireFounderAuth, (req, res) => {
        const pack = syncService.getPack(req.params.packId);
        if (!pack) {
            res.status(404).json({ error: 'VedaPack not found' });
            return;
        }
        const safeName = pack.metadata.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60) || req.params.packId;
        store.appendAudit('VEDAPACK_BACKUP_DOWNLOADED', env_1.env.FOUNDER_EMAIL, `Downloaded .vpack backup for ${req.params.packId}`);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}.vpack"`);
        res.send(pack.token);
    });
    app.post('/api/vedapack/restore', founderAuth_1.requireFounderAuth, async (req, res) => {
        const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
        if (!token) {
            res.status(400).json({ error: 'Provide .vpack token string to restore' });
            return;
        }
        try {
            const decoded = await (0, vedaPackCodec_1.decompressFromVedaPack)(token, env_1.env.VEDAPACK_SECRET_KEY);
            const pack = await (0, vedaPackCodec_1.compressToVedaPack)(decoded.text, decoded.metadata, {
                encrypt: decoded.encrypted,
                secretKey: env_1.env.VEDAPACK_SECRET_KEY,
            });
            const { packId, duplicate } = syncService.storePack(pack);
            store.appendAudit('VEDAPACK_RESTORED', env_1.env.FOUNDER_EMAIL, `Restored verified .vpack ${packId} (${decoded.metadata.title})`);
            res.json({
                packId,
                duplicate,
                restored: true,
                integrityVerified: decoded.integrityVerified,
                sha256: decoded.sha256,
                merkleRoot: decoded.merkleRoot,
                title: decoded.metadata.title,
            });
        }
        catch (err) {
            res.status(400).json({ error: err.message });
        }
    });
    app.get('/api/vedapack/:packId/segment/:index', founderAuth_1.requireFounderAuth, async (req, res) => {
        const pack = syncService.getPack(req.params.packId);
        const idx = Number(req.params.index);
        if (!pack || Number.isNaN(idx) || idx < 0 || idx >= pack.segments.length) {
            res.status(404).json({ error: 'Pack or segment not found' });
            return;
        }
        try {
            const seg = pack.segments[idx];
            const text = await (0, vedaPackCodec_1.decodeSegment)(seg, env_1.env.VEDAPACK_SECRET_KEY);
            res.json({ index: idx, totalSegments: pack.segmentCount, sha256: seg.sha256, text });
        }
        catch (err) {
            res.status(400).json({ error: err.message });
        }
    });
    app.post('/api/vedapack/verify', founderAuth_1.requireFounderAuth, async (req, res) => {
        const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
        if (!token) {
            res.status(400).json({ error: 'VedaPack v2 token required' });
            return;
        }
        try {
            const decoded = await (0, vedaPackCodec_1.decompressFromVedaPack)(token, env_1.env.VEDAPACK_SECRET_KEY);
            res.json({
                integrityVerified: decoded.integrityVerified,
                sha256: decoded.sha256,
                merkleRoot: decoded.merkleRoot,
                segmentCount: decoded.segmentCount,
                encrypted: decoded.encrypted,
                charCount: decoded.text.length,
                metadata: decoded.metadata,
                textPreview: decoded.text.slice(0, 600),
            });
        }
        catch (err) {
            res.status(400).json({ error: err.message });
        }
    });
    // Authenticated, read-only migration export. Never mutates or deletes the server vault.
    app.get('/api/local-migration/export', founderAuth_1.requireFounderAuth, (_req, res) => {
        try {
            const snapshot = store.exportMigrationSnapshot();
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Content-Disposition', 'attachment; filename="founder-vault-migration-v1.json"');
            res.json({
                format: 'vedaflow-founder-vault-migration-v1',
                exportedAt: new Date().toISOString(),
                packs: Object.entries(snapshot.packs),
                syncHistory: snapshot.syncHistory,
                resolvedEmailIds: snapshot.resolvedEmailIds,
                auditLog: snapshot.auditLog,
            });
        }
        catch {
            res.status(500).json({ error: 'Migration export failed' });
        }
    });
    app.get('/api/vedapack/list', founderAuth_1.requireFounderAuth, (_req, res) => {
        res.json({ packs: syncService.listPacks(), stats: syncService.getStorageStats() });
    });
    // 7. Main VedaFlow Push
    app.post('/api/sync/push/:packId', founderAuth_1.requireFounderAuth, async (req, res) => {
        try {
            const record = await syncService.pushToMainVedaFlow(req.params.packId);
            store.appendAudit('MAIN_APP_SYNC', env_1.env.FOUNDER_EMAIL, `Push ${req.params.packId}: ${record.status} (${record.responseMessage})`);
            res.json(record);
        }
        catch (err) {
            res.status(400).json({ error: err.message });
        }
    });
    app.get('/api/sync/history', founderAuth_1.requireFounderAuth, (_req, res) => {
        res.json({ history: syncService.getSyncHistory() });
    });
    // 8. Immutable Audit Trail & CSV Compliance Export
    app.get('/api/audit/logs', founderAuth_1.requireFounderAuth, (_req, res) => {
        res.json({ logs: store.getAuditLog() });
    });
    app.get('/api/audit/verify', founderAuth_1.requireFounderAuth, (_req, res) => {
        res.json(store.verifyAuditChain());
    });
    app.get('/api/audit/export.csv', founderAuth_1.requireFounderAuth, (_req, res) => {
        const csv = store.exportInventoryCsv();
        store.appendAudit('COMPLIANCE_CSV_EXPORTED', env_1.env.FOUNDER_EMAIL, 'Exported VedaPack inventory CSV');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="vedaflow-vault-inventory.csv"');
        res.send(csv);
    });
    // Never leak internals: body-parser / multer errors keep their 4xx status, everything else is a bare 500.
    app.use((err, _req, res, _next) => {
        const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
        res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Bad request' });
    });
    return app;
}
