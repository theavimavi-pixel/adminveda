import { env } from '../config/env';
import { isApproved } from './approval';
import { VaultStore } from './vaultStore';
import { decodeSegment, VedaPackResult } from './vedaPackCodec';

export interface SyncRecord {
  id: string;
  title: string;
  sha256: string;
  merkleRoot: string;
  segmentCount: number;
  segmentsPushed: number;
  originalBytes: number;
  compressedBytes: number;
  savingsPercent: number;
  status: 'pushed_live' | 'queued_local_sandbox' | 'failed';
  targetEndpoint: string;
  timestamp: string;
  responseMessage: string;
}

export class MainAppSyncService {
  constructor(private readonly store: VaultStore) {}

  public findDuplicate(sha256: string): { id: string; pack: VedaPackResult } | null {
    return this.store.findPackBySha256(sha256);
  }

  public storePack(pack: VedaPackResult): { packId: string; duplicate: boolean } {
    const existing = this.store.findPackBySha256(pack.sha256);
    if (existing) {
      return { packId: existing.id, duplicate: true };
    }
    const id = `vp_${pack.sha256.slice(0, 12)}`;
    this.store.savePack(id, pack);
    return { packId: id, duplicate: false };
  }

  public listPacks() {
    return this.store.getAllPacks().map(([id, p]) => ({
      id,
      title: p.metadata.title,
      sourceFile: p.metadata.sourceFile,
      language: p.metadata.language,
      epistemologicalCategory: p.metadata.epistemologicalCategory,
      originalBytes: p.originalBytes,
      compressedBinaryBytes: p.compressedBinaryBytes,
      tokenBytes: p.tokenBytes,
      charCount: p.charCount,
      segmentCount: p.segmentCount,
      merkleRoot: p.merkleRoot,
      compressionSavingsPercent: p.compressionSavingsPercent,
      sha256: p.sha256,
      encrypted: p.encrypted,
      roundTripVerified: p.roundTripVerified,
      tokenPreview: `${p.token.slice(0, 48)}...${p.token.slice(-16)}`,
      createdAt: p.metadata.createdAt,
    }));
  }

  public getPack(id: string): VedaPackResult | undefined {
    return this.store.getPack(id);
  }

  public getSyncHistory(): SyncRecord[] {
    return this.store.getSyncHistory();
  }

  public getStorageStats() {
    let totalOriginalBytes = 0;
    let totalCompressedBytes = 0;
    const all = this.store.getAllPacks();
    for (const [, p] of all) {
      totalOriginalBytes += p.originalBytes;
      totalCompressedBytes += p.compressedBinaryBytes;
    }
    const savedBytes = Math.max(0, totalOriginalBytes - totalCompressedBytes);
    const avgSavingsPercent =
      totalOriginalBytes > 0 ? Number(((savedBytes / totalOriginalBytes) * 100).toFixed(2)) : 0;

    return {
      totalBooksPacked: all.length,
      totalOriginalBytes,
      totalCompressedBytes,
      savedBytes,
      avgSavingsPercent,
      totalSyncedToMainApp: this.store.getSyncHistory().filter((s) => s.status === 'pushed_live').length,
    };
  }

