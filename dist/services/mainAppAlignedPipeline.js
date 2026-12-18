"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.MainAppAlignedPipelineService = void 0;
exports.buildIdempotentMainAppD1Statements = buildIdempotentMainAppD1Statements;
/**
 * VedaFlow v3.1 — Enterprise Non-AI Remediated Main-App Aligned Pipeline
 *
 * Key Remediations Implemented (AI provider/model architecture preserved untouched):
 *   - P0: Strict Verification Status Integrity via VerificationStateService (NEVER upgrades YELLOW -> GREEN automatically)
 *   - P0: Zero Fabricated Metadata (no default publisher, no default page "1", no automatic verified source status)
 *   - P0: Centralized Publishing Gate (`evaluatePublishingGate`) required before any publish/sync
 *   - P0: Honest Environment & Sync States (`LOCAL_PREVIEW`, `LOCAL_VALIDATED`, `AWAITING_FOUNDER_APPROVAL`,
 *         `DENIED_RECHECKING`, `APPROVED_PENDING_SYNC`, `SYNC_IN_PROGRESS`, `PARTIAL_SYNC`, `SYNC_FAILED`, `APPROVED_SYNCED`)
 *   - P0: Sequential Durable R2-then-D1 Sync State Machine (strictly sequential, never parallel), full Cloudflare JSON + R2 HEAD validation
 *   - P1: Authenticated AES-256-GCM Encrypted State Storage (`encryptedFileStore.ts`) + optional D1 durability snapshot
 *   - P1: Full-Book Page-Wise & Passage-Wise Processing with bounded batches & `IngestionReconciliationReport` (no `blocks[0]` truncation)
 *   - P1: OCR Confidence Threshold (`OCR_CONFIDENCE_THRESHOLD`) & separate `physicalPdfPageIndex` vs `printedEditionPageLabel`
 *   - P1: True Idempotency — Parameterized D1 Statements, `ON CONFLICT DO UPDATE WHERE ...`, stable canonical answer IDs,
 *         content-hash NO-OP detection (0 duplicate writes, 0 unnecessary `corpus_version` bumps)
 *   - P1/P2: Complete Original-Book Archive (raw file SHA-256 + deterministic encrypted chunks + chunk-to-page manifest) & resumable `retrySyncOperation()`
 */
