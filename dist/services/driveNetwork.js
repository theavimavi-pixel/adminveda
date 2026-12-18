"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DriveNetwork = void 0;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const env_1 = require("../config/env");
const MAX_SHARED = 5;
/** Admin account + up to 5 Drives that shared a folder with it, found automatically. Packs are replicated to all of them. */
class DriveNetwork {
    google;
    store;
    nodes = [];
    file;
    dir;
    timer = null;
    busy = false;
    lastRun = null;
    constructor(google, store, dataDir) {
        this.google = google;
        this.store = store;
        const dir = dataDir ?? node_path_1.default.resolve(process.cwd(), 'data');
        node_fs_1.default.mkdirSync(dir, { recursive: true });
        this.dir = dir;
        this.file = node_path_1.default.join(dir, 'drive-network.json');
        try {
            this.nodes = JSON.parse(node_fs_1.default.readFileSync(this.file, 'utf8')).nodes ?? [];
        }
        catch { /* first run */ }
    }
    async discover() {
        await this.google.ensureReady();
        let shared = [];
        if (this.google.isLive())
            shared = await this.google.listDriveNodes();
        else if (env_1.env.DEMO_MODE) {
            shared = ['Library A', 'Library B', 'Archive C', 'Scholars D', 'Backup E']
                .map((n, i) => ({ id: `demo-drive-${i + 1}`, name: `${n} (shared)`, owner: `drive${i + 1}@example.com`, canWrite: true }));
        }
        const admin = { id: env_1.env.GOOGLE_DRIVE_FOLDER_ID.split(',')[0]?.trim() || 'root', name: 'Admin Drive (main)',
            owner: this.google.getStatus().connectedEmail ?? env_1.env.FOUNDER_EMAIL, canWrite: true, role: 'admin' };
        const all = [admin, ...shared.filter((s) => s.canWrite).slice(0, MAX_SHARED).map((s) => ({ ...s, role: 'shared' }))];
        this.nodes = all.map((n) => {
            const old = this.nodes.find((o) => o.id === n.id);
            return { ...n, online: true, lastError: null, synced: old?.synced ?? {}, lastSyncAt: old?.lastSyncAt ?? null };
        });
    }
    async syncOnce() {
        if (this.busy)
            return this.status();
        this.busy = true;
        try {
            try {
                await this.discover();
            }
            catch (e) {
                this.nodes.forEach((n) => { n.online = false; n.lastError = e.message.slice(0, 200); });
            }
            const packs = this.store.getAllPacks();
            for (const n of this.nodes.filter((x) => x.online)) {
                for (const [id, p] of packs) {
                    if (n.synced[id] && (this.google.isLive() || this.replicaDir(n.id).some((d) => node_fs_1.default.existsSync(node_path_1.default.join(d, `${id}.vpack`)))))
                        continue;
                    try {
                        if (this.google.isLive())
                            await this.google.uploadToFolder(n.id, `${id}.vpack`, Buffer.from(p.token, 'utf8'));
                        else
                            this.replicaDir(n.id, true).forEach((d) => node_fs_1.default.writeFileSync(node_path_1.default.join(d, `${id}.vpack`), p.token, 'utf8'));
                        n.synced[id] = new Date().toISOString();
                        n.lastSyncAt = n.synced[id];
                    }
                    catch (e) {
                        n.online = false;
                        n.lastError = e.message.slice(0, 200);
                        break;
                    }
                }
            }
            this.lastRun = new Date().toISOString();
            node_fs_1.default.writeFileSync(this.file, JSON.stringify({ nodes: this.nodes }), 'utf8');
        }
        finally {
            this.busy = false;
        }
        return this.status();
    }
    replicaDir(nodeId, create = false) {
        const d = node_path_1.default.join(this.dir, 'drives', nodeId.replace(/[^\w-]/g, '_'));
        if (create)
            node_fs_1.default.mkdirSync(d, { recursive: true });
        return node_fs_1.default.existsSync(d) ? [d] : [];
    }
    /** Emergency: every online agent looks in its drive and restores any pack the local vault is missing. */
    async recover(restore) {
        await this.google.ensureReady();
        const have = new Set(this.store.getAllPacks().map(([id]) => id));
        const restored = [];
        for (const n of this.nodes.filter((x) => x.online)) {
            try {
                const found = this.google.isLive()
                    ? await this.google.readReplicas(n.id, (id) => have.has(id))
                    : this.replicaDir(n.id).flatMap((d) => node_fs_1.default.readdirSync(d).filter((f) => /^vp_[0-9a-f]+\.vpack$/.test(f) && !have.has(f.slice(0, -6)))
                        .map((f) => ({ id: f.slice(0, -6), token: node_fs_1.default.readFileSync(node_path_1.default.join(d, f), 'utf8') })));
                for (const f of found) {
                    try {
                        await restore(f.token);
                        have.add(f.id);
                        restored.push(f.id);
                        n.synced[f.id] = new Date().toISOString();
                    }
                    catch { /* corrupt copy: the next agent tries */ }
                }
            }
            catch (e) {
                n.online = false;
                n.lastError = e.message.slice(0, 200);
            }
        }
        return { restored };
    }
    start(restore, everyMs = 60_000) {
        void this.syncOnce().then(() => (this.store.getAllPacks().length ? undefined : this.recover(restore))).catch(() => undefined);
        this.timer = setInterval(() => void this.syncOnce(), everyMs);
        this.timer.unref();
    }
    status() {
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
exports.DriveNetwork = DriveNetwork;
