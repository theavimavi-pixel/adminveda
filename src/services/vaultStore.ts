import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SyncRecord } from './mainAppSyncService';
import type { VedaPackResult } from './vedaPackCodec';

export interface AuditEntry {
  id: string;
  timestamp: string;
  action: string;
  actor: string;
  details: string;
  prevHash?: string;
  hash?: string;
}

export interface PersistedState {
  packs: Record<string, VedaPackResult>;
  syncHistory: SyncRecord[];
  resolvedEmailIds: string[];
  auditLog: AuditEntry[];
}

export class VaultStore {
  private filePath: string;
  private state: PersistedState;
  private seen = 0;

  constructor(dataDir?: string) {
    const dir = dataDir ?? path.resolve(process.cwd(), 'data');
    fs.mkdirSync(dir, { recursive: true });
    this.filePath = path.join(dir, 'founder-vault.json');
    this.state = this.load();
  }

  private load(): PersistedState {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        return {
          packs: parsed.packs ?? {},
          syncHistory: parsed.syncHistory ?? [],
          resolvedEmailIds: parsed.resolvedEmailIds ?? [],
          auditLog: parsed.auditLog ?? [],
        };
      }
    } catch (err) {
      // Only a missing file may start empty; a damaged one must never be overwritten.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`Vault file is unreadable or corrupt, restore it from backup: ${this.filePath}`);
      }
    }
    return { packs: {}, syncHistory: [], resolvedEmailIds: [], auditLog: [] };
  }

  private save(): void {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  /** For read-only search workers: pick up what the admin process saved. A bad read keeps the old data. */
  public reloadIfChanged(): void {
    try {
      const m = fs.statSync(this.filePath).mtimeMs;
      if (m === this.seen) return;
      this.state = this.load();
      this.seen = m;
    } catch { /* keep serving from memory */ }
  }

  public findPackBySha256(sha256: string): { id: string; pack: VedaPackResult } | null {
    for (const [id, pack] of Object.entries(this.state.packs)) {
      if (pack.sha256 === sha256) return { id, pack };
    }
    return null;
  }

  public savePack(id: string, pack: VedaPackResult): void {
    this.state.packs[id] = pack;
    this.save();
  }

  public getPack(id: string): VedaPackResult | undefined {
    return this.state.packs[id];
  }

  public getAllPacks(): Array<[string, VedaPackResult]> {
    return Object.entries(this.state.packs);
  }

  /** Read-only, versioned snapshot for an authenticated device migration export. */
  public exportMigrationSnapshot(): PersistedState {
    return JSON.parse(JSON.stringify(this.state)) as PersistedState;
  }

  public addSyncRecord(record: SyncRecord): void {
    this.state.syncHistory.unshift(record);
    if (this.state.syncHistory.length > 500) {
      this.state.syncHistory = this.state.syncHistory.slice(0, 500);
    }
    this.save();
  }

  public getSyncHistory(): SyncRecord[] {
    return this.state.syncHistory;
  }

  public setEmailResolved(emailId: string, resolved: boolean): void {
    const set = new Set(this.state.resolvedEmailIds);
    if (resolved) set.add(emailId);
    else set.delete(emailId);
    this.state.resolvedEmailIds = Array.from(set);
    this.save();
  }

  public isEmailResolved(emailId: string): boolean {
    return this.state.resolvedEmailIds.includes(emailId);
  }

  public appendAudit(action: string, actor: string, details: string): AuditEntry {
    const base = {
      id: `aud_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: new Date().toISOString(),
      action,
      actor,
      details,
    };
    // Tamper-evident hash chain: each entry commits to the previous entry's hash.
    const prevHash = this.state.auditLog[0]?.hash ?? 'GENESIS';
    const entry: AuditEntry = { ...base, prevHash, hash: VaultStore.hashEntry(prevHash, base) };
    this.state.auditLog.unshift(entry);
    this.save();
    return entry;
  }

  private static hashEntry(
    prevHash: string,
    e: { id: string; timestamp: string; action: string; actor: string; details: string }
  ): string {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify([prevHash, e.id, e.timestamp, e.action, e.actor, e.details]))
      .digest('hex');
  }

  /** Walks the log oldest -> newest and reports the first broken link, if any. */
  public verifyAuditChain(): { valid: boolean; checked: number; brokenAt?: string } {
    const log = this.state.auditLog;
    let checked = 0;
    for (let i = log.length - 1; i >= 0; i--) {
      const e = log[i];
      if (!e.hash) continue; // entries written before the chain existed
      const expectedPrev = i === log.length - 1 ? e.prevHash : log[i + 1].hash;
      if (e.prevHash !== expectedPrev || e.hash !== VaultStore.hashEntry(e.prevHash ?? 'GENESIS', e)) {
        return { valid: false, checked, brokenAt: e.id };
      }
      checked++;
    }
    return { valid: true, checked };
  }

  public getAuditLog(): AuditEntry[] {
    return this.state.auditLog;
  }

  public exportInventoryCsv(): string {
    const header =
      'pack_id,title,source_file,language,category,segments,original_bytes,compressed_bytes,savings_pct,sha256,merkle_root,created_at';
    const rows = Object.entries(this.state.packs).map(([id, p]) => {
      const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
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
