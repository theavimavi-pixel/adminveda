import { runThreeAgentPipeline } from './services/masterScriptureAgent';
import { createBiometricAuthRouter } from './routes/biometricAuth';
import { createBookVaultRouter } from './routes/bookVault';
import { createVedaCipherSyncRouter } from './routes/vedaCipherSync';
import { createReviewRouter } from './routes/review';
import { createSearchRouter } from './routes/search';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import multer from 'multer';
import { z } from 'zod';
import { env } from './config/env';
import {
  clearFounderSessionCookie,
  issueFounderSessionCookie,
  requireFounderAuth,
  verifyFounderCredentials,
  verifyFounderPasscode,
  verifySessionCookie,
} from './middleware/founderAuth';
import { analyzeBookText } from './services/bookAnalyzer';
import { DriveAutoSyncScheduler } from './services/driveScheduler';
import { DriveNetwork } from './services/driveNetwork';
import { CompanyEmail, GoogleWorkspaceService } from './services/googleWorkspaceService';
import { MainAppSyncService } from './services/mainAppSyncService';
import { VaultStore } from './services/vaultStore';
import {
  compressToVedaPack,
  decodeSegment,
  decompressFromVedaPack,
  sha256Hex,
} from './services/vedaPackCodec';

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

function classifyPriority(email: CompanyEmail): 'P0-Urgent' | 'P1-High' | 'P2-Normal' {
  const hay = `${email.subject} ${email.body}`.toLowerCase();
  if (/security|breach|citation|mismatch|corrupt|down|payment failed|fraud|urgent/i.test(hay)) {
    return 'P0-Urgent';
  }
  if (/institution|university|api key|enterprise|billing|invoice/i.test(hay)) {
    return 'P1-High';
  }
  return 'P2-Normal';
}

