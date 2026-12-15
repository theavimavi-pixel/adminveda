import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env';
import type { GoogleWorkspaceService } from './googleWorkspaceService';
import type { VaultStore } from './vaultStore';

const MAX_SHARED = 5;
interface DriveNode {
  id: string; name: string; owner: string; canWrite: boolean; role: 'admin' | 'shared';
  online: boolean; lastError: string | null; lastSyncAt: string | null; synced: Record<string, string>;
}

/** Admin account + up to 5 Drives that shared a folder with it, found automatically. Packs are replicated to all of them. */
export class DriveNetwork {
  private nodes: DriveNode[] = [];
  private file: string;
  private dir: string;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastRun: string | null = null;

  constructor(private google: GoogleWorkspaceService, private store: VaultStore, dataDir?: string) {
    const dir = dataDir ?? path.resolve(process.cwd(), 'data');
    fs.mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.file = path.join(dir, 'drive-network.json');
    try { this.nodes = JSON.parse(fs.readFileSync(this.file, 'utf8')).nodes ?? []; } catch { /* first run */ }
  }

  private async discover(): Promise<void> {
    await this.google.ensureReady();
    let shared: Array<{ id: string; name: string; owner: string; canWrite: boolean }> = [];
    if (this.google.isLive()) shared = await this.google.listDriveNodes();
    else if (env.DEMO_MODE) {
      shared = ['Library A', 'Library B', 'Archive C', 'Scholars D', 'Backup E']
        .map((n, i) => ({ id: `demo-drive-${i + 1}`, name: `${n} (shared)`, owner: `drive${i + 1}@example.com`, canWrite: true }));
    }
    const admin = { id: env.GOOGLE_DRIVE_FOLDER_ID.split(',')[0]?.trim() || 'root', name: 'Admin Drive (main)',
      owner: this.google.getStatus().connectedEmail ?? env.FOUNDER_EMAIL, canWrite: true, role: 'admin' as const };
    const all = [admin, ...shared.filter((s) => s.canWrite).slice(0, MAX_SHARED).map((s) => ({ ...s, role: 'shared' as const }))];
    this.nodes = all.map((n) => {
      const old = this.nodes.find((o) => o.id === n.id);
      return { ...n, online: true, lastError: null, synced: old?.synced ?? {}, lastSyncAt: old?.lastSyncAt ?? null };
    });
  }

  public async syncOnce() {
    if (this.busy) return this.status();
    this.busy = true;
    try {
      try { await this.discover(); } catch (e) {
        this.nodes.forEach((n) => { n.online = false; n.lastError = (e as Error).message.slice(0, 200); });
      }
      const packs = this.store.getAllPacks();
      for (const n of this.nodes.filter((x) => x.online)) {
        for (const [id, p] of packs) {
          if (n.synced[id] && (this.google.isLive() || this.replicaDir(n.id).some((d) => fs.existsSync(path.join(d, `${id}.vpack`))))) continue;
          try {
            if (this.google.isLive()) await this.google.uploadToFolder(n.id, `${id}.vpack`, Buffer.from(p.token, 'utf8'));
            else this.replicaDir(n.id, true).forEach((d) => fs.writeFileSync(path.join(d, `${id}.vpack`), p.token, 'utf8'));
            n.synced[id] = new Date().toISOString();
            n.lastSyncAt = n.synced[id];
          } catch (e) { n.online = false; n.lastError = (e as Error).message.slice(0, 200); break; }
        }
      }
      this.lastRun = new Date().toISOString();
      fs.writeFileSync(this.file, JSON.stringify({ nodes: this.nodes }), 'utf8');
    } finally { this.busy = false; }
    return this.status();
  }

  private replicaDir(nodeId: string, create = false): string[] {
    const d = path.join(this.dir, 'drives', nodeId.replace(/[^\w-]/g, '_'));
    if (create) fs.mkdirSync(d, { recursive: true });
    return fs.existsSync(d) ? [d] : [];
  }

  /** Emergency: every online agent looks in its drive and restores any pack the local vault is missing. */
  public async recover(restore: (token: string) => Promise<unknown>) {
    await this.google.ensureReady();
    const have = new Set(this.store.getAllPacks().map(([id]) => id));
    const restored: string[] = [];
    for (const n of this.nodes.filter((x) => x.online)) {
      try {
        const found = this.google.isLive()
          ? await this.google.readReplicas(n.id, (id) => have.has(id))
          : this.replicaDir(n.id).flatMap((d) => fs.readdirSync(d).filter((f) => /^vp_[0-9a-f]+\.vpack$/.test(f) && !have.has(f.slice(0, -6)))
              .map((f) => ({ id: f.slice(0, -6), token: fs.readFileSync(path.join(d, f), 'utf8') })));
        for (const f of found) {
          try { await restore(f.token); have.add(f.id); restored.push(f.id); n.synced[f.id] = new Date().toISOString(); } catch { /* corrupt copy: the next agent tries */ }
        }
      } catch (e) { n.online = false; n.lastError = (e as Error).message.slice(0, 200); }
    }
    return { restored };
  }

  public start(restore: (token: string) => Promise<unknown>, everyMs = 60_000): void {
    void this.syncOnce().then(() => (this.store.getAllPacks().length ? undefined : this.recover(restore))).catch(() => undefined);
    this.timer = setInterval(() => void this.syncOnce(), everyMs);
    this.timer.unref();
  }

  public status() {
    const packs = this.store.getAllPacks().length;
    return {
      total: this.nodes.length, online: this.nodes.filter((n) => n.online).length, packs,
      live: this.google.isLive(), lastRun: this.lastRun,
      nodes: this.nodes.map((n) => ({ id: n.id, name: n.name, owner: n.owner, role: n.role, online: n.online, agent: !n.online ? 'offline' : this.busy ? 'syncing' : 'ready',
        replicated: Object.keys(n.synced).length, pending: Math.max(0, packs - Object.keys(n.synced).length),
        lastSyncAt: n.lastSyncAt, lastError: n.lastError })),
    };
  }
}
