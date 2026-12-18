"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.VaultStore = void 0;
const node_crypto_1 = __importDefault(require("node:crypto"));
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const encryptedFileStore_1 = require("./encryptedFileStore");
class VaultStore {
    filePath;
    state;
    seen = 0;
    constructor(dataDir) {
        const dir = dataDir ?? node_path_1.default.resolve(process.cwd(), 'data');
        node_fs_1.default.mkdirSync(dir, { recursive: true });
        this.filePath = node_path_1.default.join(dir, 'founder-vault.json');
        this.state = this.load();
    }
    load() {
        try {
            const loaded = (0, encryptedFileStore_1.readEncryptedStateFile)(this.filePath);
            if (loaded) {
                const parsed = loaded.data;
                return {
                    packs: parsed.packs ?? {},
                    syncHistory: parsed.syncHistory ?? [],
                    resolvedEmailIds: parsed.resolvedEmailIds ?? [],
                    auditLog: parsed.auditLog ?? [],
                };
            }
        }
        catch (err) {
            // Only a missing file may start empty; a damaged one must never be overwritten.
            if (err.code !== 'ENOENT') {
                throw new Error(`Vault file is unreadable or corrupt, restore it from backup: ${this.filePath}`);
            }
        }
        return { packs: {}, syncHistory: [], resolvedEmailIds: [], auditLog: [] };
    }
    save() {
        (0, encryptedFileStore_1.writeEncryptedStateFile)(this.filePath, this.state);
    }
    /** For read-only search workers: pick up what the admin process saved. A bad read keeps the old data. */
    reloadIfChanged() {
        try {
            const m = node_fs_1.default.statSync(this.filePath).mtimeMs;
            if (m === this.seen)
                return;
            this.state = this.load();
            this.seen = m;
        }
        catch { /* keep serving from memory */ }
    }
    findPackBySha256(sha256) {
        for (const [id, pack] of Object.entries(this.state.packs)) {
            if (pack.sha256 === sha256)
                return { id, pack };
        }
        return null;
    }
    savePack(id, pack) {
        this.state.packs[id] = pack;
        this.save();
    }
    getPack(id) {
        return this.state.packs[id];
    }
    getAllPacks() {
        return Object.entries(this.state.packs);
    }
    /** Read-only, versioned snapshot for an authenticated device migration export. */
    exportMigrationSnapshot() {
        return JSON.parse(JSON.stringify(this.state));
    }
    addSyncRecord(record) {
        this.state.syncHistory.unshift(record);
        if (this.state.syncHistory.length > 500) {
            this.state.syncHistory = this.state.syncHistory.slice(0, 500);
        }
        this.save();
    }
    getSyncHistory() {
        return this.state.syncHistory;
    }
    setEmailResolved(emailId, resolved) {
        const set = new Set(this.state.resolvedEmailIds);
        if (resolved)
            set.add(emailId);
        else
            set.delete(emailId);
        this.state.resolvedEmailIds = Array.from(set);
        this.save();
    }
    isEmailResolved(emailId) {
        return this.state.resolvedEmailIds.includes(emailId);
    }
    appendAudit(action, actor, details) {
        const base = {
            id: `aud_${Date.now()}_${node_crypto_1.default.randomBytes(4).toString('hex')}`,
            timestamp: new Date().toISOString(),
            action,
            actor,
            details,
        };
        // Tamper-evident hash chain: each entry commits to the previous entry's hash.
        const prevHash = this.state.auditLog[0]?.hash ?? 'GENESIS';
        const entry = { ...base, prevHash, hash: VaultStore.hashEntry(prevHash, base) };
        this.state.auditLog.unshift(entry);
        this.save();
        return entry;
    }
    static hashEntry(prevHash, e) {
        return node_crypto_1.default
            .createHash('sha256')
            .update(JSON.stringify([prevHash, e.id, e.timestamp, e.action, e.actor, e.details]))
            .digest('hex');
    }
    /** Walks the log oldest -> newest and reports the first broken link, if any. */
    verifyAuditChain() {
        const log = this.state.auditLog;
        let checked = 0;
        for (let i = log.length - 1; i >= 0; i--) {
            const e = log[i];
            if (!e.hash)
                continue; // entries written before the chain existed
            const expectedPrev = i === log.length - 1 ? e.prevHash : log[i + 1].hash;
            if (e.prevHash !== expectedPrev || e.hash !== VaultStore.hashEntry(e.prevHash ?? 'GENESIS', e)) {
                return { valid: false, checked, brokenAt: e.id };
            }
            checked++;
        }
        return { valid: true, checked };
    }
    getAuditLog() {
        return this.state.auditLog;
    }
    exportInventoryCsv() {
        const header = 'pack_id,title,source_file,language,category,segments,original_bytes,compressed_bytes,savings_pct,sha256,merkle_root,created_at';
        const rows = Object.entries(this.state.packs).map(([id, p]) => {
            const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
            return [
                esc(id),
                esc(p.metadata.title),
                esc(p.metadata.sourceFile ?? ''),
                esc(p.metadata.language ?? ''),
                esc(p.metadata.epistemologicalCategory ?? ''),
                p.segmentCount,
                p.originalBytes,
                p.compressedBinaryBytes,
                p.compressionSavingsPercent,
                esc(p.sha256),
                esc(p.merkleRoot),
                esc(p.metadata.createdAt ?? ''),
            ].join(',');
        });
        return [header, ...rows].join('\n');
    }
}
exports.VaultStore = VaultStore;