export function createFounderAdminApp(options?: { dataDir?: string }) {
  const app = express();
  app.set('trust proxy', 1);
  const store = new VaultStore(options?.dataDir);
  const googleService = new GoogleWorkspaceService(options?.dataDir);
  const syncService = new MainAppSyncService(store);
  const network = new DriveNetwork(googleService, store, options?.dataDir);
  const restoreToken = async (token: string) => {
    const d = await decompressFromVedaPack(token, env.VEDAPACK_SECRET_KEY);
    syncService.storePack(await compressToVedaPack(d.text, d.metadata, { encrypt: d.encrypted, secretKey: env.VEDAPACK_SECRET_KEY }));
  };
  if (env.NODE_ENV !== 'test') network.start(restoreToken);

  const scheduler = new DriveAutoSyncScheduler(async () => {
    const files = await googleService.listDriveBooks();
    let imported = 0;
    let skippedDuplicates = 0;

    const failed: string[] = [];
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
      const nfcSha = sha256Hex(Buffer.from(text.normalize('NFC'), 'utf8'));
      if (syncService.findDuplicate(nfcSha)) {
        skippedDuplicates++;
        continue;
      }
      const analysis = analyzeBookText(text);
      const pack = await compressToVedaPack(
        text,
        {
          title: analysis.citationMeta?.detectedGranthTitle || name.replace(/\.[^.]+$/, ''),
          sourceFile: name,
          driveFileId: file.id,
          language: analysis.suggestedLanguage,
          author: analysis.citationMeta?.detectedAcharyaOrAuthor || 'Personal Google Drive Auto-Sync',
          epistemologicalCategory: 'traditional_interpretation',
        },
        { encrypt: true, secretKey: env.VEDAPACK_SECRET_KEY }
      );
      syncService.storePack(pack);
      imported++;
     } catch (err) {
      failed.push(`${file.name}: ${(err as Error).message}`);
     }
    }

    store.appendAudit(
      'DRIVE_AUTO_SYNC',
      'scheduler',
      `Imported ${imported} new book(s), skipped ${skippedDuplicates} duplicate(s).`
    );
    return { imported, skippedDuplicates, failed };
  });

  const ALLOWED_UPLOAD_EXT = new Set(['.pdf', '.docx', '.txt', '.md', '.csv', '.json', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.vpack']);
  const upload = multer({
    dest: path.join(os.tmpdir(), 'vedaflow-founder-uploads'),
    limits: { fileSize: 500 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      cb(null, ALLOWED_UPLOAD_EXT.has(path.extname(file.originalname).toLowerCase()));
    },
  });

  // Pending Google OAuth `state` values (anti login-CSRF), valid for 10 minutes.
  const oauthStates = new Map<string, number>();

  const extraOrigins = env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  const requestOrigin = (req: express.Request) => `${req.protocol}://${req.get('host')}`;

  app.disable('x-powered-by');
  app.use(
    helmet({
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
    })
  );
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || extraOrigins.includes(origin)),
      credentials: true,
    })
  );
  app.use(cookieParser());

  // Behind Cloudflare: the public tunnel hostname is useless on its own. /api only answers when the Worker adds this secret.
  if (env.PROXY_SECRET) {
    app.use('/api', (req, res, next) => {
      const given = Buffer.from(req.get('x-proxy-secret') ?? '');
      const want = Buffer.from(env.PROXY_SECRET);
      if (req.path === '/health' || (given.length === want.length && crypto.timingSafeEqual(given, want))) {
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
    if (env.PROXY_SECRET) {
      const given = Buffer.from(req.get('x-proxy-secret') ?? '');
      const want = Buffer.from(env.PROXY_SECRET);
      if (given.length === want.length && crypto.timingSafeEqual(given, want)) {
        next();
        return;
      }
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
  app.use('/api/vedapack', express.json({ limit: '50mb' }));
  app.use('/api/vedacipher', express.json({ limit: '50mb' }));
  app.use(express.json({ limit: '1mb' }));

  // Brute-force protection: 10 failed logins / 15 min / IP (successful logins do not count).
  app.use(
    ['/api/auth/login', '/api/founder/auth', '/api/auth/biometric/verify'],
    rateLimit({
      windowMs: 15 * 60_000,
      max: 10,
      standardHeaders: true,
      legacyHeaders: false,
      skipSuccessfulRequests: true,
      message: { error: 'Too many failed attempts. Try again later.' },
    })
  );

  // Strict path-parameter shapes (pack ids look like vp_<12 hex>; Drive ids are url-safe).
  app.param('packId', (_req, res, next, value) => {
    if (/^vp_[a-f0-9]{12}$/.test(String(value))) next();
    else res.status(400).json({ error: 'Invalid pack id' });
  });
  app.param('fileId', (_req, res, next, value) => {
    if (/^[A-Za-z0-9_-]{5,100}$/.test(String(value))) next();
    else res.status(400).json({ error: 'Invalid file id' });
  });
  app.use(
    '/api',
    rateLimit({
      windowMs: 60_000,
      max: 150,
      standardHeaders: true,
      legacyHeaders: false,
    })
  );

  const publicDir = path.resolve(__dirname, '../public');
  app.use(express.static(publicDir));

  app.use('/v1', rateLimit({ windowMs: 60_000, max: env.SEARCH_RATE_PER_MIN }), createSearchRouter(env.MAIN_APP_API_KEY, store, env.VEDAPACK_SECRET_KEY));
  if (env.DRIVE_AUTO_SYNC_MINUTES > 0) {
    scheduler.start(env.DRIVE_AUTO_SYNC_MINUTES);
    void scheduler.triggerNow();
  }
  app.use('/api/bookvault/review', requireFounderAuth, createReviewRouter(store, env.VEDAPACK_SECRET_KEY));
  app.use('/api/bookvault', requireFounderAuth, createBookVaultRouter(env.VEDAPACK_SECRET_KEY, (b, n, m) => googleService.extractTextFromBuffer(b, n, m)));
  app.use('/api/vedacipher', requireFounderAuth, createVedaCipherSyncRouter(googleService, store));

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'vedaflow-founder-admin',
      vedaPackVersion: 2,
      featuresCount: 10,
      node: process.version,
    });
  });

  // 1. Founder Auth + Audit (Supports 8-Digit ETN-style Passcode AND Legacy Email/Password)
  const handlePasscodeLogin = (req: express.Request, res: express.Response) => {
    const schema = z.object({ passcode: z.string().regex(/^\d{8,12}$/, 'Passcode must be 8 to 12 digits') });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid passcode format' });
      return;
    }
    if (!verifyFounderPasscode(parsed.data.passcode)) {
      store.appendAudit('LOGIN_FAILED', env.FOUNDER_EMAIL, 'Invalid 8-digit founder passcode attempt');
      res.status(401).json({ error: 'Invalid founder passcode' });
      return;
    }
    issueFounderSessionCookie(res, env.FOUNDER_EMAIL);
    store.appendAudit('LOGIN_SUCCESS', env.FOUNDER_EMAIL, 'Founder authenticated via 8-Digit Passcode');
    res.json({ authenticated: true, email: env.FOUNDER_EMAIL, method: 'passcode' });
  };

  app.post('/api/founder/auth', handlePasscodeLogin);

  app.post('/api/auth/login', (req, res) => {
    if (typeof req.body?.passcode === 'string') {
      handlePasscodeLogin(req, res);
      return;
    }
    const schema = z.object({ email: z.string().email(), password: z.string().min(1) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid 8-digit passcode or email/password required' });
      return;
    }
    if (!verifyFounderCredentials(parsed.data.email, parsed.data.password)) {
      store.appendAudit('LOGIN_FAILED', parsed.data.email, 'Invalid founder credentials attempt');
      res.status(401).json({ error: 'Invalid founder credentials' });
      return;
    }
    issueFounderSessionCookie(res, env.FOUNDER_EMAIL);
    store.appendAudit('LOGIN_SUCCESS', env.FOUNDER_EMAIL, 'Founder authenticated to Command Center');
    res.json({ authenticated: true, email: env.FOUNDER_EMAIL, method: 'credentials' });
  });

  app.post('/api/auth/logout', (_req, res) => {
    clearFounderSessionCookie(res);
    store.appendAudit('LOGOUT', env.FOUNDER_EMAIL, 'Founder session terminated');
    res.json({ authenticated: false });
  });

  app.get('/api/auth/me', (req, res) => {
    const session = verifySessionCookie(req.cookies?.vf_founder_session);
    if (!session) {
      res.json({ authenticated: false, demoHintEmail: env.DEMO_MODE ? env.FOUNDER_EMAIL : undefined });
      return;
    }
    res.json({ authenticated: true, email: session.email });
  });
app.use('/api/auth/biometric', createBiometricAuthRouter(store, options?.dataDir));
  

  // 2. Dashboard Stats + Main App Telemetry
  app.get('/api/dashboard/stats', requireFounderAuth, async (_req, res) => {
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
        mainAppTarget: env.VEDAFLOW_MAIN_API_URL,
        mainAppApiKeyConfigured: Boolean(env.VEDAFLOW_ADMIN_API_KEY),
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/sync/main-health', requireFounderAuth, async (_req, res) => {
    const health = await syncService.checkMainAppHealth();
    res.json(health);
  });

  // 3. Google Workspace OAuth
  app.get('/api/google/status', requireFounderAuth, async (_req, res) => {
    await googleService.ensureReady();
    res.json(googleService.getStatus());
  });

  app.get('/api/google/auth-url', requireFounderAuth, (_req, res) => {
    try {
      const now = Date.now();
      for (const [k, exp] of oauthStates) if (exp < now) oauthStates.delete(k);
      const state = crypto.randomBytes(16).toString('hex');
      oauthStates.set(state, now + 10 * 60_000);
      res.json({ url: googleService.getAuthUrl(state) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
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
      store.appendAudit('GOOGLE_CONNECTED', env.FOUNDER_EMAIL, `Connected personal Google account ${email}`);
      res.redirect('/dashboard.html?google=connected');
    } catch (err) {
      res.status(500).send(`Google OAuth failed: ${(err as Error).message}`);
    }
  });

  // 4. Smart Email Triage, Templates & Resolve Status
  app.get('/api/mail/templates', requireFounderAuth, (_req, res) => {
    res.json({ templates: REPLY_TEMPLATES });
  });

  app.get('/api/mail/inbox', requireFounderAuth, async (req, res) => {
    const cat = req.query.category === 'support' || req.query.category === 'report' ? req.query.category : 'all';
    try {
      const raw = await googleService.listCompanyEmails(cat);
      const emails = raw.map((e) => ({
        ...e,
        priority: classifyPriority(e),
        resolved: store.isEmailResolved(e.id),
      }));
      res.json({ emails });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/mail/resolve', requireFounderAuth, (req, res) => {
    const schema = z.object({ emailId: z.string().min(1), resolved: z.boolean() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'emailId and resolved boolean required' });
      return;
    }
    store.setEmailResolved(parsed.data.emailId, parsed.data.resolved);
    store.appendAudit(
      parsed.data.resolved ? 'EMAIL_RESOLVED' : 'EMAIL_REOPENED',
      env.FOUNDER_EMAIL,
      `Email ${parsed.data.emailId} marked ${parsed.data.resolved ? 'resolved' : 'open'}`
    );
    res.json({ emailId: parsed.data.emailId, resolved: parsed.data.resolved });
  });

  app.post('/api/mail/reply', requireFounderAuth, async (req, res) => {
    const schema = z.object({
      to: z.string().min(3),
      subject: z.string().min(1),
      body: z.string().min(1),
      threadId: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid reply payload' });
      return;
    }
    try {
      const result = await googleService.sendReplyEmail(
        parsed.data.to,
        parsed.data.subject,
        parsed.data.body,
        parsed.data.threadId
      );
      store.appendAudit('EMAIL_REPLIED', env.FOUNDER_EMAIL, `Replied to ${parsed.data.to} (${parsed.data.subject})`);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // 5. Google Drive Books + Auto-Sync Scheduler
  app.get('/api/drive/files', requireFounderAuth, async (_req, res) => {
    try {
      const files = await googleService.listDriveBooks();
      res.json({ files });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/drives', requireFounderAuth, (_req, res) => res.json(network.status()));
  app.post('/api/drives/recover', requireFounderAuth, async (_req, res) => {
    const r = await network.recover(restoreToken);
    store.appendAudit('DRIVES_RECOVERED', env.FOUNDER_EMAIL, `Agents restored ${r.restored.length} pack(s) from drives`);
    res.json(r);
  });
  app.post('/api/drives/sync', requireFounderAuth, async (_req, res) => res.json(await network.syncOnce()));
  app.get('/api/drive/scheduler', requireFounderAuth, (_req, res) => {
    res.json(scheduler.getStatus());
  });

  app.post('/api/drive/scheduler/start', requireFounderAuth, (req, res) => {
    const minutes = Number(req.body?.intervalMinutes ?? 15);
    const status = scheduler.start(minutes);
    store.appendAudit('SCHEDULER_STARTED', env.FOUNDER_EMAIL, `Drive auto-sync every ${status.intervalMinutes}m`);
    res.json(status);
  });

  app.post('/api/drive/scheduler/stop', requireFounderAuth, (_req, res) => {
    const status = scheduler.stop();
    store.appendAudit('SCHEDULER_STOPPED', env.FOUNDER_EMAIL, 'Drive auto-sync paused');
    res.json(status);
  });

  app.post('/api/drive/scheduler/run-now', requireFounderAuth, async (_req, res) => {
    const status = await scheduler.triggerNow();
    res.json(status);
  });

  app.post('/api/drive/import/:fileId', requireFounderAuth, async (req, res) => {
    try {
      const { name, text } = await googleService.downloadAndExtractDriveFile(req.params.fileId);
      const analysis = analyzeBookText(text);
      const nfcSha = sha256Hex(Buffer.from(text.normalize('NFC'), 'utf8'));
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

      const pack = await compressToVedaPack(
        text,
        {
          title: (req.body?.title as string) || analysis.citationMeta?.detectedGranthTitle || name.replace(/\.[^.]+$/, ''),
          sourceFile: name,
          driveFileId: req.params.fileId,
          language: (req.body?.language as string) || analysis.suggestedLanguage,
          author: (req.body?.author as string) || analysis.citationMeta?.detectedAcharyaOrAuthor || 'Personal Google Drive Vault',
          epistemologicalCategory: req.body?.epistemologicalCategory || 'traditional_interpretation',
        },
        { encrypt: req.body?.encrypt !== false, secretKey: env.VEDAPACK_SECRET_KEY }
      );
      const { packId, duplicate } = syncService.storePack(pack);
      store.appendAudit(
        'DRIVE_BOOK_IMPORTED',
        env.FOUNDER_EMAIL,
        `Imported "${pack.metadata.title}" (${pack.segmentCount} segs, ${pack.compressionSavingsPercent}% saved)`
      );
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
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // 6. VedaPack Direct Compress, Duplicate Guard, Download .vpack Backup & Restore
  app.post('/api/vedapack/compress', requireFounderAuth, upload.single('file'), async (req, res) => {
    const tempPath = req.file?.path;
    try {
      let text = typeof req.body?.text === 'string' ? req.body.text : '';
      let sourceFile = 'direct-text.txt';

      if (req.file && tempPath) {
        sourceFile = req.file.originalname;
        const fileBuf = await fs.readFile(tempPath);
        text = await googleService.extractTextFromBuffer(
          fileBuf,
          req.file.originalname,
          req.file.mimetype
        );
      }

      if (!text.trim()) {
        res.status(400).json({ error: 'Provide either a book file (PDF/DOCX/TXT/MD, up to 500 MB) or text content' });
        return;
      }

      const analysis = analyzeBookText(text);
      const nfcSha = sha256Hex(Buffer.from(text.normalize('NFC'), 'utf8'));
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
      const pack = await compressToVedaPack(
        text,
        {
          title: (req.body?.title as string) || analysis.citationMeta?.detectedGranthTitle || sourceFile.replace(/\.[^.]+$/, ''),
          sourceFile,
          language: (req.body?.language as string) || analysis.suggestedLanguage,
          author: (req.body?.author as string) || analysis.citationMeta?.detectedAcharyaOrAuthor || 'Founder Upload',
          epistemologicalCategory: req.body?.epistemologicalCategory || 'traditional_interpretation',
        },
        { encrypt, secretKey: env.VEDAPACK_SECRET_KEY }
      );
      const { packId, duplicate } = syncService.storePack(pack);
      store.appendAudit(
        'VEDAPACK_CREATED',
        env.FOUNDER_EMAIL,
        `Packed "${pack.metadata.title}" (${pack.originalBytes}B -> ${pack.compressedBinaryBytes}B, ${pack.compressionSavingsPercent}% saved)`
      );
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
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    } finally {
      if (tempPath) {
        await fs.unlink(tempPath).catch(() => undefined);
      }
    }
  });

  app.get('/api/vedapack/:packId/download', requireFounderAuth, (req, res) => {
    const pack = syncService.getPack(req.params.packId);
    if (!pack) {
      res.status(404).json({ error: 'VedaPack not found' });
      return;
    }
    const safeName = pack.metadata.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60) || req.params.packId;
    store.appendAudit('VEDAPACK_BACKUP_DOWNLOADED', env.FOUNDER_EMAIL, `Downloaded .vpack backup for ${req.params.packId}`);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.vpack"`);
    res.send(pack.token);
  });

  app.post('/api/vedapack/restore', requireFounderAuth, async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!token) {
      res.status(400).json({ error: 'Provide .vpack token string to restore' });
      return;
    }
    try {
      const decoded = await decompressFromVedaPack(token, env.VEDAPACK_SECRET_KEY);
      const pack = await compressToVedaPack(decoded.text, decoded.metadata, {
        encrypt: decoded.encrypted,
        secretKey: env.VEDAPACK_SECRET_KEY,
      });
      const { packId, duplicate } = syncService.storePack(pack);
      store.appendAudit('VEDAPACK_RESTORED', env.FOUNDER_EMAIL, `Restored verified .vpack ${packId} (${decoded.metadata.title})`);
      res.json({
        packId,
        duplicate,
        restored: true,
        integrityVerified: decoded.integrityVerified,
        sha256: decoded.sha256,
        merkleRoot: decoded.merkleRoot,
        title: decoded.metadata.title,
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/vedapack/:packId/segment/:index', requireFounderAuth, async (req, res) => {
    const pack = syncService.getPack(req.params.packId);
    const idx = Number(req.params.index);
    if (!pack || Number.isNaN(idx) || idx < 0 || idx >= pack.segments.length) {
      res.status(404).json({ error: 'Pack or segment not found' });
      return;
    }
    try {
      const seg = pack.segments[idx];
      const text = await decodeSegment(seg, env.VEDAPACK_SECRET_KEY);
      res.json({ index: idx, totalSegments: pack.segmentCount, sha256: seg.sha256, text });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/vedapack/verify', requireFounderAuth, async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!token) {
      res.status(400).json({ error: 'VedaPack v2 token required' });
      return;
    }
    try {
      const decoded = await decompressFromVedaPack(token, env.VEDAPACK_SECRET_KEY);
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
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Authenticated, read-only migration export. Never mutates or deletes the server vault.
  app.get('/api/local-migration/export', requireFounderAuth, (_req, res) => {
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
    } catch {
      res.status(500).json({ error: 'Migration export failed' });
    }
  });

  app.get('/api/vedapack/list', requireFounderAuth, (_req, res) => {
    res.json({ packs: syncService.listPacks(), stats: syncService.getStorageStats() });
  });

  // 7. Main VedaFlow Push
  app.post('/api/sync/push/:packId', requireFounderAuth, async (req, res) => {
    try {
      const record = await syncService.pushToMainVedaFlow(req.params.packId);
      store.appendAudit('MAIN_APP_SYNC', env.FOUNDER_EMAIL, `Push ${req.params.packId}: ${record.status} (${record.responseMessage})`);
      res.json(record);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/sync/history', requireFounderAuth, (_req, res) => {
    res.json({ history: syncService.getSyncHistory() });
  });

  // 8. Immutable Audit Trail & CSV Compliance Export
  app.get('/api/audit/logs', requireFounderAuth, (_req, res) => {
    res.json({ logs: store.getAuditLog() });
  });

  app.get('/api/audit/verify', requireFounderAuth, (_req, res) => {
    res.json(store.verifyAuditChain());
  });

  app.get('/api/audit/export.csv', requireFounderAuth, (_req, res) => {
    const csv = store.exportInventoryCsv();
    store.appendAudit('COMPLIANCE_CSV_EXPORTED', env.FOUNDER_EMAIL, 'Exported VedaPack inventory CSV');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="vedaflow-vault-inventory.csv"');
    res.send(csv);
  });

  // Never leak internals: body-parser / multer errors keep their 4xx status, everything else is a bare 500.

  app.post('/api/master-intelligence/pipeline', requireFounderAuth, async (req, res) => {
    try {
      const result = await runThreeAgentPipeline({
        bookId: String(req.body?.bookId ?? 'granth'),
        bookTitle: String(req.body?.bookTitle ?? 'Sanatan Granth'),
        shlokas: Array.isArray(req.body?.shlokas) ? req.body.shlokas : [],
        useOpenSourceAgent: Boolean(req.body?.useOpenSourceAgent),
        ossTask: req.body?.ossTask,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/master-intelligence/approve', requireFounderAuth, (req, res) => {
    const uid = String(req.body?.uid ?? '');
    const fields = (req.body?.fields && typeof req.body.fields === 'object') ? req.body.fields : {};
    store.appendAudit('FIELD_APPROVAL_UPDATED', env.FOUNDER_EMAIL, 'UID ' + uid + ' approved fields: ' + Object.keys(fields).join(','));
    res.json({ ok: true, uid, fields, approvedAt: new Date().toISOString() });
  });

  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Bad request' });
  });

  return app;
}
