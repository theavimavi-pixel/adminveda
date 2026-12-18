-- VedaFlow Admin v3.1 — Durable Sync State Machine, Verification Audit & Encrypted State Persistence
-- Apply cleanly via: wrangler d1 execute vedaflow-db --remote --file=./migrations/0003_admin_durable_sync_v31.sql

CREATE TABLE IF NOT EXISTS admin_state_snapshots (
  snapshot_key TEXT PRIMARY KEY,
  encrypted_envelope TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_verification_transitions (
  transition_id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL,
  claim_text TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL CHECK (to_status IN ('GREEN','RED','YELLOW','ORANGE')),
  source_class TEXT NOT NULL CHECK (source_class IN ('A','B','C','D','E','F','G')),
  supporting_evidence TEXT,
  contradictory_evidence TEXT,
  variant_note TEXT,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ver_trans_target ON admin_verification_transitions(target_id, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_sync_operations (
  operation_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  source_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  sync_status TEXT NOT NULL CHECK (sync_status IN (
    'LOCAL_PREVIEW','LOCAL_VALIDATED','APPROVED_PENDING_SYNC',
    'SYNC_IN_PROGRESS','PARTIAL_SYNC','SYNC_FAILED','APPROVED_SYNCED'
  )),
  content_sha256 TEXT NOT NULL,
  expected_records INTEGER NOT NULL DEFAULT 0,
  succeeded_records INTEGER NOT NULL DEFAULT 0,
  noop_records INTEGER NOT NULL DEFAULT 0,
  rejected_records INTEGER NOT NULL DEFAULT 0,
  failed_records INTEGER NOT NULL DEFAULT 0,
  r2_result_json TEXT NOT NULL DEFAULT '{}',
  d1_result_json TEXT NOT NULL DEFAULT '{}',
  reconciliation_json TEXT NOT NULL DEFAULT '{}',
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_ops_status ON admin_sync_operations(sync_status, created_at DESC);
