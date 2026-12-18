-- VedaFlow Enterprise Admin Control Center — Cloudflare D1 Schema Migration (v28 / Schema 1.0.0)
-- Execute ONLY via `wrangler d1 migrations apply` (never during live user requests).

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS admin_users (
  user_id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN (
    'SUPER_ADMIN','ADMIN','SCRIPTURE_REVIEWER','SANSKRIT_REVIEWER',
    'OCR_REVIEWER','MEDIA_MANAGER','READ_ONLY_AUDITOR'
  )),
  permissions_json TEXT NOT NULL DEFAULT '[]',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_logs (
  audit_id TEXT PRIMARY KEY,
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  before_hash TEXT,
  after_hash TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs(target_type, target_id, created_at);

CREATE TABLE IF NOT EXISTS source_documents (
  document_id TEXT PRIMARY KEY,
  sha256_hash TEXT NOT NULL UNIQUE,
  source_channel TEXT NOT NULL CHECK (source_channel IN ('GOOGLE_DRIVE','DIRECT_PDF','IMAGE_UPLOAD','SCAN','MEDIA')),
  internal_source_ref TEXT NOT NULL,
  internal_uploader_id TEXT NOT NULL,
  document_type TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  page_count INTEGER NOT NULL DEFAULT 0,
  r2_raw_object_key TEXT NOT NULL,
  ingestion_status TEXT NOT NULL,
  duplicate_classification TEXT CHECK (duplicate_classification IN (
    'NEW_BOOK','NEW_EDITION','REVISED_COPY','EXACT_DUPLICATE','DIFFERENT_SCAN_SAME_EDITION'
  )),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS source_pages (
  page_id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES source_documents(document_id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL,
  page_image_hash TEXT NOT NULL,
  r2_page_image_key TEXT NOT NULL,
  ocr_status TEXT NOT NULL DEFAULT 'PENDING',
  ocr_error_count INTEGER NOT NULL DEFAULT 0,
  missing_or_damaged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(document_id, page_number)
);

CREATE TABLE IF NOT EXISTS ocr_blocks (
  block_id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES source_pages(page_id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES source_documents(document_id) ON DELETE CASCADE,
  reading_order INTEGER NOT NULL,
  block_type TEXT NOT NULL,
  language TEXT NOT NULL,
  script TEXT NOT NULL,
  original_extracted_text TEXT NOT NULL,
  normalized_search_text TEXT NOT NULL,
  approved_corrected_text TEXT,
  ocr_confidence REAL NOT NULL,
  uncertainty_flags_json TEXT NOT NULL DEFAULT '[]',
  bbox_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS text_correction_history (
  correction_id TEXT PRIMARY KEY,
  block_id TEXT NOT NULL REFERENCES ocr_blocks(block_id) ON DELETE CASCADE,
  previous_text TEXT NOT NULL,
  corrected_text TEXT NOT NULL,
  reason TEXT NOT NULL,
  corrected_by_user_id TEXT NOT NULL REFERENCES admin_users(user_id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS scriptures (
  scripture_id TEXT PRIMARY KEY,
  canonical_slug TEXT NOT NULL UNIQUE,
  name_sanskrit TEXT,
  name_hindi TEXT NOT NULL,
  name_english TEXT NOT NULL,
  textual_category TEXT NOT NULL,
  tradition TEXT,
  original_language TEXT NOT NULL,
  traditional_author TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS editions (
  edition_id TEXT PRIMARY KEY,
  scripture_id TEXT NOT NULL REFERENCES scriptures(scripture_id),
  edition_name TEXT NOT NULL,
  publisher_or_recension TEXT,
  publication_year TEXT,
  language TEXT NOT NULL,
  is_critical_edition INTEGER NOT NULL DEFAULT 0,
  UNIQUE(scripture_id, edition_name)
);

CREATE TABLE IF NOT EXISTS canonical_passages (
  canonical_passage_id TEXT PRIMARY KEY,
  scripture_id TEXT REFERENCES scriptures(scripture_id),
  edition_id TEXT REFERENCES editions(edition_id),
  location_key TEXT NOT NULL,
  traditional_speaker TEXT,
  current_version INTEGER NOT NULL DEFAULT 1,
  published_version INTEGER,
  publication_state TEXT NOT NULL DEFAULT 'DRAFT',
  overall_verification_status TEXT NOT NULL DEFAULT 'YELLOW'
    CHECK (overall_verification_status IN ('GREEN','RED','YELLOW','ORANGE')),
  content_epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(scripture_id, edition_id, location_key)
);

CREATE TABLE IF NOT EXISTS passage_versions (
  version_id TEXT PRIMARY KEY,
  canonical_passage_id TEXT NOT NULL REFERENCES canonical_passages(canonical_passage_id),
  version_number INTEGER NOT NULL,
  original_text TEXT NOT NULL,
  transliteration TEXT,
  location_json TEXT NOT NULL,
  summaries_json TEXT NOT NULL,
  linguistics_json TEXT NOT NULL,
  context_json TEXT NOT NULL,
  practical_lessons_json TEXT NOT NULL,
  source_evidence_json TEXT NOT NULL,
  master_report_json TEXT,
  change_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(canonical_passage_id, version_number)
);

CREATE TABLE IF NOT EXISTS field_approvals (
  approval_id TEXT PRIMARY KEY,
  canonical_passage_id TEXT NOT NULL REFERENCES canonical_passages(canonical_passage_id),
  version_number INTEGER NOT NULL,
  field_path TEXT NOT NULL,
  verification_status TEXT NOT NULL CHECK (verification_status IN ('GREEN','RED','YELLOW','ORANGE')),
  approval_decision TEXT NOT NULL CHECK (approval_decision IN (
    'PENDING','APPROVED','REJECTED','RETURNED_FOR_CORRECTION','HOLD_SCHOLAR'
  )),
  reviewer_user_id TEXT REFERENCES admin_users(user_id),
  second_approver_user_id TEXT REFERENCES admin_users(user_id),
  reviewer_note TEXT,
  decided_at TEXT,
  UNIQUE(canonical_passage_id, version_number, field_path)
);

CREATE TABLE IF NOT EXISTS knowledge_entities (
  entity_id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('CHARACTER','DEITY','PLACE','CONCEPT','STORY','TEXT')),
  canonical_name_en TEXT NOT NULL,
  canonical_name_hi TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS entity_relationships (
  rel_id TEXT PRIMARY KEY,
  from_entity_id TEXT NOT NULL REFERENCES knowledge_entities(entity_id),
  to_entity_id TEXT NOT NULL REFERENCES knowledge_entities(entity_id),
  relation_type TEXT NOT NULL,
  supporting_passage_id TEXT NOT NULL REFERENCES canonical_passages(canonical_passage_id),
  verification_status TEXT NOT NULL CHECK (verification_status IN ('GREEN','RED','YELLOW','ORANGE'))
);

CREATE TABLE IF NOT EXISTS published_search_index (
  canonical_passage_id TEXT PRIMARY KEY REFERENCES canonical_passages(canonical_passage_id),
  content_version INTEGER NOT NULL,
  content_epoch INTEGER NOT NULL,
  scripture_slug TEXT NOT NULL,
  intent_tags TEXT NOT NULL,
  normalized_tokens TEXT NOT NULL,
  verification_status TEXT NOT NULL,
  published_payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_psi_slug_epoch ON published_search_index(scripture_slug, content_epoch);

CREATE TABLE IF NOT EXISTS media_assets (
  media_id TEXT PRIMARY KEY,
  sha256_hash TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL CHECK (media_type IN ('IMAGE','VIDEO')),
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  r2_private_key TEXT NOT NULL,
  r2_public_key TEXT,
  r2_thumbnail_key TEXT,
  rights_status TEXT NOT NULL CHECK (rights_status IN ('VERIFIED_OWNED','LICENSED','PUBLIC_DOMAIN','PENDING_CHECK','RESTRICTED')),
  approval_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (approval_status IN ('PENDING','APPROVED','REJECTED','REVOKED')),
  version_number INTEGER NOT NULL DEFAULT 1,
  caption TEXT NOT NULL,
  language TEXT NOT NULL,
  approved_by_user_id TEXT REFERENCES admin_users(user_id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS media_entity_links (
  link_id TEXT PRIMARY KEY,
  media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('SCRIPTURE','PASSAGE','STORY','CHARACTER')),
  target_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(media_id, target_type, target_id)
);

CREATE TABLE IF NOT EXISTS agent_jobs (
  job_id TEXT PRIMARY KEY,
  agent_name TEXT NOT NULL CHECK (agent_name IN ('AGENT_1_OCR','AGENT_2_ANALYSIS','ADMIN_MASTER')),
  document_id TEXT REFERENCES source_documents(document_id),
  canonical_passage_id TEXT,
  job_state TEXT NOT NULL CHECK (job_state IN (
    'QUEUED','RUNNING','PAUSED','COMPLETED','FAILED','CANCELLED','DEAD_LETTER'
  )),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_jobs_agent_state ON agent_jobs(agent_name, job_state);

CREATE TABLE IF NOT EXISTS publish_outbox (
  outbox_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  canonical_passage_id TEXT NOT NULL REFERENCES canonical_passages(canonical_passage_id),
  target_version INTEGER NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('PUBLISH','REVOKE')),
  state TEXT NOT NULL CHECK (state IN ('PENDING','IN_PROGRESS','SYNCED','FAILED','DEAD_LETTER')),
  content_epoch INTEGER NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS system_epochs (
  key TEXT PRIMARY KEY,
  epoch_value INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO system_epochs (key, epoch_value) VALUES ('main_app_knowledge', 1);