const node_crypto_1 = __importDefault(require("node:crypto"));
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const env_1 = require("../config/env");
const cloudflareEdgeSync_1 = require("./cloudflareEdgeSync");
const encryptedFileStore_1 = require("./encryptedFileStore");
const enterpriseAgents_1 = require("./enterpriseAgents");
const masterAiAssist_1 = require("./masterAiAssist");
const matraRepairAgent_1 = require("./matraRepairAgent");
const masterScriptureAgent_1 = require("./masterScriptureAgent");
const publishingGate_1 = require("./publishingGate");
const verificationState_1 = require("./verificationState");
const vedaCipher_1 = require("./vedaCipher");
const defaultCloudflareTransport = {
    isConfigured: () => {
        const st = (0, cloudflareEdgeSync_1.getCloudflareEdgeStatus)();
        return Boolean(st.d1Configured && st.r2Configured && st.vedaMasterKeyConfigured);
    },
    uploadAndVerifyR2: (r2Key, packet, expectedSha256) => (0, cloudflareEdgeSync_1.uploadAndVerifyR2Object)(r2Key, packet, expectedSha256),
    executeD1Batch: (statements) => (0, cloudflareEdgeSync_1.executeD1ParameterizedBatch)(statements),
};
function sha256Hex(input) {
    return node_crypto_1.default.createHash('sha256').update(input).digest('hex');
}
function normalizeShastraSearch(text) {
    return String(text || '')
        .normalize('NFC')
        .toLowerCase()
        .replace(/[\u0964\u0965.,;:!?()[\]{}"'`\-–—_/\\]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
function cleanUserField(val) {
    const s = (val ?? '').trim();
    if (!s || (0, publishingGate_1.isFabricatedPlaceholder)(s))
        return null;
    return s;
}
/**
 * Builds parameterized, idempotent D1 SQL statements targeting Main App's exact schema
 * (`schema.sql` + `0001_shastra_preservation_v5.sql` + `0002_canonical_knowledge_v51.sql`).
 *
 * Uses bound `params` (NO concatenated SQL strings), `ON CONFLICT DO UPDATE WHERE ...`
 * (NO blind `INSERT OR REPLACE`), and stable canonical answer IDs (`${canonicalId}_ans_${lang}`).
 */
function buildIdempotentMainAppD1Statements(params) {
    const { session, passagesToSync, actor, actorRole, chunkByPassageId, blindHashByPassageId, shouldBumpCorpusEpoch, corpusVersion, } = params;
    const nowIso = new Date().toISOString();
    const keyId = env_1.env.VEDA_ACTIVE_KEY_ID || 'k1';
    const stmts = [];
    for (const card of passagesToSync) {
        const s = card.shloka;
        const scriptureTitle = card.bookTitle || s.scriptureTitle;
        const editionTitle = card.editionTitle.value || '';
        const publisher = card.publisher.value || '';
        const publicationYear = card.publicationYear.value || '';
        const printedPage = card.printedEditionPageLabel.value || '';
        const citationEvidence = card.citationEvidence.value || '';
        const scriptureId = `scr_${sha256Hex(scriptureTitle.toLowerCase()).slice(0, 14)}`;
        const sourceId = card.sourceId;
        const editionId = card.editionId;
        const passageId = card.passageId;
        const canonicalRefKey = `${scriptureId}:${s.divisionPath || 'main'}:${s.verse || '1'}`;
        const normSearch = normalizeShastraSearch(`${s.sanskrit} ${s.transliteration} ${s.hindi} ${s.english} ${s.spokenBy} ${scriptureTitle}`);
        // 1. shastra_scriptures (update only if changed)
        stmts.push({
            name: `upsert_scripture_${passageId}`,
            sql: `INSERT INTO shastra_scriptures (scripture_id, canonical_title, alternative_titles_json, tradition_category, original_language, original_script, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'Devanagari', ?, ?)
            ON CONFLICT(scripture_id) DO UPDATE SET
              alternative_titles_json = excluded.alternative_titles_json,
              updated_at = excluded.updated_at
            WHERE shastra_scriptures.alternative_titles_json != excluded.alternative_titles_json;`,
            params: [
                scriptureId,
                scriptureTitle,
                JSON.stringify((s.searchAliases || []).slice(0, 8)),
                s.traditionCategory || 'Other Sanatan Tradition',
                s.bhasha || 'Sanskrit',
                nowIso,
                nowIso,
            ],
        });
        // 2. shastra_sources (no fabricated defaults; status reflects human-verified approval)
        stmts.push({
            name: `upsert_source_${passageId}`,
            sql: `INSERT INTO shastra_sources (source_id, source_class, institution_or_publisher, source_title, source_url, archive_identifier, catalog_identifier, acquisition_status, acquisition_notes, created_at)
            VALUES (?, ?, ?, ?, '', ?, '', ?, ?, ?)
            ON CONFLICT(source_id) DO NOTHING;`,
            params: [
                sourceId,
                s.sourceClass,
                publisher,
                editionTitle,
                session.archiveManifest.originalArchiveR2Key,
                s.verificationStatus === 'GREEN' ? 'human_verified' : 'variant_reviewed',
                `Verified by ${actor} (${actorRole}) with evidence: ${citationEvidence}`,
                nowIso,
            ],
        });
        // 3. shastra_editions
        const editionFp = sha256Hex(`${scriptureTitle}|${editionTitle}|${publisher}|${publicationYear}`.toLowerCase());
        stmts.push({
            name: `upsert_edition_${passageId}`,
            sql: `INSERT INTO shastra_editions (edition_id, scripture_id, source_id, edition_title, editor_or_compiler, publisher, publication_year, is_critical_edition, recension_or_tradition, original_script, original_language, manuscript_siglum, edition_fingerprint, created_at)
            VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, 'Devanagari', ?, '', ?, ?)
            ON CONFLICT(edition_fingerprint) DO NOTHING;`,
            params: [
                editionId,
                scriptureId,
                sourceId,
                editionTitle,
                publisher,
                publicationYear,
                s.sourceClass === 'A' ? 1 : 0,
                s.traditionCategory || '',
                s.bhasha || 'Sanskrit',
                editionFp,
                nowIso,
            ],
        });
        // 4. shastra_passages (idempotent conditional update; never overwrites unchanged content)
        stmts.push({
            name: `upsert_passage_${passageId}`,
            sql: `INSERT INTO shastra_passages (passage_id, canonical_ref_key, scripture_id, edition_id, division_id, division_path, passage_type, verse_number, edition_page_number, original_text, original_script, original_language, transliteration, normalized_search_text, chhanda, shaili, content_sha256, ingestion_method, ocr_flagged, approval_status, verification_status, source_class, current_version_num, created_at, updated_at)
            VALUES (?, ?, ?, ?, NULL, ?, 'shloka', ?, ?, ?, 'Devanagari', ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?, ?, ?)
            ON CONFLICT(passage_id) DO UPDATE SET
              transliteration = excluded.transliteration,
              normalized_search_text = excluded.normalized_search_text,
              edition_page_number = excluded.edition_page_number,
              approval_status = 'published',
              verification_status = excluded.verification_status,
              current_version_num = CASE
                WHEN shastra_passages.content_sha256 != excluded.content_sha256 THEN shastra_passages.current_version_num + 1
                ELSE shastra_passages.current_version_num
              END,
              updated_at = excluded.updated_at
            WHERE shastra_passages.content_sha256 != excluded.content_sha256
               OR shastra_passages.verification_status != excluded.verification_status
               OR shastra_passages.approval_status != 'published';`,
            params: [
                passageId,
                canonicalRefKey,
                scriptureId,
                editionId,
                s.divisionPath || '',
                s.verse || '',
                printedPage,
                s.sanskrit,
                s.bhasha || 'Sanskrit',
                s.transliteration || '',
                normSearch,
                s.chhanda || '',
                s.shaili || '',
                card.contentSha256,
                card.ocrEngineMetadata.extractionMethod === 'ocr_extracted' ? 'ocr_extracted' : 'editorial_import',
                card.ocrLowConfidenceFlag ? 1 : 0,
                s.verificationStatus,
                s.sourceClass,
                session.revision,
                nowIso,
                nowIso,
            ],
        });
        // 5. shastra_translations (stable deterministic IDs + conditional upsert)
        const trLayers = [];
        if (s.hindi)
            trLayers.push([`${passageId}_lit_hi`, 'literal', 'hi', '', s.hindi]);
        if (s.english)
            trLayers.push([`${passageId}_lit_en`, 'literal', 'en', '', s.english]);
        if (s.detailedHindi)
            trLayers.push([`${passageId}_det_hi`, 'detailed_bhavartha', 'hi', '', s.detailedHindi]);
        if (s.detailedEnglish)
            trLayers.push([`${passageId}_det_en`, 'detailed_bhavartha', 'en', '', s.detailedEnglish]);
        if (s.commentatorsNote)
            trLayers.push([`${passageId}_bhashya`, 'recognized_bhashya', 'hi', '', s.commentatorsNote]);
        if (s.takeaway)
            trLayers.push([`${passageId}_sutra`, 'concise_summary', 'hi', '', s.takeaway]);
        for (const [tid, layer, lang, ach, body] of trLayers) {
            stmts.push({
                name: `upsert_tr_${tid}`,
                sql: `INSERT INTO shastra_translations (translation_id, passage_id, source_id, layer_type, language, author_or_acharya, tradition_sampradaya, text_body, citation_ref, verification_status, created_at)
              VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)
              ON CONFLICT(translation_id) DO UPDATE SET
                text_body = excluded.text_body,
                verification_status = excluded.verification_status
              WHERE shastra_translations.text_body != excluded.text_body
                 OR shastra_translations.verification_status != excluded.verification_status;`,
                params: [tid, passageId, sourceId, layer, lang, ach, body, citationEvidence, s.verificationStatus, nowIso],
            });
        }
        // 6. shastra_context (conditional upsert)
        const ctx = s.contextIntelligence;
        stmts.push({
            name: `upsert_ctx_${passageId}`,
            sql: `INSERT INTO shastra_context (context_id, passage_id, speaker_name, speaker_role, addressed_to, place_location, before_event, after_event, cause_or_question, intended_subject, connected_characters_json, connected_concepts_json, connected_events_json, source_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)
            ON CONFLICT(passage_id) DO UPDATE SET
              speaker_name = excluded.speaker_name,
              addressed_to = excluded.addressed_to,
              place_location = excluded.place_location,
              cause_or_question = excluded.cause_or_question
            WHERE shastra_context.speaker_name != excluded.speaker_name
               OR shastra_context.cause_or_question != excluded.cause_or_question;`,
            params: [
                `ctx_${passageId}`,
                passageId,
                ctx.speakerName || '',
                ctx.speakerRole || '',
                ctx.addressedTo || '',
                ctx.placeLocation || '',
                ctx.beforeEvent || '',
                ctx.afterEvent || '',
                ctx.causeOrQuestion || '',
                ctx.intendedSubject || '',
                JSON.stringify(ctx.connectedCharacters || []),
                JSON.stringify(ctx.connectedConcepts || []),
                sourceId,
            ],
        });
        // 7. shastra_search_terms (INSERT OR IGNORE for idempotency)
        const terms = [
            ['scripture', scriptureTitle.toLowerCase()],
            ['verse', s.verse || ''],
            ['text', normalizeShastraSearch(s.sanskrit).slice(0, 120)],
        ];
        if (s.spokenBy)
            terms.push(['speaker', s.spokenBy.toLowerCase()]);
        for (const alias of (s.searchAliases || []).slice(0, 10)) {
            const ca = normalizeShastraSearch(alias);
            if (ca)
                terms.push(['hinglish', ca]);
        }
        for (let i = 0; i < terms.length; i++) {
            const [tType, tVal] = terms[i];
            if (!tVal)
                continue;
            stmts.push({
                name: `insert_term_${passageId}_${i}`,
                sql: `INSERT OR IGNORE INTO shastra_search_terms (term_id, passage_id, term_type, term_value) VALUES (?, ?, ?, ?);`,
                params: [`${passageId}_t_${tType}_${sha256Hex(tVal).slice(0, 10)}`, passageId, tType, tVal],
            });
        }
        // 8. Verification & Version audit records (append-only via stable content-hash ID)
        const verId = `ver_${passageId}_${card.contentSha256.slice(0, 10)}_${s.verificationStatus}`;
        stmts.push({
            name: `insert_ver_${passageId}`,
            sql: `INSERT OR IGNORE INTO shastra_verification_records (verification_id, passage_id, claim_text, status, source_id, source_class, citation_evidence, reviewer_id, review_note, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
            params: [
                verId,
                passageId,
                s.provenance,
                s.verificationStatus,
                sourceId,
                s.sourceClass,
                citationEvidence,
                actor,
                `Human verified (${actorRole}); PDF page ${card.physicalPdfPageIndex}`,
                nowIso,
            ],
        });
        stmts.push({
            name: `insert_hist_${passageId}`,
            sql: `INSERT OR IGNORE INTO shastra_version_history (history_id, passage_id, version_num, action, previous_snapshot_json, change_reason, actor_id, created_at)
            VALUES (?, ?, ?, 'published', '{}', ?, ?, ?);`,
            params: [
                `hist_${passageId}_${card.contentSha256.slice(0, 10)}`,
                passageId,
                session.revision,
                `Published after centralized gate pass by ${actor}`,
                actor,
                nowIso,
            ],
        });
        // 9. Layer A/B/E Canonical Knowledge (STABLE canonical answer IDs without `_v${revision}` bloat!)
        const canonicalId = `can_${sha256Hex(`${card.bookId}|${s.verse}|${scriptureTitle}`).slice(0, 14)}`;
        const originClass = s.sourceClass === 'A' ? 'A' : s.sourceClass === 'B' ? 'B' : 'C';
        const citationsJson = JSON.stringify([
            {
                scripture: scriptureTitle,
                edition: editionTitle,
                publisher: publisher || null,
                printedPage: printedPage || null,
                pdfPage: card.physicalPdfPageIndex,
                evidence: citationEvidence,
            },
        ]);
        stmts.push({
            name: `upsert_canonical_concept_${canonicalId}`,
            sql: `INSERT INTO canonical_concepts (canonical_id, domain_category, title_hi, title_en, summary_hi, summary_en, relevant_scriptures_json, origin_class, verification_status, approval_status, content_version, approved_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', 1, ?, ?, ?)
            ON CONFLICT(canonical_id) DO UPDATE SET
              summary_hi = excluded.summary_hi,
              summary_en = excluded.summary_en,
              verification_status = excluded.verification_status,
              approval_status = 'published',
              content_version = canonical_concepts.content_version + 1,
              approved_by = excluded.approved_by,
              updated_at = excluded.updated_at
            WHERE canonical_concepts.summary_hi != excluded.summary_hi
               OR canonical_concepts.summary_en != excluded.summary_en
               OR canonical_concepts.verification_status != excluded.verification_status;`,
            params: [
                canonicalId,
                s.traditionCategory || 'Sanatan Dharma',
                scriptureTitle,
                scriptureTitle,
                s.hindi || '',
                s.english || '',
                JSON.stringify([scriptureTitle]),
                originClass,
                s.verificationStatus,
                actor,
                nowIso,
                nowIso,
            ],
        });
        // Stable canonical_answers IDs (`${canonicalId}_ans_bilingual`, `_hi`, `_en`) — ZERO duplicate rows on identical republish!
        const canonAnswers = [
            [`${canonicalId}_ans_bilingual`, 'bilingual', [s.sanskrit, s.hindi, s.english].filter(Boolean).join('\n\n'), [s.detailedHindi, s.detailedEnglish, s.takeaway].filter(Boolean).join('\n\n')],
            [`${canonicalId}_ans_hi`, 'hi', [s.sanskrit, s.hindi].filter(Boolean).join('\n\n'), [s.detailedHindi, s.commentatorsNote, s.takeaway].filter(Boolean).join('\n\n')],
            [`${canonicalId}_ans_en`, 'en', [s.sanskrit, s.english].filter(Boolean).join('\n\n'), [s.detailedEnglish, s.takeaway].filter(Boolean).join('\n\n')],
        ];
        for (const [aid, lang, ansTxt, ctxTxt] of canonAnswers) {
            stmts.push({
                name: `upsert_canon_ans_${aid}`,
                sql: `INSERT INTO canonical_answers (answer_id, canonical_id, language, origin_class, answer_text, contextual_explanation, citations_json, verification_status, content_version, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
              ON CONFLICT(answer_id) DO UPDATE SET
                answer_text = excluded.answer_text,
                contextual_explanation = excluded.contextual_explanation,
                citations_json = excluded.citations_json,
                verification_status = excluded.verification_status,
                content_version = canonical_answers.content_version + 1,
                updated_at = excluded.updated_at
              WHERE canonical_answers.answer_text != excluded.answer_text
                 OR canonical_answers.contextual_explanation != excluded.contextual_explanation
                 OR canonical_answers.verification_status != excluded.verification_status;`,
                params: [aid, canonicalId, lang, originClass, ansTxt, ctxTxt, citationsJson, s.verificationStatus, nowIso, nowIso],
            });
        }
        const aliases = [
            ...new Set([scriptureTitle, `${scriptureTitle} ${s.verse}`, ...(s.searchAliases || [])]
                .map((a) => String(a || '').trim())
                .filter((a) => a.length >= 2)),
        ].slice(0, 12);
        for (let i = 0; i < aliases.length; i++) {
            const rawA = aliases[i];
            const normA = normalizeShastraSearch(rawA);
            if (!normA)
                continue;
            stmts.push({
                name: `insert_alias_${canonicalId}_${i}`,
                sql: `INSERT OR IGNORE INTO canonical_query_aliases (alias_id, canonical_id, alias_raw, alias_norm, alias_phonetic, detected_language, script, intent_type, created_at)
              VALUES (?, ?, ?, ?, '', 'mixed', 'Mixed', ?, ?);`,
                params: [
                    `${canonicalId}_al_${sha256Hex(normA).slice(0, 10)}`,
                    canonicalId,
                    rawA,
                    normA,
                    s.spokenBy ? 'authorship' : 'scripture_verse',
                    nowIso,
                ],
            });
        }
        // 10. Layer 1 VedaCipher blind index pointer
        const chunkInfo = chunkByPassageId.get(passageId);
        const blindHash = blindHashByPassageId.get(passageId);
        if (chunkInfo && blindHash) {
            stmts.push({
                name: `upsert_blind_${passageId}`,
                sql: `INSERT INTO vedacipher_blind_index (blind_hash, r2_key, index_in_chunk, book_id, updated_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(blind_hash) DO UPDATE SET
                r2_key = excluded.r2_key,
                index_in_chunk = excluded.index_in_chunk,
                updated_at = excluded.updated_at
              WHERE vedacipher_blind_index.r2_key != excluded.r2_key
                 OR vedacipher_blind_index.index_in_chunk != excluded.index_in_chunk;`,
                params: [blindHash, chunkInfo.r2Key, chunkInfo.indexInChunk, card.bookId, nowIso],
            });
        }
    }
    // Book catalog row (1 per book)
    const firstCard = passagesToSync[0];
    if (firstCard) {
        const totalEncBytes = session.archiveManifest.chunkManifest.reduce((acc, c) => acc + c.expectedBytes, 0);
        stmts.push({
            name: `upsert_vc_book_${firstCard.bookId}`,
            sql: `INSERT INTO vedacipher_books (book_id, title, language, total_shlokas, total_chunks, encrypted_bytes, key_id, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(book_id) DO UPDATE SET
              total_shlokas = excluded.total_shlokas,
              total_chunks = excluded.total_chunks,
              encrypted_bytes = excluded.encrypted_bytes,
              updated_at = excluded.updated_at
            WHERE vedacipher_books.total_shlokas != excluded.total_shlokas
               OR vedacipher_books.encrypted_bytes != excluded.encrypted_bytes;`,
            params: [
                firstCard.bookId,
                firstCard.bookTitle || firstCard.shloka.scriptureTitle,
                firstCard.shloka.bhasha || 'Sanskrit',
                passagesToSync.length,
                Math.max(1, session.archiveManifest.chunkManifest.length),
                totalEncBytes,
                keyId,
                nowIso,
            ],
        });
    }
    // 11. Bump corpus_meta ONLY when real published content changed!
    if (shouldBumpCorpusEpoch && corpusVersion) {
        stmts.push({
            name: 'bump_corpus_version',
            sql: `INSERT INTO corpus_meta (meta_key, meta_value, updated_at)
            VALUES ('corpus_version', ?, ?)
            ON CONFLICT(meta_key) DO UPDATE SET
              meta_value = excluded.meta_value,
              updated_at = excluded.updated_at
            WHERE corpus_meta.meta_value != excluded.meta_value;`,
            params: [corpusVersion, nowIso],
        });
    }
    return stmts;
}
class MainAppAlignedPipelineService {
    filePath;
    sessions = {};
    inFlightSyncs = new Set();
    transport;
    constructor(dataDir, transport) {
        const dir = dataDir ?? node_path_1.default.resolve(process.cwd(), 'data');
        node_fs_1.default.mkdirSync(dir, { recursive: true });
        this.filePath = node_path_1.default.join(dir, 'main-aligned-sessions.json');
        this.transport = transport ?? defaultCloudflareTransport;
        this.load();
    }
    load() {
        try {
            const loaded = (0, encryptedFileStore_1.readEncryptedStateFile)(this.filePath);
            if (loaded)
                this.sessions = loaded.data;
        }
        catch (err) {
            if (err.code !== 'ENOENT') {
                throw err;
            }
            this.sessions = {};
        }
    }
    save() {
        const { sha256 } = (0, encryptedFileStore_1.writeEncryptedStateFile)(this.filePath, this.sessions);
        // Asynchronous durable mirror to Cloudflare D1 when configured (protects ephemeral Render Free disks)
        if (env_1.env.NODE_ENV !== 'test' && (0, cloudflareEdgeSync_1.getCloudflareEdgeStatus)().d1Configured) {
            const envelope = (0, encryptedFileStore_1.encryptJsonEnvelope)(this.sessions, this.filePath);
            void (0, cloudflareEdgeSync_1.saveEncryptedStateSnapshotToD1)('main_aligned_sessions', envelope, sha256);
        }
    }
    getStatus() {
        const all = Object.values(this.sessions);
        return {
            ai: (0, masterAiAssist_1.getMasterAiStatus)(),
            edge: (0, cloudflareEdgeSync_1.getCloudflareEdgeStatus)(),
            zeroKvEnforced: true,
            parameterizedD1Statements: true,
            encryptedLocalState: true,
            ocrConfidenceThreshold: env_1.env.OCR_CONFIDENCE_THRESHOLD,
            sessionsCount: all.length,
            pendingApprovalCount: all.filter((s) => s.status === 'AWAITING_FOUNDER_APPROVAL' || s.status === 'LOCAL_PREVIEW').length,
            pendingSyncCount: all.filter((s) => s.status === 'APPROVED_PENDING_SYNC' || s.status === 'PARTIAL_SYNC' || s.status === 'SYNC_FAILED').length,
            approvedSyncedCount: all.filter((s) => s.status === 'APPROVED_SYNCED').length,
        };
    }
    listSessions() {
        return Object.values(this.sessions).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
    getSession(sessionId) {
        return this.sessions[sessionId];
    }
    listSyncOperations() {
        return Object.values(this.sessions)
            .flatMap((s) => s.syncOperations || [])
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .slice(0, 100);
    }
    /**
     * Executes Full-Book Page-Wise & Passage-Wise 3-Agent Collection.
     * Preserves AI integration untouched (`runMasterAiAssist`), enforces NO auto-GREEN,
     * NO fabricated metadata, and produces a complete `IngestionReconciliationReport`.
     */
    async runThreeAgentCollection(params) {
        const tTotal = performance.now();
        const sessionId = params.sessionId || `mas_${Date.now()}_${node_crypto_1.default.randomBytes(3).toString('hex')}`;
        const revision = params.revision ?? 1;
        const traces = [...(params.priorTraces ?? [])];
        const sourceBytes = params.rawFileBuffer ?? Buffer.from(params.rawText, 'utf8');
        const sourceSha256 = sha256Hex(sourceBytes);
        const sourceId = `src_${sourceSha256.slice(0, 14)}`;
        const nowIso = new Date().toISOString();
        // ---- STEP 1: FULL-BOOK PAGE-WISE EXTRACTION (Minor Agent 1) ----
        const t1 = performance.now();
        const rawPages = params.rawText.split(/---PAGE---/i);
        const failedPages = [];
        const skippedPages = [];
        const lowConfidencePages = [];
        const agent1Pages = rawPages.map((raw, idx) => {
            const pageNumber = idx + 1;
            const trimmed = raw.trim();
            if (!trimmed)
                skippedPages.push(pageNumber);
            return {
                pageNumber,
                rawText: trimmed,
                ocrConfidence: params.ocrConfidenceByPage?.[pageNumber],
            };
        });
        if (agent1Pages.every((p) => !p.rawText)) {
            throw new Error('Input document has no extractable text on any page.');
        }
        const extraction = (0, enterpriseAgents_1.runAgent1OcrExtraction)({
            documentId: sessionId,
            jobId: `a1_${sessionId}_r${revision}`,
            documentType: params.sourceType === 'google_drive' ? 'SCANNED_PDF' : 'DIGITAL_TEXT',
            pages: agent1Pages,
        });
        const threshold = env_1.env.OCR_CONFIDENCE_THRESHOLD;
        for (const blk of extraction.blocks) {
            if (blk.blockType === 'UNREADABLE') {
                if (!failedPages.includes(blk.pageNumber))
                    failedPages.push(blk.pageNumber);
            }
            if (blk.ocrConfidence < threshold) {
                if (!lowConfidencePages.includes(blk.pageNumber))
                    lowConfidencePages.push(blk.pageNumber);
            }
        }
        const d1Ms = Number((performance.now() - t1).toFixed(2));
        traces.push({
            stepId: `tr_a1_r${revision}_${Date.now()}`,
            agent: 'MINOR_AGENT_1_OCR',
            status: failedPages.length > 0 || lowConfidencePages.length > 0 ? 'warning' : 'completed',
            durationMs: d1Ms,
            summaryHi: `माइनर एजेंट 1 ने कुल ${extraction.pageCount} पृष्ठ व ${extraction.blocks.length} ब्लॉक निकाले (कम-आत्मविश्वास पृष्ठ: ${lowConfidencePages.length}, विफल: ${failedPages.length})।`,
            summaryEn: `Minor Agent 1 extracted all ${extraction.pageCount} page(s) and ${extraction.blocks.length} block(s) (low-confidence pages: ${lowConfidencePages.length}, failed: ${failedPages.length}).`,
            details: {
                pageCount: extraction.pageCount,
                blocksCount: extraction.blocks.length,
                missingPages: extraction.missingPages,
                duplicatePages: extraction.duplicatePages.length,
                lowConfidencePages,
            },
            timestamp: nowIso,
        });
        // ---- STEP 2: FULL-BOOK PASSAGE-WISE STRUCTURING (Minor Agent 2) ----
        const t2 = performance.now();
        const cleanEdition = cleanUserField(params.declaredEditionTitle);
        const cleanPublisher = cleanUserField(params.declaredPublisher);
        const cleanPubYear = cleanUserField(params.declaredPublicationYear);
        const cleanCitation = cleanUserField(params.declaredCitationEvidence);
        const sourceClass = params.sourceClass ?? (cleanEdition && cleanCitation ? 'B' : 'G');
        const kList = (0, enterpriseAgents_1.runAgent2ScriptureAnalysis)({
            extraction,
            internalSourceFilename: params.internalSourceName,
            declaredEditionName: cleanEdition ?? undefined,
        });
        const d2Ms = Number((performance.now() - t2).toFixed(2));
        traces.push({
            stepId: `tr_a2_r${revision}_${Date.now()}`,
            agent: 'MINOR_AGENT_2_ANALYZER',
            status: 'completed',
            durationMs: d2Ms,
            summaryHi: `माइनर एजेंट 2 ने सभी ${kList.length} प्रकरणों को संरचित किया (कोई मनगढ़ंत प्रकाशक या पृष्ठ संख्या नहीं जोड़ी गई)।`,
            summaryEn: `Minor Agent 2 structured all ${kList.length} passage(s) across the document with zero fabricated metadata.`,
            details: { structuredPassages: kList.length, editionSupplied: Boolean(cleanEdition), publisherSupplied: Boolean(cleanPublisher) },
            timestamp: new Date().toISOString(),
        });
        // ---- STEP 3: EXISTING AI ASSIST (Groq / OpenAI — Architecture Preserved Untouched!) ----
        // Run AI assist on bounded first batch item (preserving exact existing provider/model chain)
        const firstK = kList[0];
        const firstRawBlock = extraction.blocks.find((b) => b.blockId === firstK?.sourceEvidence[0]?.blockId) ?? extraction.blocks[0];
        const firstPure = (0, masterScriptureAgent_1.sanitizePdfBoilerplate)(firstRawBlock.originalExtractedText).cleaned || firstRawBlock.originalExtractedText;
        const aiOut = await (0, masterAiAssist_1.runMasterAiAssist)({
            originalText: firstPure,
            minorAgent1Summary: `TotalPages=${extraction.pageCount}, TotalBlocks=${extraction.blocks.length}, LowConfPages=${lowConfidencePages.length}`,
            minorAgent2Draft: {
                scriptureTitle: firstK?.scriptureIdentity.scriptureName ?? '',
                verse: firstK?.location.verseOrPassageNumber ?? '',
                sanskrit: firstPure,
                hindi: firstK?.summaries.shortHindi ?? '',
                english: firstK?.summaries.shortEnglish ?? '',
            },
            founderFeedback: params.founderFeedback,
            preferredProvider: params.preferredAiProvider,
        });
        traces.push({
            stepId: `tr_ai_r${revision}_${Date.now()}`,
            agent: 'AI_ASSIST',
            status: aiOut.warnings.length > 0 && !aiOut.usedExternalAi ? 'warning' : 'completed',
            durationMs: aiOut.durationMs,
            summaryHi: aiOut.usedExternalAi
                ? `${aiOut.provider.toUpperCase()} (${aiOut.model}) सहायता पूर्ण (स्वचालित रूप से GREEN नहीं किया गया)।`
                : `ऑफ़लाइन मोड (${aiOut.model}): ${aiOut.howAiAssisted}`,
            summaryEn: aiOut.howAiAssisted,
            details: { provider: aiOut.provider, model: aiOut.model, usedExternalAi: aiOut.usedExternalAi },
            timestamp: new Date().toISOString(),
        });
        // ---- STEP 4: ADMIN MASTER AGENT CROSS-VERIFICATION FOR EVERY PASSAGE ----
        const t4 = performance.now();
        const passages = [];
        let rejectedPassages = 0;
        for (let idx = 0; idx < kList.length; idx++) {
            const k = kList[idx];
            const ev = k.sourceEvidence[0];
            const block = extraction.blocks.find((b) => b.blockId === ev?.blockId) ?? extraction.blocks[idx] ?? extraction.blocks[0];
            const cleanPass = (0, masterScriptureAgent_1.sanitizePdfBoilerplate)(block.originalExtractedText);
            const pureText = cleanPass.cleaned || block.originalExtractedText;
            if (block.blockType === 'UNREADABLE' || !pureText.trim()) {
                rejectedPassages++;
                continue;
            }
            const detMeta = (0, masterScriptureAgent_1.detectScriptureMetadata)(pureText, k.scriptureIdentity.scriptureName || '');
            const verseObj = (0, masterScriptureAgent_1.extractNumericVerseNumber)(pureText, k.location.verseOrPassageNumber, idx + 1);
            const masterCheck = (0, enterpriseAgents_1.runAdminMasterCrossVerification)({
                extraction,
                knowledge: k,
                versionNumber: revision,
                existingCorpus: passages.map((p) => ({
                    canonicalPassageId: p.passageId,
                    scriptureId: p.bookId,
                    editionName: p.editionTitle.value,
                    verseOrPassageNumber: p.shloka.verse,
                    originalText: p.shloka.sanskrit,
                })),
            });
            // P0 STRICT VERIFICATION INTEGRITY: Automated extraction NEVER becomes GREEN!
            const initialStatus = (0, verificationState_1.computeInitialAutomatedStatus)({
                hasVariantConflict: masterCheck.variantConflicts.length > 0,
                hasExplicitContradiction: masterCheck.contradictions.length > 0,
            });
            const initialTransition = (0, verificationState_1.transitionVerificationStatus)({
                targetId: k.canonicalPassageId,
                claimText: k.scriptureIdentity.scriptureName || 'Unclassified passage',
                currentStatus: null,
                requestedStatus: initialStatus,
                sourceClass,
                supportingEvidence: cleanCitation,
                contradictoryEvidence: masterCheck.contradictions[0] ?? null,
                variantNote: masterCheck.variantConflicts[0] ?? null,
                hasUnresolvedOcrFlags: block.sanskritFlags.length > 0,
                ocrConfidence: block.ocrConfidence,
                ocrConfidenceThreshold: threshold,
                isHumanReviewer: false,
                actor: 'ADMIN_MASTER_PIPELINE',
                actorRole: 'SYSTEM_PIPELINE',
                reason: `Initial automated extraction (Rev #${revision}); human verification required for GREEN`,
            });
            const aiData = idx === 0 ? aiOut.structured : {};
            const scriptureTitle = (typeof aiData.scriptureTitle === 'string' && aiData.scriptureTitle.trim()) ||
                k.scriptureIdentity.scriptureName ||
                null;
            const safeBookId = (scriptureTitle || 'unidentified-scripture')
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '') || `granth-${sha256Hex(pureText).slice(0, 8)}`;
            const editionId = `ed_${sha256Hex(`${scriptureTitle ?? 'unknown'}|${cleanEdition ?? 'unknown'}|${cleanPublisher ?? ''}`).slice(0, 14)}`;
            const verseStr = (0, masterScriptureAgent_1.devanagariToAsciiDigits)((typeof aiData.verse === 'string' && aiData.verse.trim()) || verseObj.verse);
            const passageContentSha = sha256Hex(`${pureText}||${verseStr}||${editionId}`);
            const passageId = `pas_${sha256Hex(`${safeBookId}|${editionId}|${verseStr}|${pureText}`).slice(0, 14)}`;
            const lowConfFlag = block.ocrConfidence < threshold || block.sanskritFlags.length > 0;
            const diag = (0, matraRepairAgent_1.diagnoseMatraIssues)(pureText);
            const structuredShloka = {
                verse: verseStr,
                sanskrit: pureText,
                transliteration: (typeof aiData.transliteration === 'string' && aiData.transliteration.trim()) ||
                    k.textLayer.transliterationIAST ||
                    '',
                bhasha: (typeof aiData.bhasha === 'string' && aiData.bhasha.trim()) || detMeta.bhasha,
                chhanda: (typeof aiData.chhanda === 'string' && aiData.chhanda.trim()) || detMeta.chhanda,
                shaili: (typeof aiData.shaili === 'string' && aiData.shaili.trim()) || detMeta.shaili,
                scriptureTitle: scriptureTitle ?? '',
                traditionCategory: (typeof aiData.traditionCategory === 'string' && aiData.traditionCategory.trim()) ||
                    k.scriptureIdentity.textualCategory,
                editionTitle: cleanEdition ?? '',
                divisionPath: (typeof aiData.divisionPath === 'string' && aiData.divisionPath.trim()) ||
                    k.location.kandaOrParvaOrSkandha ||
                    detMeta.sectionHint ||
                    '',
                provenance: [scriptureTitle, k.location.kandaOrParvaOrSkandha, verseStr ? `#${verseStr}` : '']
                    .filter(Boolean)
                    .join(' • '),
                sourceClass,
                verificationStatus: initialStatus,
                hindi: (typeof aiData.hindi === 'string' && aiData.hindi.trim()) || k.summaries.shortHindi,
                english: (typeof aiData.english === 'string' && aiData.english.trim()) || k.summaries.shortEnglish,
                detailedHindi: (typeof aiData.detailedHindi === 'string' && aiData.detailedHindi.trim()) || k.summaries.detailedHindi,
                detailedEnglish: (typeof aiData.detailedEnglish === 'string' && aiData.detailedEnglish.trim()) || k.summaries.detailedEnglish,
                commentatorsNote: (typeof aiData.commentatorsNote === 'string' && aiData.commentatorsNote.trim()) ||
                    k.textLayer.commentarySeparated ||
                    '',
                takeaway: (typeof aiData.takeaway === 'string' && aiData.takeaway.trim()) ||
                    k.practicalLessons[0]?.lessonHindi ||
                    '',
                spokenBy: (typeof aiData.contextIntelligence?.speakerName === 'string' && aiData.contextIntelligence.speakerName.trim()) ||
                    k.location.traditionalAttributionOrSpeaker ||
                    k.context.speaker ||
                    '',
                contextPurpose: (typeof aiData.contextIntelligence?.causeOrQuestion === 'string' && aiData.contextIntelligence.causeOrQuestion.trim()) ||
                    k.context.whatHappened,
                forWhom: k.context.listener || '',
                contextIntelligence: {
                    speakerName: k.context.speaker || k.location.traditionalAttributionOrSpeaker || '',
                    speakerRole: '',
                    addressedTo: k.context.listener || '',
                    placeLocation: k.context.where || '',
                    beforeEvent: k.context.beforeContext || '',
                    causeOrQuestion: k.context.whatHappened || '',
                    intendedSubject: k.summaries.mainSubject || '',
                    afterEvent: k.context.afterContext || '',
                    connectedCharacters: k.context.charactersInvolved || [],
                    connectedConcepts: k.summaries.concepts || [],
                    ...(aiData.contextIntelligence && typeof aiData.contextIntelligence === 'object' ? aiData.contextIntelligence : {}),
                },
                padachheda: Array.isArray(aiData.padachheda) && aiData.padachheda.length > 0
                    ? aiData.padachheda
                    : k.linguistics.words.map((w) => ({
                        word: w.surfaceForm,
                        transliteration: '',
                        meaningHi: w.meaningHindi,
                        meaningEn: w.meaningEnglish,
                        grammar: [w.sandhiType, w.samasaType, w.paniniRuleRef].filter(Boolean).join(' • '),
                        dhatu: w.dhatu || '',
                        vibhakti: w.vibhakti || '',
                    })),
                searchAliases: [
                    ...new Set([
                        ...(scriptureTitle ? [scriptureTitle] : []),
                        ...(k.location.traditionalAttributionOrSpeaker ? [k.location.traditionalAttributionOrSpeaker] : []),
                        ...(Array.isArray(aiData.searchAliases) ? aiData.searchAliases.map(String) : []),
                    ]),
                ].slice(0, 14),
            };
            passages.push({
                bookId: safeBookId,
                bookTitle: scriptureTitle,
                passageId,
                editionId,
                sourceId,
                physicalPdfPageIndex: block.pageNumber,
                // NEVER fabricate printed page number "1" or fabricated publisher!
                printedEditionPageLabel: { value: null, provenance: 'missing' },
                publisher: cleanPublisher
                    ? { value: cleanPublisher, provenance: 'user_supplied_unverified', updatedAt: nowIso }
                    : { value: null, provenance: 'missing' },
                publicationYear: cleanPubYear
                    ? { value: cleanPubYear, provenance: 'user_supplied_unverified', updatedAt: nowIso }
                    : { value: null, provenance: 'missing' },
                editionTitle: cleanEdition
                    ? { value: cleanEdition, provenance: 'user_supplied_unverified', updatedAt: nowIso }
                    : { value: null, provenance: 'missing' },
                citationEvidence: cleanCitation
                    ? { value: cleanCitation, provenance: 'user_supplied_unverified', updatedAt: nowIso }
                    : { value: null, provenance: 'missing' },
                ocrConfidence: block.ocrConfidence,
                ocrLowConfidenceFlag: lowConfFlag,
                ocrEngineMetadata: {
                    engine: params.sourceType === 'google_drive' ? 'tesseract.js/pdf-parse' : 'direct-utf8-nfc',
                    languages: extraction.detectedLanguages,
                    extractionMethod: params.sourceType === 'google_drive' ? 'ocr_extracted' : 'digital_text',
                    unresolvedFlags: [
                        ...block.sanskritFlags,
                        ...(diag.totalIssues > 0 ? [`MATRA_ISSUES:${diag.totalIssues}`] : []),
                    ],
                },
                contentSha256: passageContentSha,
                variantNote: masterCheck.variantConflicts[0] ?? null,
                verificationHistory: [initialTransition],
                shloka: {
                    ...structuredShloka,
                    passageId,
                    firstSource: cleanEdition,
                    editionMeta: {
                        editionId,
                        editionTitle: cleanEdition,
                        publisher: cleanPublisher,
                        publicationYear: cleanPubYear,
                    },
                    editionPageNumber: null, // Explicitly null until human supplies printed page label
                    physicalPdfPageIndex: block.pageNumber,
                    isAuthentic: false, // Never authentic before human verification
                    authenticityStatus: initialStatus === 'ORANGE' ? 'variant' : initialStatus === 'RED' ? 'unverified' : 'uncertain',
                    authenticityNote: params.founderFeedback
                        ? `Revised (v${revision}) per Founder feedback: ${params.founderFeedback}`
                        : lowConfFlag
                            ? `OCR confidence (${block.ocrConfidence}) / flags require manual verification before approval.`
                            : 'Awaiting Founder/Reviewer verification and source evidence confirmation.',
                },
            });
        }
        if (passages.length === 0) {
            throw new Error('All pages/blocks were unreadable or rejected; zero structured passages produced.');
        }
        // Build deterministic Original Book Archive Manifest (raw book + encrypted chunk layout)
        const primaryBookId = passages[0].bookId;
        const chunks = (0, vedaCipher_1.createVedaChunks)(passages.map((p) => ({
            ...p.shloka,
            passageId: p.passageId,
            physicalPdfPageIndex: p.physicalPdfPageIndex,
            printedEditionPageLabel: p.printedEditionPageLabel.value,
        })), { bookId: primaryBookId, chunkSize: env_1.env.MAX_PASSAGES_PER_BATCH, sanitize: true });
        const chunkManifest = chunks.map((ch) => {
            const jsonBytes = Buffer.from(JSON.stringify(ch), 'utf8');
            const chunkPassages = ch.shlokas;
            return {
                chunkIndex: ch.chunkIndex,
                r2Key: ch.r2Key,
                passageIds: chunkPassages.map((x) => String(x.passageId || '')).filter(Boolean),
                pageNumbers: [...new Set(chunkPassages.map((x) => Number(x.physicalPdfPageIndex || 1)))],
                expectedBytes: jsonBytes.length,
                sha256: sha256Hex(jsonBytes),
                verifiedInR2: false,
            };
        });
        const archiveManifest = {
            sourceId,
            sourceSha256,
            rawByteLength: sourceBytes.length,
            originalArchiveR2Key: `private/raw/${sourceSha256}.bin`,
            chunkManifest,
            originalArchiveVerifiedInR2: false,
        };
        const reconciliationReport = {
            totalPdfPages: agent1Pages.length,
            extractedPages: agent1Pages.length - skippedPages.length,
            ocrRequiredPages: params.sourceType === 'google_drive' ? agent1Pages.length - skippedPages.length : 0,
            processedPages: agent1Pages.length - skippedPages.length - failedPages.length,
            failedPages,
            skippedPages,
            lowConfidencePages,
            structuredPassages: passages.length,
            rejectedPassages,
            approvedPassages: 0,
            pendingPassages: passages.length,
            ocrConfidenceThreshold: threshold,
        };
        const d4Ms = Number((performance.now() - t4).toFixed(2));
        traces.push({
            stepId: `tr_master_r${revision}_${Date.now()}`,
            agent: 'MASTER_AGENT',
            status: lowConfidencePages.length > 0 ? 'warning' : 'completed',
            durationMs: d4Ms,
            summaryHi: `मास्टर एजेंट ने सभी ${passages.length} प्रकरणों की क्रॉस-जाँच की। प्रारंभिक स्थिति: ${passages[0].shloka.verificationStatus} (मानव सत्यापन से पहले GREEN नहीं होगा)।`,
            summaryEn: `Master Agent cross-verified all ${passages.length} passage(s). Initial status: ${passages[0].shloka.verificationStatus} (strictly no auto-GREEN).`,
            details: {
                reconciliationReport,
                originalArchiveR2Key: archiveManifest.originalArchiveR2Key,
                chunksCount: chunkManifest.length,
            },
            timestamp: new Date().toISOString(),
        });
        const prevSession = this.sessions[sessionId];
        const session = {
            sessionId,
            sourceId,
            sourceSha256,
            revision,
            status: 'AWAITING_FOUNDER_APPROVAL',
            sourceType: params.sourceType,
            internalSourceName: params.internalSourceName,
            internalDriveFileId: params.internalDriveFileId,
            preferredAiProvider: params.preferredAiProvider ?? 'auto',
            aiProviderUsed: aiOut.provider,
            aiModelUsed: aiOut.model,
            howAiAssisted: aiOut.howAiAssisted,
            rawInputText: params.rawText,
            passages,
            mainAppCard: passages[0],
            reconciliationReport,
            archiveManifest,
            lastSyncedContentHash: prevSession?.lastSyncedContentHash ?? null,
            lastCorpusVersion: prevSession?.lastCorpusVersion ?? null,
            traces,
            denialHistory: params.priorDenialHistory ?? [],
            syncOperations: prevSession?.syncOperations ?? [],
            totalPipelineMs: Number((performance.now() - tTotal).toFixed(2)),
            createdAt: prevSession?.createdAt ?? nowIso,
            updatedAt: nowIso,
        };
        this.sessions[sessionId] = session;
        this.save();
        return session;
    }
    /**
     * Explicit Human Verification Status Transition (Centralized VerificationStateService).
     * Required before GREEN or ORANGE publication.
     */
    verifySessionPassage(params) {
        const session = this.sessions[params.sessionId];
        if (!session)
            throw new Error(`Session ${params.sessionId} not found.`);
        const targets = params.passageId
            ? session.passages.filter((p) => p.passageId === params.passageId)
            : session.passages;
        if (targets.length === 0)
            throw new Error(`Passage ${params.passageId} not found in session.`);
        const nowIso = new Date().toISOString();
        for (const card of targets) {
            if (params.editionTitle !== undefined) {
                const clean = cleanUserField(params.editionTitle);
                card.editionTitle = clean
                    ? { value: clean, provenance: 'human_verified', updatedBy: params.actor, updatedAt: nowIso }
                    : { value: null, provenance: 'missing' };
                card.shloka.editionTitle = clean ?? '';
                card.shloka.editionMeta.editionTitle = clean;
                card.shloka.firstSource = clean;
            }
            if (params.publisher !== undefined) {
                const clean = cleanUserField(params.publisher);
                card.publisher = clean
                    ? { value: clean, provenance: 'human_verified', updatedBy: params.actor, updatedAt: nowIso }
                    : { value: null, provenance: 'missing' };
                card.shloka.editionMeta.publisher = clean;
            }
            if (params.publicationYear !== undefined) {
                const clean = cleanUserField(params.publicationYear);
                card.publicationYear = clean
                    ? { value: clean, provenance: 'human_verified', updatedBy: params.actor, updatedAt: nowIso }
                    : { value: null, provenance: 'missing' };
                card.shloka.editionMeta.publicationYear = clean;
            }
            if (params.printedEditionPageLabel !== undefined) {
                const clean = cleanUserField(params.printedEditionPageLabel);
                card.printedEditionPageLabel = clean
                    ? { value: clean, provenance: 'human_verified', updatedBy: params.actor, updatedAt: nowIso }
                    : { value: null, provenance: 'missing' };
                card.shloka.editionPageNumber = clean;
            }
            if (params.citationEvidence !== undefined) {
                const clean = cleanUserField(params.citationEvidence);
                card.citationEvidence = clean
                    ? { value: clean, provenance: 'human_verified', updatedBy: params.actor, updatedAt: nowIso }
                    : { value: null, provenance: 'missing' };
            }
            if (params.sourceClass) {
                card.shloka.sourceClass = params.sourceClass;
            }
            if (params.clearOcrFlagsAfterManualCheck) {
                card.ocrLowConfidenceFlag = false;
                card.ocrEngineMetadata.unresolvedFlags = [];
            }
            const transition = (0, verificationState_1.transitionVerificationStatus)({
                targetId: card.passageId,
                claimText: card.shloka.provenance || card.bookTitle || card.passageId,
                currentStatus: card.shloka.verificationStatus,
                requestedStatus: params.requestedStatus,
                sourceClass: card.shloka.sourceClass,
                supportingEvidence: card.citationEvidence.value,
                contradictoryEvidence: params.contradictoryEvidence ?? null,
                variantNote: params.variantNote ?? card.variantNote,
                hasUnresolvedOcrFlags: card.ocrEngineMetadata.unresolvedFlags.length > 0,
                ocrConfidence: card.ocrLowConfidenceFlag ? card.ocrConfidence : 1,
                ocrConfidenceThreshold: env_1.env.OCR_CONFIDENCE_THRESHOLD,
                isHumanReviewer: true,
                actor: params.actor,
                actorRole: params.actorRole,
                reason: params.reason,
            });
            card.verificationHistory.push(transition);
            card.shloka.verificationStatus = transition.toStatus;
            card.variantNote = transition.variantNote;
            card.shloka.isAuthentic = transition.toStatus === 'GREEN' || transition.toStatus === 'ORANGE';
            card.shloka.authenticityStatus =
                transition.toStatus === 'GREEN'
                    ? 'verified'
                    : transition.toStatus === 'ORANGE'
                        ? 'variant'
                        : transition.toStatus === 'RED'
                            ? 'unverified'
                            : 'uncertain';
        }
        session.mainAppCard = session.passages[0];
        session.status = 'LOCAL_VALIDATED';
        session.updatedAt = nowIso;
        this.save();
        return session;
    }
    /**
     * FOUNDER DENY LOOP: returns feedback to Minor Agents & Master Agent.
     */
    async denyAndRecheck(params) {
        const existing = this.sessions[params.sessionId];
        if (!existing)
            throw new Error(`Session ${params.sessionId} not found.`);
        if (!params.reason.trim())
            throw new Error('Deny reason is mandatory for agent re-check.');
        const nowIso = new Date().toISOString();
        const denialHistory = [
            ...existing.denialHistory,
            {
                revision: existing.revision,
                reason: params.reason.trim(),
                deniedBy: params.actor,
                deniedAt: nowIso,
            },
        ];
        const loopTrace = {
            stepId: `tr_deny_r${existing.revision}_${Date.now()}`,
            agent: 'FOUNDER_GATE',
            status: 'denied_loop',
            durationMs: 0.2,
            summaryHi: `फ़ाउंडर ने Revision #${existing.revision} को Deny किया ("${params.reason.trim()}") — वापस एजेंट्स को पुनर्जाँच हेतु भेजा गया।`,
            summaryEn: `Founder denied Revision #${existing.revision} ("${params.reason.trim()}"). Sent back to agents for re-check.`,
            timestamp: nowIso,
        };
        return this.runThreeAgentCollection({
            sessionId: existing.sessionId,
            revision: existing.revision + 1,
            sourceType: existing.sourceType,
            internalSourceName: existing.internalSourceName,
            internalDriveFileId: existing.internalDriveFileId,
            rawText: existing.rawInputText,
            declaredEditionTitle: existing.mainAppCard.editionTitle.value ?? undefined,
            declaredPublisher: existing.mainAppCard.publisher.value ?? undefined,
            declaredPublicationYear: existing.mainAppCard.publicationYear.value ?? undefined,
            declaredCitationEvidence: existing.mainAppCard.citationEvidence.value ?? undefined,
            sourceClass: existing.mainAppCard.shloka.sourceClass,
            preferredAiProvider: params.preferredAiProvider ?? existing.preferredAiProvider,
            founderFeedback: params.reason.trim(),
            priorDenialHistory: denialHistory,
            priorTraces: [...existing.traces, loopTrace],
        });
    }
    /**
     * FOUNDER APPROVE & DURABLE SYNC STATE MACHINE (P0/P1/P2):
     *   1. Enforces Centralized Publishing Gate on EVERY passage.
     *   2. Prevents concurrent duplicate publishing via `inFlightSyncs` lock.
     *   3. Separates local sandbox (`APPROVED_PENDING_SYNC`) from live Cloudflare (`APPROVED_SYNCED`).
     *   4. Executes R2 upload + HEAD verification FIRST, then parameterized D1 batch SECOND (NO `Promise.all`!).
     *   5. On identical content hash -> NO-OP (0 duplicate D1 writes, 0 R2 re-uploads, 0 corpus epoch bumps).
     *   6. On R2 success + D1 failure -> marks `PARTIAL_SYNC` with verified R2 objects preserved for safe retry.
     */
    async approveAndSyncToCloudflare(params) {
        const session = this.sessions[params.sessionId];
        if (!session)
            throw new Error(`Session ${params.sessionId} not found.`);
        if (this.inFlightSyncs.has(session.sessionId)) {
            throw new Error(`Concurrent publishing blocked: sync operation already in progress for ${session.sessionId}.`);
        }
        // Apply explicit human verification upgrade if supplied along with approval
        if (params.verificationUpgrade) {
            this.verifySessionPassage({
                sessionId: session.sessionId,
                ...params.verificationUpgrade,
                actor: params.actor,
                actorRole: params.actorRole,
            });
        }
        // STEP 1: Centralized Publishing Gate validation on ALL passages
        const rejectedReasons = [];
        for (const card of session.passages) {
            const gate = (0, publishingGate_1.evaluatePublishingGate)({
                sourceId: card.sourceId,
                sourceSha256: session.sourceSha256,
                scriptureTitle: card.bookTitle,
                editionTitle: card.editionTitle.value,
                editionPublisher: card.publisher,
                divisionPath: card.shloka.divisionPath,
                verseNumber: card.shloka.verse,
                originalText: card.shloka.sanskrit,
                physicalPdfPageIndex: card.physicalPdfPageIndex,
                printedEditionPageLabel: card.printedEditionPageLabel,
                citationEvidence: card.citationEvidence.value,
                sourceClass: card.shloka.sourceClass,
                verificationStatus: card.shloka.verificationStatus,
                hasVariantRepresentation: Boolean(card.variantNote),
                hasHumanReview: card.verificationHistory.some((v) => v.actorRole !== 'SYSTEM_PIPELINE'),
                reviewerId: params.actor,
                reviewerRole: params.actorRole,
                hasUnresolvedMandatoryIssues: card.ocrEngineMetadata.unresolvedFlags.length > 0 || card.ocrLowConfidenceFlag,
                hasDuplicateConflict: false,
                hasHindiOrEnglishMeaning: Boolean(card.shloka.hindi || card.shloka.english),
                ocrConfidence: card.ocrConfidence,
                ocrConfidenceThreshold: env_1.env.OCR_CONFIDENCE_THRESHOLD,
            });
            if (!gate.allowed) {
                rejectedReasons.push(`[${card.passageId}] ${gate.reasons.join(' | ')}`);
            }
        }
        if (rejectedReasons.length > 0) {
            throw new Error(`Publishing Gate blocked approval: ${rejectedReasons.join(' ;; ')}`);
        }
        session.reconciliationReport.approvedPassages = session.passages.length;
        session.reconciliationReport.pendingPassages = 0;
        return this.executeDurableSync(session, params.actor, params.actorRole);
    }
    /**
     * Resumes a `PARTIAL_SYNC`, `SYNC_FAILED`, or `APPROVED_PENDING_SYNC` operation safely.
     * Skips R2 objects that were already uploaded and verified on prior attempts.
     */
    async retrySyncOperation(params) {
        const session = this.sessions[params.sessionId];
        if (!session)
            throw new Error(`Session ${params.sessionId} not found.`);
        if (!['APPROVED_PENDING_SYNC', 'PARTIAL_SYNC', 'SYNC_FAILED', 'APPROVED_SYNCED'].includes(session.status)) {
            throw new Error(`Cannot retry sync from state "${session.status}". Complete human verification and approval first.`);
        }
        return this.executeDurableSync(session, params.actor, params.actorRole);
    }
    async executeDurableSync(session, actor, actorRole) {
        const t0 = performance.now();
        this.inFlightSyncs.add(session.sessionId);
        try {
            const startedAt = new Date().toISOString();
            const aggregateContentHash = sha256Hex(JSON.stringify(session.passages.map((p) => ({
                id: p.passageId,
                sha: p.contentSha256,
                status: p.shloka.verificationStatus,
                hi: p.shloka.hindi,
                en: p.shloka.english,
                ed: p.editionTitle.value,
                pub: p.publisher.value,
                pg: p.printedEditionPageLabel.value,
                cit: p.citationEvidence.value,
            }))));
            const idempotencyKey = `sync:${session.sourceId}:${aggregateContentHash.slice(0, 16)}`;
            const retryCount = session.syncOperations.length;
            // Idempotency Check: identical content already synced -> NO-OP (0 writes, 0 epoch bump!)
            if (session.status === 'APPROVED_SYNCED' && session.lastSyncedContentHash === aggregateContentHash) {
                const noopOp = {
                    operationId: `op_${Date.now()}_${node_crypto_1.default.randomBytes(3).toString('hex')}`,
                    idempotencyKey,
                    sessionId: session.sessionId,
                    sourceId: session.sourceId,
                    environment: 'cloudflare_live',
                    status: 'APPROVED_SYNCED',
                    contentSha256: aggregateContentHash,
                    expectedRecordCount: session.passages.length,
                    successfulRecordCount: 0,
                    duplicateNoopCount: session.passages.length,
                    rejectedRecordCount: 0,
                    failedRecordCount: 0,
                    r2Result: { executed: false, uploadedObjects: [], verifiedCount: 0, expectedCount: 0 },
                    d1Result: {
                        executed: false,
                        httpCalls: 0,
                        statementCount: 0,
                        succeededCount: 0,
                        failedCount: 0,
                        totalChanges: 0,
                        totalRowsRead: 0,
                        totalRowsWritten: 0,
                        statements: [],
                    },
                    kvCalls: 0,
                    corpusEpochBumped: false,
                    corpusVersion: session.lastCorpusVersion,
                    reconciliation: {
                        passed: true,
                        status: 'NO_OP_IDENTICAL',
                        summary: 'Identical content hash already synchronized; performed zero-write no-op without bumping corpus epoch.',
                    },
                    retryCount,
                    startedAt,
                    completedAt: new Date().toISOString(),
                };
                session.syncOperations.unshift(noopOp);
                session.cloudSyncResult = noopOp;
                session.updatedAt = new Date().toISOString();
                this.save();
                return session;
            }
            // P0 SANDBOX SEPARATION: Missing Cloudflare credentials NEVER report APPROVED_SYNCED!
            if (!this.transport.isConfigured()) {
                const pendingOp = {
                    operationId: `op_${Date.now()}_${node_crypto_1.default.randomBytes(3).toString('hex')}`,
                    idempotencyKey,
                    sessionId: session.sessionId,
                    sourceId: session.sourceId,
                    environment: 'local_sandbox_not_connected',
                    status: 'APPROVED_PENDING_SYNC',
                    contentSha256: aggregateContentHash,
                    expectedRecordCount: session.passages.length,
                    successfulRecordCount: 0,
                    duplicateNoopCount: 0,
                    rejectedRecordCount: 0,
                    failedRecordCount: 0,
                    r2Result: {
                        executed: false,
                        uploadedObjects: [],
                        verifiedCount: 0,
                        expectedCount: 1 + session.archiveManifest.chunkManifest.length,
                    },
                    d1Result: {
                        executed: false,
                        httpCalls: 0,
                        statementCount: 0,
                        succeededCount: 0,
                        failedCount: 0,
                        totalChanges: 0,
                        totalRowsRead: 0,
                        totalRowsWritten: 0,
                        statements: [],
                    },
                    kvCalls: 0,
                    corpusEpochBumped: false,
                    corpusVersion: null,
                    reconciliation: {
                        passed: false,
                        status: 'NOT_CONNECTED',
                        summary: 'Human approval recorded locally (APPROVED_PENDING_SYNC). Cloudflare D1/R2 credentials are not configured; NO remote writes occurred.',
                    },
                    retryCount,
                    startedAt,
                    completedAt: null,
                };
                session.status = 'APPROVED_PENDING_SYNC';
                session.syncOperations.unshift(pendingOp);
                session.cloudSyncResult = pendingOp;
                session.traces.push({
                    stepId: `tr_pend_${Date.now()}`,
                    agent: 'CLOUDFLARE_SYNC',
                    status: 'pending_sync',
                    durationMs: Number((performance.now() - t0).toFixed(2)),
                    summaryHi: 'फ़ाउंडर अप्रूवल लोकली सेव हुआ (APPROVED_PENDING_SYNC) — Cloudflare क्रेडेंशियल न होने के कारण लाइव सिंक नहीं किया गया।',
                    summaryEn: pendingOp.reconciliation.summary,
                    timestamp: new Date().toISOString(),
                });
                session.updatedAt = new Date().toISOString();
                this.save();
                return session;
            }
            // ---- LIVE CLOUDFLARE DURABLE SYNC STATE MACHINE (STEP A: R2 UPLOAD + VERIFY, THEN STEP B: D1 PARAMETERIZED) ----
            session.status = 'SYNC_IN_PROGRESS';
            this.save();
            const keyId = env_1.env.VEDA_ACTIVE_KEY_ID || 'k1';
            const masterKeyHex = this.transport.masterKeyHex ?? env_1.env.VEDA_MASTER_KEY;
            const uploadedR2 = [];
            const chunks = (0, vedaCipher_1.createVedaChunks)(session.passages.map((p) => ({
                ...p.shloka,
                passageId: p.passageId,
                physicalPdfPageIndex: p.physicalPdfPageIndex,
                printedEditionPageLabel: p.printedEditionPageLabel.value,
            })), { bookId: session.passages[0].bookId, chunkSize: env_1.env.MAX_PASSAGES_PER_BATCH, sanitize: true });
            const chunkByPassageId = new Map();
            const blindHashByPassageId = new Map();
            const expectedR2Count = 1 + chunks.length;
            // STEP A1: Archive encrypted original book source to R2 (skip if already verified on prior partial run)
            try {
                if (!session.archiveManifest.originalArchiveVerifiedInR2) {
                    const rawArchivePacket = (0, vedaCipher_1.encryptChunk)({
                        schema: 'vedabook.raw.v1',
                        sourceId: session.sourceId,
                        sourceSha256: session.sourceSha256,
                        rawText: session.rawInputText,
                    }, masterKeyHex, keyId);
                    const rawRes = await this.transport.uploadAndVerifyR2(session.archiveManifest.originalArchiveR2Key, rawArchivePacket, sha256Hex(rawArchivePacket));
                    uploadedR2.push(rawRes);
                    session.archiveManifest.originalArchiveVerifiedInR2 = rawRes.existsVerified;
                }
                // STEP A2: Upload & verify each encrypted VedaCipher chunk sequentially (bounded, retry-safe)
                for (let ci = 0; ci < chunks.length; ci++) {
                    const ch = chunks[ci];
                    const manifestEntry = session.archiveManifest.chunkManifest[ci];
                    const packet = (0, vedaCipher_1.encryptChunk)(ch, masterKeyHex, keyId);
                    const pktSha = sha256Hex(packet);
                    if (!manifestEntry?.verifiedInR2) {
                        const upRes = await this.transport.uploadAndVerifyR2(ch.r2Key, packet, pktSha);
                        uploadedR2.push(upRes);
                        if (manifestEntry) {
                            manifestEntry.expectedBytes = packet.length;
                            manifestEntry.sha256 = pktSha;
                            manifestEntry.verifiedInR2 = upRes.existsVerified;
                        }
                    }
                    const chPassages = ch.shlokas;
                    chPassages.forEach((item, idxInChunk) => {
                        if (item.passageId) {
                            chunkByPassageId.set(item.passageId, {
                                r2Key: ch.r2Key,
                                indexInChunk: idxInChunk,
                                encryptedBytes: packet.length,
                            });
                        }
                    });
                }
            }
            catch (r2Err) {
                // R2 failed BEFORE D1 started -> SYNC_FAILED, zero D1 corruption!
                const failedOp = {
                    operationId: `op_${Date.now()}_${node_crypto_1.default.randomBytes(3).toString('hex')}`,
                    idempotencyKey,
                    sessionId: session.sessionId,
                    sourceId: session.sourceId,
                    environment: 'cloudflare_live',
                    status: 'SYNC_FAILED',
                    contentSha256: aggregateContentHash,
                    expectedRecordCount: session.passages.length,
                    successfulRecordCount: 0,
                    duplicateNoopCount: 0,
                    rejectedRecordCount: 0,
                    failedRecordCount: session.passages.length,
                    r2Result: {
                        executed: true,
                        uploadedObjects: uploadedR2,
                        verifiedCount: uploadedR2.filter((x) => x.existsVerified).length,
                        expectedCount: expectedR2Count,
                        error: r2Err.message,
                    },
                    d1Result: {
                        executed: false,
                        httpCalls: 0,
                        statementCount: 0,
                        succeededCount: 0,
                        failedCount: 0,
                        totalChanges: 0,
                        totalRowsRead: 0,
                        totalRowsWritten: 0,
                        statements: [],
                    },
                    kvCalls: 0,
                    corpusEpochBumped: false,
                    corpusVersion: null,
                    reconciliation: {
                        passed: false,
                        status: 'FAILED',
                        summary: `R2 upload/verification failed before D1 execution: ${r2Err.message}`,
                    },
                    retryCount,
                    startedAt,
                    completedAt: null,
                };
                session.status = 'SYNC_FAILED';
                session.syncOperations.unshift(failedOp);
                session.cloudSyncResult = failedOp;
                session.updatedAt = new Date().toISOString();
                this.save();
                return session;
            }
            // Compute blind hashes for D1 Layer 1 index
            const indexKey = env_1.env.VEDA_INDEX_KEY.trim();
            for (const p of session.passages) {
                if (indexKey.length >= 16) {
                    try {
                        blindHashByPassageId.set(p.passageId, (0, vedaCipher_1.makeBlindIndex)(p.shloka.sanskrit, indexKey));
                    }
                    catch {
                        blindHashByPassageId.set(p.passageId, null);
                    }
                }
                else {
                    blindHashByPassageId.set(p.passageId, null);
                }
            }
            // STEP B: Execute Parameterized D1 Statements (strict statement-level validation)
            const contentChanged = session.lastSyncedContentHash !== aggregateContentHash;
            const nextCorpusVersion = contentChanged ? `v31-${aggregateContentHash.slice(0, 12)}` : session.lastCorpusVersion;
            const d1Stmts = buildIdempotentMainAppD1Statements({
                session,
                passagesToSync: session.passages,
                actor,
                actorRole,
                chunkByPassageId,
                blindHashByPassageId,
                shouldBumpCorpusEpoch: contentChanged,
                corpusVersion: nextCorpusVersion,
            });
            const d1Report = await this.transport.executeD1Batch(d1Stmts);
            const allR2Verified = session.archiveManifest.originalArchiveVerifiedInR2 &&
                session.archiveManifest.chunkManifest.every((c) => c.verifiedInR2);
            const allD1Ok = d1Report.executed && d1Report.failedCount === 0 && d1Report.succeededCount === d1Report.statementCount;
            // STEP C: Reconcile R2 + D1 outcomes honestly
            if (!allD1Ok || !allR2Verified) {
                const partialOp = {
                    operationId: `op_${Date.now()}_${node_crypto_1.default.randomBytes(3).toString('hex')}`,
                    idempotencyKey,
                    sessionId: session.sessionId,
                    sourceId: session.sourceId,
                    environment: 'cloudflare_live',
                    status: 'PARTIAL_SYNC',
                    contentSha256: aggregateContentHash,
                    expectedRecordCount: session.passages.length,
                    successfulRecordCount: 0,
                    duplicateNoopCount: 0,
                    rejectedRecordCount: 0,
                    failedRecordCount: session.passages.length,
                    r2Result: {
                        executed: true,
                        uploadedObjects: uploadedR2,
                        verifiedCount: session.archiveManifest.chunkManifest.filter((c) => c.verifiedInR2).length + (session.archiveManifest.originalArchiveVerifiedInR2 ? 1 : 0),
                        expectedCount: expectedR2Count,
                    },
                    d1Result: {
                        ...d1Report,
                        error: d1Report.statements.find((s) => !s.success)?.error,
                    },
                    kvCalls: 0,
                    corpusEpochBumped: false,
                    corpusVersion: null,
                    reconciliation: {
                        passed: false,
                        status: 'PARTIAL_FAILURE',
                        summary: `R2 verified (${allR2Verified}) but D1 failed at statement ${d1Report.succeededCount + 1}/${d1Report.statementCount}: ${d1Report.statements.find((s) => !s.success)?.error || "unknown"}`,
                    },
                    retryCount,
                    startedAt,
                    completedAt: null,
                };
                session.status = 'PARTIAL_SYNC';
                session.syncOperations.unshift(partialOp);
                session.cloudSyncResult = partialOp;
                session.traces.push({
                    stepId: `tr_part_${Date.now()}`,
                    agent: 'CLOUDFLARE_SYNC',
                    status: 'partial',
                    durationMs: Number((performance.now() - t0).toFixed(2)),
                    summaryHi: `आंशिक सिंक (PARTIAL_SYNC): R2 ऑब्जेक्ट्स सुरक्षित हैं लेकिन D1 बैच अधूरा रहा — Retry Sync से सुरक्षित रूप से पूरा करें।`,
                    summaryEn: partialOp.reconciliation.summary,
                    timestamp: new Date().toISOString(),
                });
                session.updatedAt = new Date().toISOString();
                this.save();
                return session;
            }
            // All R2 objects verified AND all D1 statements succeeded -> RECONCILED & APPROVED_SYNCED!
            const completedAt = new Date().toISOString();
            const syncedOp = {
                operationId: `op_${Date.now()}_${node_crypto_1.default.randomBytes(3).toString('hex')}`,
                idempotencyKey,
                sessionId: session.sessionId,
                sourceId: session.sourceId,
                environment: 'cloudflare_live',
                status: 'APPROVED_SYNCED',
                contentSha256: aggregateContentHash,
                expectedRecordCount: session.passages.length,
                successfulRecordCount: session.passages.length,
                duplicateNoopCount: 0,
                rejectedRecordCount: 0,
                failedRecordCount: 0,
                r2Result: {
                    executed: true,
                    uploadedObjects: uploadedR2,
                    verifiedCount: expectedR2Count,
                    expectedCount: expectedR2Count,
                },
                d1Result: d1Report,
                kvCalls: 0,
                corpusEpochBumped: contentChanged,
                corpusVersion: nextCorpusVersion,
                reconciliation: {
                    passed: true,
                    status: 'RECONCILED',
                    summary: `Reconciled live sync: ${expectedR2Count}/${expectedR2Count} R2 objects verified + ${d1Report.succeededCount}/${d1Report.statementCount} parameterized D1 statements succeeded (${d1Report.totalChanges} changes, 0 KV calls).`,
                },
                retryCount,
                startedAt,
                completedAt,
            };
            session.status = 'APPROVED_SYNCED';
            session.lastSyncedContentHash = aggregateContentHash;
            session.lastCorpusVersion = nextCorpusVersion;
            session.syncOperations.unshift(syncedOp);
            session.cloudSyncResult = syncedOp;
            session.traces.push({
                stepId: `tr_sync_${Date.now()}`,
                agent: 'CLOUDFLARE_SYNC',
                status: 'synced',
                durationMs: Number((performance.now() - t0).toFixed(2)),
                summaryHi: `लाइव क्लाउडफ़्लेयर सिंक व रीकंसिलिएशन पूर्ण: ${expectedR2Count} R2 ऑब्जेक्ट्स सत्यापित + ${d1Report.succeededCount} पैरामीटराइज़्ड D1 स्टेटमेंट्स सफल (0 KV कॉल)।`,
                summaryEn: syncedOp.reconciliation.summary,
                timestamp: completedAt,
            });
            session.updatedAt = completedAt;
            this.save();
            return session;
        }
        finally {
            this.inFlightSyncs.delete(session.sessionId);
        }
    }
}
exports.MainAppAlignedPipelineService = MainAppAlignedPipelineService;
