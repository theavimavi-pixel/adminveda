-- VedaFlow Main App v2.2 + Admin v19 Shared D1 Schema
-- Safe to run multiple times (IF NOT EXISTS)

CREATE TABLE IF NOT EXISTS vedacipher_books (
  book_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  language TEXT,
  total_shlokas INTEGER NOT NULL,
  total_chunks INTEGER NOT NULL,
  encrypted_bytes INTEGER NOT NULL,
  key_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vedacipher_blind_index (
  blind_hash TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  index_in_chunk INTEGER NOT NULL,
  book_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_response_cache (
  cache_key TEXT PRIMARY KEY,
  query_preview TEXT,
  mode TEXT NOT NULL DEFAULT 'vyakhya',
  language TEXT NOT NULL DEFAULT 'bilingual',
  depth TEXT NOT NULL DEFAULT 'scholarly',
  provider TEXT,
  model TEXT,
  answer TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_hit_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_rate_limits (
  rate_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS citation_reports (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  verse TEXT,
  reason TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS search_telemetry (
  query_hash TEXT PRIMARY KEY,
  layer TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  last_seen TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_books_updated ON vedacipher_books(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_blind_book ON vedacipher_blind_index(book_id);
CREATE INDEX IF NOT EXISTS idx_ai_cache_hits ON ai_response_cache(hits DESC);
CREATE INDEX IF NOT EXISTS idx_reports_created ON citation_reports(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_telemetry_hits ON search_telemetry(hits DESC);

CREATE TABLE IF NOT EXISTS deity_assets (
  deity_id TEXT PRIMARY KEY,
  name_hi TEXT NOT NULL,
  name_en TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  keywords TEXT NOT NULL DEFAULT '',
  r2_key TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'image/jpeg',
  bytes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deity_primary ON deity_assets(is_primary DESC, updated_at DESC);

-- VedaFlow v2.8 Master Agent Collective Wisdom (10+ query synthesis) & Native Phone Push Notifications
CREATE TABLE IF NOT EXISTS collective_topic_wisdom (
  canonical_topic TEXT PRIMARY KEY,
  friendly_label TEXT NOT NULL,
  ask_count INTEGER NOT NULL DEFAULT 1,
  variant_queries_json TEXT NOT NULL DEFAULT '[]',
  synthesized_summary TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_notifications (
  notif_id TEXT PRIMARY KEY,
  slot_key TEXT NOT NULL,
  slot_label_hi TEXT NOT NULL,
  title_hi TEXT NOT NULL,
  body_hi TEXT NOT NULL,
  curiosity_prompt_hi TEXT NOT NULL,
  related_query TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT NOT NULL DEFAULT '',
  auth TEXT NOT NULL DEFAULT '',
  slot_prefs TEXT NOT NULL DEFAULT 'all',
  fail_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_sent_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_collective_asks ON collective_topic_wisdom(ask_count DESC);
CREATE INDEX IF NOT EXISTS idx_notif_created ON daily_notifications(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_push_fail ON push_subscriptions(fail_count ASC);

-- VedaFlow v4.1.0 Corpus Version Epoch for Global Cache Invalidation
CREATE TABLE IF NOT EXISTS corpus_meta (
  meta_key TEXT PRIMARY KEY,
  meta_value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- VedaFlow v5.0.0 — Master Scripture Intelligence & Shastra Text Preservation Schema
-- Non-destructive additive migration (preserves 100% of v4.x tables & Admin v19 compatibility)
-- Safe to run multiple times (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS)

-- 1. Canonical Scriptures Registry
CREATE TABLE IF NOT EXISTS shastra_scriptures (
  scripture_id TEXT PRIMARY KEY,
  canonical_title TEXT NOT NULL,
  alternative_titles_json TEXT NOT NULL DEFAULT '[]',
  tradition_category TEXT NOT NULL DEFAULT 'Other Sanatan Tradition',
  original_language TEXT NOT NULL DEFAULT 'Sanskrit',
  original_script TEXT NOT NULL DEFAULT 'Devanagari',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 2. Provenance & Source Authenticity Registry (Classes A through G)
CREATE TABLE IF NOT EXISTS shastra_sources (
  source_id TEXT PRIMARY KEY,
  source_class TEXT NOT NULL CHECK (source_class IN ('A','B','C','D','E','F','G')),
  institution_or_publisher TEXT NOT NULL DEFAULT '',
  source_title TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  archive_identifier TEXT NOT NULL DEFAULT '',
  catalog_identifier TEXT NOT NULL DEFAULT '',
  acquisition_status TEXT NOT NULL DEFAULT 'acquired_pending_review',
  acquisition_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

-- 3. Editions & Manuscripts Registry (edition-specific identifiers prevent merging editions)
CREATE TABLE IF NOT EXISTS shastra_editions (
  edition_id TEXT PRIMARY KEY,
  scripture_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  edition_title TEXT NOT NULL,
  editor_or_compiler TEXT NOT NULL DEFAULT '',
  publisher TEXT NOT NULL DEFAULT '',
  publication_year TEXT NOT NULL DEFAULT '',
  is_critical_edition INTEGER NOT NULL DEFAULT 0,
  recension_or_tradition TEXT NOT NULL DEFAULT '',
  original_script TEXT NOT NULL DEFAULT 'Devanagari',
  original_language TEXT NOT NULL DEFAULT 'Sanskrit',
  manuscript_siglum TEXT NOT NULL DEFAULT '',
  edition_fingerprint TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  FOREIGN KEY (scripture_id) REFERENCES shastra_scriptures(scripture_id),
  FOREIGN KEY (source_id) REFERENCES shastra_sources(source_id)
);

-- 4. Structural Divisions (Volume, Kanda, Parva, Skandha, Sarga, Adhyaya, Mandala, Sukta, etc.)
CREATE TABLE IF NOT EXISTS shastra_divisions (
  division_id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL,
  parent_division_id TEXT,
  division_type TEXT NOT NULL,
  division_number TEXT NOT NULL,
  division_title TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (edition_id) REFERENCES shastra_editions(edition_id)
);

-- 5. Immutable Original Passages / Shlokas / Mantras / Sutras
--    original_text is preserved verbatim; normalized_search_text is stored separately!
CREATE TABLE IF NOT EXISTS shastra_passages (
  passage_id TEXT PRIMARY KEY,
  canonical_ref_key TEXT NOT NULL,
  scripture_id TEXT NOT NULL,
  edition_id TEXT NOT NULL,
  division_id TEXT,
  division_path TEXT NOT NULL DEFAULT '',
  passage_type TEXT NOT NULL DEFAULT 'shloka',
  verse_number TEXT NOT NULL DEFAULT '',
  edition_page_number TEXT NOT NULL DEFAULT '',
  original_text TEXT NOT NULL,
  original_script TEXT NOT NULL DEFAULT 'Devanagari',
  original_language TEXT NOT NULL DEFAULT 'Sanskrit',
  transliteration TEXT NOT NULL DEFAULT '',
  normalized_search_text TEXT NOT NULL,
  chhanda TEXT NOT NULL DEFAULT '',
  shaili TEXT NOT NULL DEFAULT '',
  content_sha256 TEXT NOT NULL,
  ingestion_method TEXT NOT NULL DEFAULT 'manual_scholar'
    CHECK (ingestion_method IN ('manual_scholar','critical_import','ocr_extracted','editorial_import')),
  ocr_flagged INTEGER NOT NULL DEFAULT 0,
  approval_status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (approval_status IN ('draft','pending_review','published','revoked')),
  verification_status TEXT NOT NULL DEFAULT 'YELLOW'
    CHECK (verification_status IN ('GREEN','RED','YELLOW','ORANGE')),
  source_class TEXT NOT NULL DEFAULT 'G'
    CHECK (source_class IN ('A','B','C','D','E','F','G')),
  current_version_num INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (edition_id, content_sha256),
  FOREIGN KEY (scripture_id) REFERENCES shastra_scriptures(scripture_id),
  FOREIGN KEY (edition_id) REFERENCES shastra_editions(edition_id)
);

-- 6. Independent Word-by-Word (Padachheda) Intelligence
CREATE TABLE IF NOT EXISTS shastra_words (
  word_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL,
  position_index INTEGER NOT NULL,
  original_word TEXT NOT NULL,
  transliteration TEXT NOT NULL DEFAULT '',
  grammatical_form TEXT NOT NULL DEFAULT '',
  dhatu TEXT NOT NULL DEFAULT '',
  gender TEXT NOT NULL DEFAULT '',
  number_vacana TEXT NOT NULL DEFAULT '',
  vibhakti TEXT NOT NULL DEFAULT '',
  person_purusha TEXT NOT NULL DEFAULT '',
  lakara TEXT NOT NULL DEFAULT '',
  meaning_hi TEXT NOT NULL DEFAULT '',
  meaning_en TEXT NOT NULL DEFAULT '',
  contextual_meaning TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (passage_id) REFERENCES shastra_passages(passage_id)
);

-- 7. Separate Sandhi & Samasa Analyses
CREATE TABLE IF NOT EXISTS shastra_sandhi_samasa (
  analysis_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL,
  analysis_kind TEXT NOT NULL CHECK (analysis_kind IN ('sandhi','samasa')),
  compound_or_phrase TEXT NOT NULL,
  viccheda_or_vigraha TEXT NOT NULL,
  classification TEXT NOT NULL DEFAULT '',
  explanation TEXT NOT NULL DEFAULT '',
  is_uncertain INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (passage_id) REFERENCES shastra_passages(passage_id)
);

-- 8. Separate Grammatical & Paninian Analyses
CREATE TABLE IF NOT EXISTS shastra_grammar (
  grammar_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL,
  target_word TEXT NOT NULL,
  dhatu TEXT NOT NULL DEFAULT '',
  pratyaya TEXT NOT NULL DEFAULT '',
  upasarga TEXT NOT NULL DEFAULT '',
  vibhakti TEXT NOT NULL DEFAULT '',
  lakara TEXT NOT NULL DEFAULT '',
  purusha TEXT NOT NULL DEFAULT '',
  vacana TEXT NOT NULL DEFAULT '',
  pada TEXT NOT NULL DEFAULT '',
  morphological_structure TEXT NOT NULL DEFAULT '',
  panini_sutra_ref TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (passage_id) REFERENCES shastra_passages(passage_id)
);

-- 9. Strictly Separated Translations, Bhashyas & Interpretations
CREATE TABLE IF NOT EXISTS shastra_translations (
  translation_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL,
  source_id TEXT,
  layer_type TEXT NOT NULL CHECK (layer_type IN (
    'literal','contextual','traditional','recognized_bhashya',
    'modern_scholarly','detailed_bhavartha','concise_summary'
  )),
  language TEXT NOT NULL DEFAULT 'hi',
  author_or_acharya TEXT NOT NULL DEFAULT '',
  tradition_sampradaya TEXT NOT NULL DEFAULT '',
  text_body TEXT NOT NULL,
  citation_ref TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'YELLOW'
    CHECK (verification_status IN ('GREEN','RED','YELLOW','ORANGE')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (passage_id) REFERENCES shastra_passages(passage_id)
);

-- 10. Contextual Intelligence (Speaker, Listener, Setting, Preceding/Following Events, Connected Entities)
CREATE TABLE IF NOT EXISTS shastra_context (
  context_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL UNIQUE,
  speaker_name TEXT NOT NULL DEFAULT '',
  speaker_role TEXT NOT NULL DEFAULT '',
  addressed_to TEXT NOT NULL DEFAULT '',
  place_location TEXT NOT NULL DEFAULT '',
  before_event TEXT NOT NULL DEFAULT '',
  after_event TEXT NOT NULL DEFAULT '',
  cause_or_question TEXT NOT NULL DEFAULT '',
  intended_subject TEXT NOT NULL DEFAULT '',
  connected_characters_json TEXT NOT NULL DEFAULT '[]',
  connected_concepts_json TEXT NOT NULL DEFAULT '[]',
  connected_events_json TEXT NOT NULL DEFAULT '[]',
  source_id TEXT,
  FOREIGN KEY (passage_id) REFERENCES shastra_passages(passage_id)
);

-- 11. Edition-Specific Textual Variants & Recension Differences
CREATE TABLE IF NOT EXISTS shastra_variants (
  variant_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL,
  canonical_ref_key TEXT NOT NULL,
  compare_edition_id TEXT,
  source_id TEXT,
  variant_type TEXT NOT NULL DEFAULT 'reading_difference'
    CHECK (variant_type IN ('reading_difference','omission','addition','numbering_difference','recension_difference')),
  variant_text TEXT NOT NULL,
  variant_verse_number TEXT NOT NULL DEFAULT '',
  is_critical_edition INTEGER NOT NULL DEFAULT 0,
  editorial_footnote TEXT NOT NULL DEFAULT '',
  tradition_note TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (passage_id) REFERENCES shastra_passages(passage_id)
);

-- 12. Claim-Level & Passage-Level Verification Records (Evidence Trail)
CREATE TABLE IF NOT EXISTS shastra_verification_records (
  verification_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL,
  claim_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('GREEN','RED','YELLOW','ORANGE')),
  source_id TEXT,
  source_class TEXT NOT NULL CHECK (source_class IN ('A','B','C','D','E','F','G')),
  citation_evidence TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  review_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (passage_id) REFERENCES shastra_passages(passage_id)
);

-- 13. Immutable Version, Correction & Revocation Audit Trail
CREATE TABLE IF NOT EXISTS shastra_version_history (
  history_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL,
  version_num INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('ingested','reviewed','corrected','published','revoked')),
  previous_snapshot_json TEXT NOT NULL DEFAULT '{}',
  change_reason TEXT NOT NULL DEFAULT '',
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (passage_id) REFERENCES shastra_passages(passage_id)
);

-- 14. Multi-Language / Multi-Dimension Search Index
CREATE TABLE IF NOT EXISTS shastra_search_terms (
  term_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL,
  term_type TEXT NOT NULL CHECK (term_type IN (
    'text','roman','hindi','english','hinglish','verse','chapter',
    'scripture','speaker','concept','meaning','grammar'
  )),
  term_value TEXT NOT NULL,
  FOREIGN KEY (passage_id) REFERENCES shastra_passages(passage_id)
);

CREATE INDEX IF NOT EXISTS idx_shastra_editions_scripture ON shastra_editions(scripture_id);
CREATE INDEX IF NOT EXISTS idx_shastra_divisions_edition ON shastra_divisions(edition_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_shastra_passages_ref ON shastra_passages(canonical_ref_key);
CREATE INDEX IF NOT EXISTS idx_shastra_passages_status ON shastra_passages(approval_status, verification_status);
CREATE INDEX IF NOT EXISTS idx_shastra_passages_verse ON shastra_passages(verse_number);
CREATE INDEX IF NOT EXISTS idx_shastra_words_passage ON shastra_words(passage_id, position_index);
CREATE INDEX IF NOT EXISTS idx_shastra_sandhi_passage ON shastra_sandhi_samasa(passage_id);
CREATE INDEX IF NOT EXISTS idx_shastra_grammar_passage ON shastra_grammar(passage_id);
CREATE INDEX IF NOT EXISTS idx_shastra_translations_passage ON shastra_translations(passage_id, layer_type);
CREATE INDEX IF NOT EXISTS idx_shastra_variants_passage ON shastra_variants(passage_id);
CREATE INDEX IF NOT EXISTS idx_shastra_verif_passage ON shastra_verification_records(passage_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shastra_hist_passage ON shastra_version_history(passage_id, version_num DESC);
CREATE INDEX IF NOT EXISTS idx_shastra_terms_lookup ON shastra_search_terms(term_type, term_value);
CREATE INDEX IF NOT EXISTS idx_shastra_terms_passage ON shastra_search_terms(passage_id);

-- VedaFlow v5.1.0 — Canonical Knowledge, Multilingual Query Index, Character Knowledge Graph & Pending Review Queue
-- Strictly additive migration. Run via controlled deployment ONLY (never in runtime user request paths).

-- LAYER A: CANONICAL KNOWLEDGE DATABASE (Approved Concepts, Canonical Answers & Claim-Level Verifications)
CREATE TABLE IF NOT EXISTS canonical_concepts (
  canonical_id TEXT PRIMARY KEY,
  domain_category TEXT NOT NULL DEFAULT 'Sanatan Dharma',
  title_hi TEXT NOT NULL,
  title_en TEXT NOT NULL,
  summary_hi TEXT NOT NULL DEFAULT '',
  summary_en TEXT NOT NULL DEFAULT '',
  relevant_scriptures_json TEXT NOT NULL DEFAULT '[]',
  origin_class TEXT NOT NULL DEFAULT 'C' CHECK (origin_class IN ('A','B','C','D','E')),
  verification_status TEXT NOT NULL DEFAULT 'YELLOW' CHECK (verification_status IN ('GREEN','ORANGE','YELLOW','RED')),
  approval_status TEXT NOT NULL DEFAULT 'pending_review' CHECK (approval_status IN ('draft','pending_review','published','revoked')),
  content_version INTEGER NOT NULL DEFAULT 1,
  approved_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- LAYER E: ANSWER AND EXPLANATION STORE (Language-specific verified renderings linked to canonical_id)
CREATE TABLE IF NOT EXISTS canonical_answers (
  answer_id TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'bilingual',
  origin_class TEXT NOT NULL DEFAULT 'C' CHECK (origin_class IN ('A','B','C','D','E')),
  answer_text TEXT NOT NULL,
  contextual_explanation TEXT NOT NULL DEFAULT '',
  citations_json TEXT NOT NULL DEFAULT '[]',
  verification_status TEXT NOT NULL DEFAULT 'YELLOW' CHECK (verification_status IN ('GREEN','ORANGE','YELLOW','RED')),
  content_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (canonical_id, language, content_version),
  FOREIGN KEY (canonical_id) REFERENCES canonical_concepts(canonical_id)
);

CREATE TABLE IF NOT EXISTS canonical_claim_verifications (
  claim_id TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL,
  claim_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('GREEN','ORANGE','YELLOW','RED')),
  supporting_evidence TEXT NOT NULL DEFAULT '',
  contradicting_evidence TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  reviewer_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (canonical_id) REFERENCES canonical_concepts(canonical_id)
);

-- LAYER B: MULTILINGUAL QUERY INDEX (Aliases, transliterations, misspellings -> canonical_id; zero duplicate answers!)
CREATE TABLE IF NOT EXISTS canonical_query_aliases (
  alias_id TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL,
  alias_raw TEXT NOT NULL,
  alias_norm TEXT NOT NULL,
  alias_phonetic TEXT NOT NULL DEFAULT '',
  detected_language TEXT NOT NULL DEFAULT 'mixed',
  script TEXT NOT NULL DEFAULT 'Mixed',
  intent_type TEXT NOT NULL DEFAULT 'general',
  created_at TEXT NOT NULL,
  UNIQUE (canonical_id, alias_norm),
  FOREIGN KEY (canonical_id) REFERENCES canonical_concepts(canonical_id)
);

-- LAYER D: CHARACTER KNOWLEDGE GRAPH (Entities & Source-Grounded Relationship Edges)
CREATE TABLE IF NOT EXISTS kg_entities (
  entity_id TEXT PRIMARY KEY,
  canonical_name_en TEXT NOT NULL,
  canonical_name_hi TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN (
    'deity','rishi','king','queen','character','dynasty','event','place','concept','scripture'
  )),
  aliases_json TEXT NOT NULL DEFAULT '[]',
  description_hi TEXT NOT NULL DEFAULT '',
  description_en TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'YELLOW' CHECK (verification_status IN ('GREEN','ORANGE','YELLOW','RED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kg_relationships (
  edge_id TEXT PRIMARY KEY,
  from_entity_id TEXT NOT NULL,
  relation_type TEXT NOT NULL CHECK (relation_type IN (
    'parent_of','child_of','spouse_of','sibling_of','teacher_of','student_of',
    'belongs_to_dynasty','participated_in','located_at','mentioned_in','authored','incarnation_of'
  )),
  to_entity_id TEXT NOT NULL,
  source_evidence TEXT NOT NULL,
  citation_ref TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'YELLOW' CHECK (verification_status IN ('GREEN','ORANGE','YELLOW','RED')),
  created_at TEXT NOT NULL,
  UNIQUE (from_entity_id, relation_type, to_entity_id),
  FOREIGN KEY (from_entity_id) REFERENCES kg_entities(entity_id),
  FOREIGN KEY (to_entity_id) REFERENCES kg_entities(entity_id)
);

-- LAYER F: PENDING KNOWLEDGE / REVIEW QUEUE (AI drafts, unverified research, conflicting evidence, reviewer tasks)
CREATE TABLE IF NOT EXISTS pending_knowledge_queue (
  queue_id TEXT PRIMARY KEY,
  queue_type TEXT NOT NULL CHECK (queue_type IN (
    'unverified_research','ai_assisted_draft','conflicting_evidence','missing_reference','alias_suggestion'
  )),
  proposed_canonical_id TEXT NOT NULL DEFAULT '',
  original_query TEXT NOT NULL,
  structured_query_json TEXT NOT NULL DEFAULT '{}',
  draft_payload_json TEXT NOT NULL DEFAULT '{}',
  origin_class TEXT NOT NULL DEFAULT 'D' CHECK (origin_class IN ('D','E')),
  provisional_status TEXT NOT NULL DEFAULT 'YELLOW' CHECK (provisional_status IN ('YELLOW','ORANGE','RED')),
  corpus_coverage_note TEXT NOT NULL DEFAULT '',
  submitted_by TEXT NOT NULL DEFAULT 'system',
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved','rejected','needs_evidence')),
  reviewer_id TEXT NOT NULL DEFAULT '',
  review_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  reviewed_at TEXT
);

-- GLOBAL QUOTA & AUDIT LOGS
CREATE TABLE IF NOT EXISTS admin_audit_log (
  audit_id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_canon_concepts_status ON canonical_concepts(approval_status, verification_status);
CREATE INDEX IF NOT EXISTS idx_canon_answers_cid ON canonical_answers(canonical_id, language);
CREATE INDEX IF NOT EXISTS idx_canon_claims_cid ON canonical_claim_verifications(canonical_id);
CREATE INDEX IF NOT EXISTS idx_canon_aliases_norm ON canonical_query_aliases(alias_norm);
CREATE INDEX IF NOT EXISTS idx_canon_aliases_phon ON canonical_query_aliases(alias_phonetic);
CREATE INDEX IF NOT EXISTS idx_kg_entities_type ON kg_entities(entity_type);
CREATE INDEX IF NOT EXISTS idx_kg_rel_from ON kg_relationships(from_entity_id);
CREATE INDEX IF NOT EXISTS idx_kg_rel_to ON kg_relationships(to_entity_id);
CREATE INDEX IF NOT EXISTS idx_pending_queue_status ON pending_knowledge_queue(review_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_log(created_at DESC);
