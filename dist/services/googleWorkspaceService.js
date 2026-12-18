"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.GoogleWorkspaceService = void 0;
const node_stream_1 = require("node:stream");
const node_crypto_1 = __importDefault(require("node:crypto"));
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const googleapis_1 = require("googleapis");
const mammoth_1 = __importDefault(require("mammoth"));
const pdf_parse_1 = __importDefault(require("pdf-parse"));
const tesseract_js_1 = require("tesseract.js");
const env_1 = require("../config/env");
const bookAnalyzer_1 = require("./bookAnalyzer");
const cloudflareEdgeSync_1 = require("./cloudflareEdgeSync");
const SCOPES = [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/drive.readonly',
];
const OAUTH_D1_KEY = 'primary_google_oauth';
class GoogleWorkspaceService {
    oauth2Client = new googleapis_1.google.auth.OAuth2(env_1.env.GOOGLE_CLIENT_ID || 'unconfigured', env_1.env.GOOGLE_CLIENT_SECRET || 'unconfigured', env_1.env.GOOGLE_REDIRECT_URI);
    connected = false;
    connectedEmail = null;
    tokenPersistence = 'none';
    cachedTokens = {};
    tokenFilePath;
    hydratePromise = null;
    constructor(dataDir) {
        const dir = dataDir ?? node_path_1.default.resolve(process.cwd(), 'data');
        node_fs_1.default.mkdirSync(dir, { recursive: true });
        this.tokenFilePath = node_path_1.default.join(dir, 'google-personal-tokens.enc');
        this.loadPersistedTokensFromDisk();
        // Preserve refresh_token across automatic access_token refreshes; only write to D1 if refresh_token changes
        this.oauth2Client.on('tokens', (newTokens) => {
            const incoming = newTokens;
            const prevRefresh = this.cachedTokens.refresh_token;
            const merged = {
                ...this.cachedTokens,
                ...incoming,
                ...(prevRefresh && !incoming.refresh_token ? { refresh_token: prevRefresh } : {}),
            };
            this.cachedTokens = merged;
            const email = this.connectedEmail ?? env_1.env.FOUNDER_EMAIL;
            this.persistTokensToDisk(merged, email);
            if (incoming.refresh_token && incoming.refresh_token !== prevRefresh && this.canUseD1Persistence()) {
                void this.persistTokensToD1(merged, email);
            }
        });
    }
    canUseD1Persistence() {
        return env_1.env.NODE_ENV !== 'test' && (0, cloudflareEdgeSync_1.isD1Configured)();
    }
    resolveCipherKey(source) {
        const master = env_1.env.VEDA_MASTER_KEY.trim();
        if (source !== 'vp' && /^[0-9a-fA-F]{64}$/.test(master)) {
            return { source: 'master', key: Buffer.from(master, 'hex') };
        }
        return {
            source: 'vp',
            key: node_crypto_1.default.createHash('sha256').update(env_1.env.VEDAPACK_SECRET_KEY, 'utf8').digest(),
        };
    }
    encryptEnvelope(payloadObj) {
        const { source, key } = this.resolveCipherKey();
        const iv = node_crypto_1.default.randomBytes(12);
        const cipher = node_crypto_1.default.createCipheriv('aes-256-gcm', key, iv);
        const plain = Buffer.from(JSON.stringify(payloadObj), 'utf8');
        const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
        const tag = cipher.getAuthTag();
        return `v1:${source}:${Buffer.concat([iv, tag, enc]).toString('base64url')}`;
    }
    decryptEnvelope(encoded) {
        const trimmed = encoded.trim();
        let keySource = 'vp';
        let b64 = trimmed;
        if (trimmed.startsWith('v1:master:')) {
            keySource = 'master';
            b64 = trimmed.slice('v1:master:'.length);
        }
        else if (trimmed.startsWith('v1:vp:')) {
            keySource = 'vp';
            b64 = trimmed.slice('v1:vp:'.length);
        }
        const raw = Buffer.from(b64, 'base64url');
        if (raw.length < 28)
            throw new Error('Invalid encrypted token payload');
        const { key } = this.resolveCipherKey(keySource);
        const decipher = node_crypto_1.default.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(12, 28));
        const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
        return JSON.parse(plain);
    }
    persistTokensToDisk(tokens, email) {
        try {
            node_fs_1.default.writeFileSync(this.tokenFilePath, this.encryptEnvelope({ email, tokens }), 'utf8');
        }
        catch {
            // Non-fatal on ephemeral or read-only disks
        }
    }
    loadPersistedTokensFromDisk() {
        try {
            if (!this.isConfigured() || !node_fs_1.default.existsSync(this.tokenFilePath))
                return;
            const parsed = this.decryptEnvelope(node_fs_1.default.readFileSync(this.tokenFilePath, 'utf8'));
            this.cachedTokens = parsed.tokens;
            this.oauth2Client.setCredentials(parsed.tokens);
            this.connected = true;
            this.connectedEmail = parsed.email;
            this.tokenPersistence = this.canUseD1Persistence() ? 'cloudflare_d1' : 'local_disk';
        }
        catch {
            this.connected = false;
        }
    }
    async persistTokensToD1(tokens, email) {
        if (!this.canUseD1Persistence())
            return false;
        try {
            await (0, cloudflareEdgeSync_1.executeD1Query)(`CREATE TABLE IF NOT EXISTS admin_oauth_tokens (
        account_key TEXT PRIMARY KEY,
        encrypted_payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`);
            const encryptedPayload = this.encryptEnvelope({ email, tokens });
            await (0, cloudflareEdgeSync_1.executeD1Query)(`INSERT INTO admin_oauth_tokens (account_key, encrypted_payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(account_key) DO UPDATE SET
           encrypted_payload = excluded.encrypted_payload,
           updated_at = excluded.updated_at;`, [OAUTH_D1_KEY, encryptedPayload, new Date().toISOString()]);
            return true;
        }
        catch {
            return false;
        }
    }
    /**
     * Restores encrypted OAuth tokens from Cloudflare D1 ONCE after a Render cold-start.
     * Cached in memory for the lifetime of the instance (0 extra D1 reads per request).
     */
    async ensureReady() {
        if (this.connected || !this.isConfigured())
            return;
        if (!this.hydratePromise) {
            this.hydratePromise = this.hydrateFromD1OrEnv().finally(() => {
                if (!this.connected)
                    this.hydratePromise = null;
            });
        }
        await this.hydratePromise;
    }
    async hydrateFromD1OrEnv() {
        if (this.canUseD1Persistence()) {
            try {
                const rows = await (0, cloudflareEdgeSync_1.executeD1Query)('SELECT encrypted_payload FROM admin_oauth_tokens WHERE account_key = ? LIMIT 1;', [OAUTH_D1_KEY]);
                const payload = rows[0]?.encrypted_payload;
                if (payload) {
                    const parsed = this.decryptEnvelope(payload);
                    this.cachedTokens = parsed.tokens;
                    this.oauth2Client.setCredentials(parsed.tokens);
                    this.connected = true;
                    this.connectedEmail = parsed.email;
                    this.tokenPersistence = 'cloudflare_d1';
                    this.persistTokensToDisk(parsed.tokens, parsed.email);
                    return;
                }
            }
            catch {
                // Table may not exist yet before first OAuth connect
            }
        }
        const envRefresh = env_1.env.GOOGLE_REFRESH_TOKEN.trim();
        if (envRefresh) {
            const tokens = { refresh_token: envRefresh };
            this.cachedTokens = tokens;
            this.oauth2Client.setCredentials(tokens);
            this.connected = true;
            this.connectedEmail = env_1.env.FOUNDER_EMAIL;
            this.tokenPersistence = 'env_refresh_token';
        }
    }
    isConfigured() {
        return Boolean(env_1.env.GOOGLE_CLIENT_ID && env_1.env.GOOGLE_CLIENT_SECRET);
    }
    getStatus() {
        return {
            accountType: 'personal_gmail',
            oauthConfigured: this.isConfigured(),
            connected: this.connected,
            connectedEmail: this.connectedEmail,
            tokenPersistence: this.tokenPersistence,
            demoMode: env_1.env.DEMO_MODE && !this.connected,
            driveFolderId: env_1.env.GOOGLE_DRIVE_FOLDER_ID || 'root (set GOOGLE_DRIVE_FOLDER_ID to isolate VedaFlow-Books)',
        };
    }
    getAuthUrl(state) {
        if (!this.isConfigured()) {
            throw new Error('GOOGLE_CLIENT_ID aur GOOGLE_CLIENT_SECRET .env mein daalein (Free Personal Gmail OAuth — Google Workspace ki zaroorat nahi hai).');
        }
        return this.oauth2Client.generateAuthUrl({
            access_type: 'offline',
            prompt: 'consent',
            scope: SCOPES,
            ...(state ? { state } : {}),
        });
    }
    async handleOAuthCallback(code) {
        const { tokens } = await this.oauth2Client.getToken(code);
        const merged = {
            ...this.cachedTokens,
            ...tokens,
            ...(this.cachedTokens.refresh_token && !tokens.refresh_token
                ? { refresh_token: this.cachedTokens.refresh_token }
                : {}),
        };
        this.cachedTokens = merged;
        this.oauth2Client.setCredentials(merged);
        const gmail = googleapis_1.google.gmail({ version: 'v1', auth: this.oauth2Client });
        const profile = await gmail.users.getProfile({ userId: 'me' });
        this.connected = true;
        this.connectedEmail = profile.data.emailAddress ?? env_1.env.FOUNDER_EMAIL;
        this.persistTokensToDisk(merged, this.connectedEmail);
        const savedToD1 = await this.persistTokensToD1(merged, this.connectedEmail);
        this.tokenPersistence = savedToD1 ? 'cloudflare_d1' : 'local_disk';
        return { email: this.connectedEmail };
    }
    async listCompanyEmails(category) {
        await this.ensureReady();
        if (this.connected) {
            const gmail = googleapis_1.google.gmail({ version: 'v1', auth: this.oauth2Client });
            // Strictly filter personal Gmail so bank/shopping/personal emails NEVER leak into VedaFlow dashboard
            const query = category === 'support'
                ? env_1.env.GMAIL_SUPPORT_QUERY
                : category === 'report'
                    ? env_1.env.GMAIL_REPORT_QUERY
                    : `(${env_1.env.GMAIL_SUPPORT_QUERY}) OR (${env_1.env.GMAIL_REPORT_QUERY})`;
            const listRes = await gmail.users.messages.list({
                userId: 'me',
                q: query,
                maxResults: 25,
            });
            const messages = listRes.data.messages ?? [];
            const results = [];
            for (const msg of messages) {
                if (!msg.id)
                    continue;
                const full = await gmail.users.messages.get({
                    userId: 'me',
                    id: msg.id,
                    format: 'full',
                });
                const headers = full.data.payload?.headers ?? [];
                const getHeader = (name) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? '';
                const subject = getHeader('Subject') || '(No Subject)';
                const from = getHeader('From') || 'Unknown';
                const date = getHeader('Date') || new Date().toISOString();
                const isReport = /report|bug|citation|abuse|error|flag/i.test(subject + ' ' + (full.data.snippet ?? ''));
                const bodyData = full.data.payload?.body?.data ??
                    full.data.payload?.parts?.find((p) => p.mimeType === 'text/plain')?.body?.data ??
                    '';
                const decodedBody = bodyData
                    ? Buffer.from(bodyData, 'base64url').toString('utf8')
                    : full.data.snippet ?? '';
                results.push({
                    id: msg.id,
                    threadId: full.data.threadId ?? msg.id,
                    category: isReport ? 'report' : 'support',
                    from,
                    subject,
                    snippet: full.data.snippet ?? '',
                    body: decodedBody,
                    date,
                    unread: (full.data.labelIds ?? []).includes('UNREAD'),
                    source: 'personal_gmail_live',
                });
            }
            return results;
        }
        if (!env_1.env.DEMO_MODE) {
            return [];
        }
        const demoEmails = [
            {
                id: 'demo-sup-1',
                threadId: 'thr-sup-1',
                category: 'support',
                from: 'dr.sharma@university.edu.in',
                subject: '[VedaFlow Support] Institution Plan API Key & University Corpus Onboarding',
                snippet: 'Namaste team, humne Institution plan liya hai. Humein apne Sanskrit department ke liye API key setup mein madad chahiye.',
                body: 'Namaste VedaFlow Team,\n\nHumne Institution Plan activate kiya hai aur apne Sanskrit research department ke 40 scholars ko onboard karna chahte hain. Kya aap humein X-API-Key setup aur custom corpus review workflow guide kar sakte hain?\n\nDhanyavaad,\nDr. A. Sharma',
                date: new Date(Date.now() - 3600_000 * 2).toISOString(),
                unread: true,
                source: 'demo_sandbox',
            },
            {
                id: 'demo-rep-1',
                threadId: 'thr-rep-1',
                category: 'report',
                from: 'scholar.reviewer@gmail.com',
                subject: '[VedaFlow Report] Citation Edition Mismatch Flagged in Draft Upload #42',
                snippet: 'Draft document #42 mein edition year missing hai. Approve karne se pehle critical edition verify karna zaroori hai.',
                body: 'Hello Founder,\n\nAutomated Citation Report: Pending document #42 mein publisher/edition metadata incomplete hai. VedaFlow strict editorial policy ke anusaar isay approve karne se pehle original critical edition verify kiya jaaye.\n\nStatus: Quarantined in pending_review.',
                date: new Date(Date.now() - 3600_000 * 5).toISOString(),
                unread: true,
                source: 'demo_sandbox',
            },
            {
                id: 'demo-sup-2',
                threadId: 'thr-sup-2',
                category: 'support',
                from: 'ananya.verma@gmail.com',
                subject: '[VedaFlow Support] Scholar Plan Invoice Receipt',
                snippet: 'Hi, mujhe apne ₹999 Scholar plan invoice par college reimbursement ke liye receipt chahiye.',
                body: 'Hi Support,\n\nMaine aaj Scholar monthly plan (₹999) liya hai. Mujhe apne research grant reimbursement ke liye PDF invoice copy chahiye.\n\nThanks,\nAnanya',
                date: new Date(Date.now() - 3600_000 * 14).toISOString(),
                unread: false,
                source: 'demo_sandbox',
            },
        ];
        return category === 'all' ? demoEmails : demoEmails.filter((e) => e.category === category);
    }
    async sendReplyEmail(to, subject, body, threadId) {
        await this.ensureReady();
        if (this.connected) {
            const gmail = googleapis_1.google.gmail({ version: 'v1', auth: this.oauth2Client });
            const rawMessage = [
                `To: ${to}`,
                `Subject: ${subject.startsWith('Re:') ? subject : `Re: ${subject}`}`,
                'Content-Type: text/plain; charset="UTF-8"',
                '',
                body,
            ].join('\r\n');
            const res = await gmail.users.messages.send({
                userId: 'me',
                requestBody: {
                    raw: Buffer.from(rawMessage, 'utf8').toString('base64url'),
                    threadId,
                },
            });
            return { sent: true, mode: 'personal_gmail_live', messageId: res.data.id };
        }
        return {
            sent: true,
            mode: 'demo_sandbox',
            messageId: `demo-reply-${Date.now()}`,
            note: 'Demo mode reply logged. Connect your Personal @gmail.com to send live replies.',
        };
    }
    isLive() { return this.connected; }
    /** Folders other Drives shared with the admin account: found automatically, no folder IDs to type. */
    async listDriveNodes() {
        await this.ensureReady();
        const drive = googleapis_1.google.drive({ version: 'v3', auth: this.oauth2Client });
        const res = await drive.files.list({
            q: "mimeType='application/vnd.google-apps.folder' and sharedWithMe=true and trashed=false",
            pageSize: 50, fields: 'files(id,name,owners(emailAddress),capabilities(canAddChildren))',
            supportsAllDrives: true, includeItemsFromAllDrives: true,
        });
        return (res.data.files ?? []).map((f) => ({ id: f.id ?? '', name: f.name ?? 'Shared folder',
            owner: f.owners?.[0]?.emailAddress ?? 'unknown', canWrite: Boolean(f.capabilities?.canAddChildren) }));
    }
    async readReplicas(folderId, skip) {
        await this.ensureReady();
        const drive = googleapis_1.google.drive({ version: 'v3', auth: this.oauth2Client });
        const list = await drive.files.list({ q: `'${folderId}' in parents and name contains '.vpack' and trashed = false`,
            pageSize: 200, fields: 'files(id,name)', supportsAllDrives: true, includeItemsFromAllDrives: true });
        const out = [];
        for (const f of list.data.files ?? []) {
            const id = (f.name ?? '').replace(/\.vpack$/, '');
            if (!/^vp_[0-9a-f]+$/.test(id) || skip(id))
                continue;
            const res = await drive.files.get({ fileId: f.id ?? '', alt: 'media', supportsAllDrives: true }, { responseType: 'text' });
            out.push({ id, token: String(res.data) });
        }
        return out;
    }
    async uploadToFolder(folderId, name, data) {
        await this.ensureReady();
        const drive = googleapis_1.google.drive({ version: 'v3', auth: this.oauth2Client });
        await drive.files.create({ requestBody: { name, parents: [folderId] },
            media: { mimeType: 'application/octet-stream', body: node_stream_1.Readable.from(data) }, supportsAllDrives: true });
    }
    async listDriveBooks() {
        await this.ensureReady();
        if (this.connected) {
            const drive = googleapis_1.google.drive({ version: 'v3', auth: this.oauth2Client });
            // One or more root folders (comma separated, e.g. one shared from each of 5 Drives), with all subfolders.
            const FOLDER = 'application/vnd.google-apps.folder';
            const types = ['application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json', 'image/png', 'image/jpeg', 'image/webp', 'image/tiff',
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.google-apps.document']
                .map((t) => `mimeType='${t}'`).join(' or ');
            const list = async (q) => {
                const files = [];
                let pageToken;
                do {
                    const res = await drive.files.list({
                        q,
                        pageSize: 100,
                        pageToken,
                        fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime, webViewLink)',
                        supportsAllDrives: true,
                        includeItemsFromAllDrives: true,
                    });
                    files.push(...(res.data.files ?? []));
                    pageToken = res.data.nextPageToken ?? undefined;
                } while (pageToken);
                return files;
            };
            const queue = env_1.env.GOOGLE_DRIVE_FOLDER_ID.split(',').map((id) => id.trim()).filter((id) => /^[\w-]+$/.test(id));
            const found = queue.length ? [] : await list(`trashed = false and (${types})`);
            const seen = new Set();
            for (let i = 0; i < queue.length; i++) {
                if (seen.has(queue[i]))
                    continue;
                seen.add(queue[i]);
                for (const f of await list(`'${queue[i]}' in parents and trashed = false and (mimeType='${FOLDER}' or ${types})`)) {
                    if (f.mimeType === FOLDER)
                        queue.push(f.id ?? '');
                    else
                        found.push(f);
                }
            }
            return found.map((f) => ({
                id: f.id ?? '',
                name: f.name ?? 'Untitled',
                mimeType: f.mimeType ?? 'application/octet-stream',
                sizeBytes: Number(f.size ?? 0),
                modifiedTime: f.modifiedTime ?? new Date().toISOString(),
                webViewLink: f.webViewLink ?? undefined,
                source: 'personal_drive_live',
            }));
        }
        if (!env_1.env.DEMO_MODE) {
            return [];
        }
        return [
            {
                id: 'demo-drive-book-1',
                name: 'Sample_Indic_Philosophy_Notes_NFC.txt',
                mimeType: 'text/plain',
                sizeBytes: 48200,
                modifiedTime: new Date().toISOString(),
                source: 'demo_sandbox',
            },
        ];
    }
    /**
     * Downloads raw binary bytes from Google Drive without running OCR (used for HD Deity Share Card photos).
     */
    async downloadRawDriveFile(fileId) {
        await this.ensureReady();
        if (!this.connected) {
            throw new Error('Personal Google Drive connect nahi hai. Pehle "Connect Gmail & Drive" karein.');
        }
        const drive = googleapis_1.google.drive({ version: 'v3', auth: this.oauth2Client });
        const meta = await drive.files.get({ fileId, fields: 'id, name, mimeType', supportsAllDrives: true });
        const name = meta.data.name ?? fileId;
        const mimeType = meta.data.mimeType ?? 'application/octet-stream';
        const dl = await drive.files.get({ fileId, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
        return { name, mimeType, buffer: Buffer.from(dl.data) };
    }
    async downloadAndExtractDriveFile(fileId) {
        await this.ensureReady();
        if (this.connected) {
            const drive = googleapis_1.google.drive({ version: 'v3', auth: this.oauth2Client });
            const meta = await drive.files.get({ fileId, fields: 'id, name, mimeType' });
            const name = meta.data.name ?? fileId;
            const mimeType = meta.data.mimeType ?? 'text/plain';
            if (mimeType === 'application/vnd.google-apps.document') {
                const exp = await drive.files.export({ fileId, mimeType: 'text/plain' }, { responseType: 'arraybuffer' });
                const buf = Buffer.from(exp.data);
                return { name, text: buf.toString('utf8').normalize('NFC') };
            }
            const dl = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'arraybuffer' });
            const buffer = Buffer.from(dl.data);
            const text = await this.extractTextFromBuffer(buffer, name, mimeType);
            return { name, text };
        }
        if (fileId === 'demo-drive-book-1' && env_1.env.DEMO_MODE) {
            const sample = [
                'VedaFlow Sandbox Sample Document (Not a Scriptural Claim — Demo Compression Test)',
                'Yeh sample text VedaPack lossless compression aur character-by-character SHA-256 verification test karne ke liye hai.',
                'Devanagari integrity check: सत्यमेव जयते। धर्मो रक्षति रक्षितः॥',
                'IAST diacritics check: ṛta, satya, dharma, mokṣa, upaniṣad, bhagavadgītā.',
            ]
                .join('\n')
                .repeat(40);
            return { name: 'Sample_Indic_Philosophy_Notes_NFC.txt', text: sample.normalize('NFC') };
        }
        throw new Error('Personal Google Drive connect nahi hai. "Connect Personal Gmail & Drive" click karein ya direct file upload karein.');
    }
    async extractTextFromBuffer(buffer, filename, mimeType) {
        const lower = filename.toLowerCase();
        if (mimeType === 'application/pdf' || lower.endsWith('.pdf')) {
            const parsed = await (0, pdf_parse_1.default)(buffer);
            const nativeText = (parsed.text ?? '').normalize('NFC');
            const ocrResult = await (0, bookAnalyzer_1.extractPdfBufferWithOcr)(buffer, nativeText);
            return ocrResult.text.normalize('NFC');
        }
        if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
            lower.endsWith('.docx')) {
            const parsed = await mammoth_1.default.extractRawText({ buffer });
            return (parsed.value ?? '').normalize('NFC');
        }
        if (/\.(png|jpe?g|tiff?)$/.test(lower) || mimeType.startsWith('image/')) {
            const worker = await (0, tesseract_js_1.createWorker)(['san', 'hin', 'eng']);
            try {
                return (await worker.recognize(buffer)).data.text.normalize('NFC');
            }
            finally {
                await worker.terminate();
            }
        }
        if (!/\.(txt|md|csv|json)$/.test(lower) && !mimeType.startsWith('text/')) {
            throw new Error(`Unsupported file type: ${filename}`);
        }
        // Fail loudly on a wrong encoding instead of silently saving damaged characters.
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer).normalize('NFC');
    }
}
exports.GoogleWorkspaceService = GoogleWorkspaceService;
