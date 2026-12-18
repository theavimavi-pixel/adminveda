# VedaFlow Enterprise Admin Control Center (v28) — Architecture, Quotas & Rollback Runbook

## 1. Ecosystem Architecture

VedaFlow v28 upgrades `vedaflow-founder-admin` into an enterprise knowledge-production control center while preserving all existing v27 features (Founder Passcode + WebAuthn Fingerprint Auth, Gmail Support/Report Triage, Google Drive Auto-Sync + Replicas, VedaPack v2, VedaCipher AES-256-GCM, Matra Repair, Open-Source Agent, Master Agent, Deity Studio, and Offline PWA Vault).

### Three-Agent Intelligence Separation
1. **Agent 1 (`AGENT_1_OCR` — `src/services/enterpriseAgents.ts` + `pageOcr.ts` + `matraRepairAgent.ts`)**:
   - Captures `originalExtractedText` immutably (never silently mutates OCR output).
   - Stores `normalizedSearchText`, `approvedCorrectedText`, `ocrConfidence`, page bounding boxes, missing pages, SHA-256 duplicate pages, and Devanagari flags (`MATRA_UNCERTAIN`, `ANUSVARA_VISARGA_CHECK`, `CHANDRABINDU_CHECK`, `SAMYUKTAKSHARA_BROKEN`, `MISSING_CHAR`, `UNREADABLE_TEXT`).
2. **Agent 2 (`AGENT_2_ANALYSIS` — `src/services/enterpriseAgents.ts` + `bookAnalyzer.ts` + `openSourceAgent.ts`)**:
   - Identifies scripture & edition strictly from text content (never PDF filenames; flags `FILENAME_CONTRADICTS_CONTENT_IGNORED` when mismatched).
   - Separates original scripture from commentary, translations, and footnotes.
   - Outputs Hindi + English summaries, Sanskrit linguistics (Sandhi, Samasa, Vibhakti, Paninian rules, uncertain analyses separated), story context, and `PracticalLesson` records explicitly tagged `INTERPRETATION`.
3. **Admin Master Agent (`ADMIN_MASTER` — `src/services/enterpriseAgents.ts` + `masterScriptureAgent.ts`)**:
   - Independently cross-checks Agent 1 vs Agent 2 and existing corpus for duplicates, contradictions (`RED`), cross-edition variants (`ORANGE`), and missing evidence (`YELLOW`).
   - Hard-coded invariant: `requiresHumanApproval: true` — AI can recommend but NEVER self-approve or publish.

### Main App Retrieval Integrity Fix
- Public search (`/v1/search` and `MainAppPublishedRecord`) scrubs internal PDF filenames, uploader names, Drive file IDs, OCR engine details, and secrets.
- Authorship/attribution queries (e.g. `shiv tandav stotr kisne bola`) filter strictly on verified attribution metadata and block unrelated fallback verses (preventing Bhagavad Gita 2.47 from being displayed under a green `Verified Text` badge when Shiv Tandav Stotra is queried).

---

## 2. Verified Cloudflare Quotas & 10,000 DAU Cost Guardrails (Checked December 2026)

Do **not** assume 10,000 DAU fits within free tiers automatically. Verify usage against official Cloudflare limits:

| Service | Free Tier Allowance | Paid Tier / Overage | Admin Control Center Guardrail |
| :--- | :--- | :--- | :--- |
| **Cloudflare D1** | 5M row reads/day, 100k row writes/day, 5 GB total (500 MB max/DB), 10 DBs, 50 queries/invocation, 7-day Time Travel. *(Daily caps strictly enforced since Sept 1, 2026 — returns errors until 00:00 UTC reset.)* | Workers Paid ($5/mo): 25B reads/mo ($0.001/M), 50M writes/mo ($1.00/M), 5 GB included ($0.75/GB-mo, 10 GB max/DB), 1,000 queries/invocation, 30-day Time Travel. | Batch writes, SHA-256 dedupe, `content_epoch`-keyed edge read cache, never run DDL migrations during user requests. |
| **Cloudflare R2** | 10 GB-month storage/mo, 1M Class A ops/mo, 10M Class B ops/mo, free egress. | Class A $4.50/M, Class B $0.36/M; Standard storage $0.015/GB-mo moving to **$0.0185/GB-mo** on Jan 1, 2027 (Mar 15, 2027 for existing pay-as-you-go). | Content-addressed `private/raw/{sha256}` storage; never re-OCR unchanged files; never serve unapproved media publicly. |
| **External AI** | Disabled by default (`ENTERPRISE_AI_BUDGET_ENABLED=false`). | Strictly bounded by `ENTERPRISE_AI_MAX_CALLS_PER_JOB`. | Zero automatic paid fallback when quota is exhausted. |

---

## 3. Local Verification vs. Cloudflare Deployment (Strict Separation)

### Step A — Local Verification (Run on your developer machine before deploying)
```bash
cp .env.example .env
npm ci
npm run typecheck
npm test
npm run build
```
*(Note: No tests were executed inside the packaging environment because Node.js is not installed there. Run `npm test` locally and verify 100% pass before staging.)*

### Step B — Cloudflare D1 Migration & Worker Staging Deploy
```bash
# 1. Local D1 test migration
npx wrangler d1 migrations apply vedaflow-admin-db --local

# 2. Remote D1 migration (after local verification passes)
npx wrangler d1 migrations apply vedaflow-admin-db --remote

# 3. Set secrets (never commit keys to git or frontend JS)
npx wrangler secret put SESSION_SECRET
npx wrangler secret put FOUNDER_PASSCODE
npx wrangler secret put VEDA_MASTER_KEY
npx wrangler secret put VEDA_INDEX_KEY
npx wrangler secret put PROXY_SECRET

# 4. Deploy Worker
npx wrangler deploy

# 5. Run live smoke test
node scripts/smoke-test.mjs https://admin.vedaflow.me
```

---

## 4. Rollback & Revocation Procedures

1. **Single Passage Revocation (Zero Downtime, 2-Person Sign-Off):**
   - Call `POST /api/enterprise/passages/:id/revoke` with `reason` and distinct `secondApprover`.
   - Removes passage from `published_search_index`, increments `content_epoch`, invalidates caches, preserves all historical `passage_versions` and `audit_logs`.
2. **Worker Release Rollback:**
   ```bash
   npx wrangler deployments list
   npx wrangler rollback <previous-deployment-id>
   ```
3. **Cloudflare D1 Point-in-Time Recovery:**
   ```bash
   npx wrangler d1 time-travel restore vedaflow-admin-db --timestamp=<ISO8601>
   ```
   After restore, replay pending `publish_outbox` rows idempotently so Admin and Main App epochs stay synchronized.