  public async checkMainAppHealth(): Promise<{
    reachable: boolean;
    status: string;
    latencyMs: number;
    url: string;
    checkedAt: string;
  }> {
    const url = `${env.VEDAFLOW_MAIN_API_URL.replace(/\/$/, '')}/health`;
    const started = Date.now();
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);
      return {
        reachable: res.ok,
        status: res.ok ? `UP (HTTP ${res.status})` : `DEGRADED (HTTP ${res.status})`,
        latencyMs: Date.now() - started,
        url,
        checkedAt: new Date().toISOString(),
      };
    } catch {
      return {
        reachable: false,
        status: 'OFFLINE / NOT RUNNING LOCALLY',
        latencyMs: Date.now() - started,
        url,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  public async pushToMainVedaFlow(packId: string): Promise<SyncRecord> {
    const pack = this.store.getPack(packId);
    if (!pack) {
      throw new Error(`VedaPack ${packId} not found`);
    }
    if (!isApproved(pack, this.store.getAuditLog(), this.store.verifyAuditChain().valid)) {
      throw new Error('Not approved yet. Proofread and approve it at /api/bookvault/review');
    }

    const endpoint = `${env.VEDAFLOW_MAIN_API_URL.replace(/\/$/, '')}/admin/shastra/ingest`;

    if (!env.VEDAFLOW_ADMIN_API_KEY) {
      if (pack.segments.length > 0) {
        await decodeSegment(pack.segments[0], env.VEDAPACK_SECRET_KEY);
      }
      const record: SyncRecord = {
        id: `sync_${Date.now()}`,
        title: pack.metadata.title,
        sha256: pack.sha256,
        merkleRoot: pack.merkleRoot,
        segmentCount: pack.segmentCount,
        segmentsPushed: 0,
        originalBytes: pack.originalBytes,
        compressedBytes: pack.compressedBinaryBytes,
        savingsPercent: pack.compressionSavingsPercent,
        status: 'queued_local_sandbox',
        targetEndpoint: endpoint,
        timestamp: new Date().toISOString(),
        responseMessage: `Verified VedaPack v2 (${pack.segmentCount} segments, Merkle ${pack.merkleRoot.slice(0, 12)}...) ready. Set VEDAFLOW_ADMIN_API_KEY in .env to push live.`,
      };
      this.store.addSyncRecord(record);
      return record;
    }

    let pushed = 0;
    try {
      for (const seg of pack.segments) {
        const segText = await decodeSegment(seg, env.VEDAPACK_SECRET_KEY);
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Veda-Admin-Key': env.VEDAFLOW_ADMIN_API_KEY,
            'X-Veda-Reviewer-Id': 'vedaflow-admin',
          },
          body: JSON.stringify({
            originalText: segText,
            canonicalRefKey: `${pack.id}:part_${seg.index + 1}`,
            verseNumber:
              pack.segmentCount > 1
                ? `Part ${seg.index + 1}/${pack.segmentCount}`
                : 'Full',
            scripture: {
              canonicalTitle: pack.metadata.title,
              originalLanguage: pack.metadata.language ?? 'sa',
              traditionCategory: pack.metadata.epistemologicalCategory ?? 'traditional_interpretation',
            },
            edition: {
              editionTitle: `${pack.metadata.title} (VedaPack)`,
              editorOrCompiler: pack.metadata.author ?? 'Uploaded via Founder Admin',
              publisher: 'VedaFlow Admin Vault',
              originalLanguage: pack.metadata.language ?? 'sa',
            },
            source: {
              sourceClass: 'G',
              institutionOrPublisher: pack.metadata.author ?? 'VedaFlow Admin Vault',
              sourceTitle: pack.metadata.title,
              archiveIdentifier: `vedapack:${pack.id}:${seg.index + 1}:${seg.sha256.slice(0, 12)}`,
            },
            ingestionMethod: 'manual_scholar',
            approvalStatus: 'pending_review',
            verificationStatus: 'YELLOW',
            citationEvidence: `vedapack:${pack.id}:merkle:${pack.merkleRoot.slice(0, 16)}`,
          }),
        });

        if (!res.ok) {
          const bodyText = await res.text();
          throw new Error(`Segment ${seg.index + 1}/${pack.segmentCount} failed (HTTP ${res.status}): ${bodyText.slice(0, 140)}`);
        }
        pushed++;
      }

      const record: SyncRecord = {
        id: `sync_${Date.now()}`,
        title: pack.metadata.title,
        sha256: pack.sha256,
        merkleRoot: pack.merkleRoot,
        segmentCount: pack.segmentCount,
        segmentsPushed: pushed,
        originalBytes: pack.originalBytes,
        compressedBytes: pack.compressedBinaryBytes,
        savingsPercent: pack.compressionSavingsPercent,
        status: 'pushed_live',
        targetEndpoint: endpoint,
        timestamp: new Date().toISOString(),
        responseMessage: `All ${pushed}/${pack.segmentCount} lossless segments synced to Main VedaFlow.`,
      };
      this.store.addSyncRecord(record);
      return record;
    } catch (err) {
      const record: SyncRecord = {
        id: `sync_${Date.now()}`,
        title: pack.metadata.title,
        sha256: pack.sha256,
        merkleRoot: pack.merkleRoot,
        segmentCount: pack.segmentCount,
        segmentsPushed: pushed,
        originalBytes: pack.originalBytes,
        compressedBytes: pack.compressedBinaryBytes,
        savingsPercent: pack.compressionSavingsPercent,
        status: 'failed',
        targetEndpoint: endpoint,
        timestamp: new Date().toISOString(),
        responseMessage: `Sync halted after ${pushed}/${pack.segmentCount} segments: ${(err as Error).message}`,
      };
      this.store.addSyncRecord(record);
      return record;
    }
  }
}

export function buildV524SyncPayload(pack: VedaPackResult, approvals?: Record<string, unknown>) {
  return {
    protocol: 'vedaflow-sync-v5.2.4',
    bookId: pack.metadata.driveFileId || pack.sha256.slice(0, 16),
    title: pack.metadata.title,
    sha256: pack.sha256,
    merkleRoot: pack.merkleRoot,
    segmentCount: pack.segmentCount,
    originalBytes: pack.originalBytes,
    compressedBinaryBytes: pack.compressedBinaryBytes,
    savingsPercent: pack.compressionSavingsPercent,
    deduplicated: true,
    storeRawPdfInR2: false,
    approvals: approvals ?? { mode: 'field-verified' },
    targetTablesHint: 33,
  };
}
