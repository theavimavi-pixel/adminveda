# VedaFlow Founder Admin

Founder-only admin command center.

## Two ways to run it

**1. Cloudflare Worker (`worker.js`, `wrangler.toml`)** - serves `public/` and handles founder login
(passcode, optional email/password, fingerprint/WebAuthn). Other `/api/*` calls are proxied to the
Node backend when `BACKEND_URL` is set, otherwise they return 501.

    npx wrangler secret put SESSION_SECRET     # 32+ random characters
    npx wrangler secret put FOUNDER_PASSCODE   # 8-12 digits
    npx wrangler deploy

The Worker refuses to log anyone in until both secrets are set. If `BACKEND_URL` is used, the backend
must have the same `SESSION_SECRET` and `FOUNDER_EMAIL`.

**2. Node backend (`src/`)** - full feature set (Gmail, Drive, VedaPack, sync).

    cp .env.example .env   # fill in values
    npm ci
    npm run dev            # http://localhost:4050
    npm test
    npm run build && npm start

With `NODE_ENV=production` the server will not start while any default secret is still in use.

## Security features

- Worker and Node server: strict CSP, HSTS, no framing, CSRF origin check, `SameSite=Strict` HttpOnly sessions (8 h).
- Worker: per-IP escalating lockout (Durable Object `RateLimiter`: 5 fails = 15 min, doubling up to 24 h),
  sessions bound to the browser's User-Agent, proxy limited to an allowlist of API prefixes, 64 KB body cap on auth.
- Node server: 10 failed logins / 15 min / IP, 1 MB JSON cap (50 MB only on `/api/vedapack`), upload extension allowlist,
  strict `:packId` / `:fileId` validation, Google OAuth `state` check, generic 500 errors.
- Tamper-evident audit log (hash chain). Check it with `GET /api/audit/verify`.
- `ALLOWED_ORIGINS` (optional, comma separated) lets extra origins call the Node API with cookies; default is same-origin only.
- Rotating `SESSION_SECRET` logs everyone out.

Known trade-off: the pages use the Tailwind CDN and inline scripts, so the CSP needs `'unsafe-inline'` for scripts.
Building Tailwind locally and moving scripts to files would let you remove it.

## Drives network, agents and fast search

- **Connected Drives** (menu): the admin Gmail is connected once (Google OAuth; Google APIs do not accept a password) and its token
  is stored encrypted. Folders that up to 5 other Drives share with that account are found automatically. Every pack is copied to all of
  them every minute (`GET /api/drives`, `POST /api/drives/sync`). Each drive has an agent; if the local vault is empty on start,
  or you press **Recover**, the agents restore every pack from their drive (`POST /api/drives/recover`).
  Approvals and the audit log are not backed up to Drives, so restored books must be approved again.
- **Offline**: answers come from the local vault and in-memory index, never from Drive, so they work without internet.
  Drives only hold backup copies and catch up when the net returns. If the admin server itself is down, nothing answers.
- **Fast search**: set `SEARCH_WORKERS` to your CPU cores minus 1 and point the main app at `http://host:4051/v1/search`
  (header `x-api-key`). Workers are read-only, share one port and pick up new approvals within about 2 seconds.
  Each worker keeps its own copy of the index in RAM. Measure on your own machine: `API_KEY=... npm run loadtest`.
  Real data compresses 60 to 85 percent, not to kilobytes; the 98 percent demo figure comes from repetitive sample text.

## Deploying on Cloudflare

See `deploy/DEPLOY-CLOUDFLARE.md` (Worker + Docker backend through a Cloudflare Tunnel) and `.env.production.example`.

## Local-first offline workspace (zero hosted-server cost)

Open `/offline.html` from the app's origin once while online, then install it as a PWA. The page caches its own shell and stores its local records in browser IndexedDB. It can then be reopened offline on that same device. The original Node/Cloudflare admin dashboard and its API-backed features are retained; they are **not** converted to offline mode by this standalone workspace. Gmail, Google Drive, server-side OCR, existing API login, and backend scheduler still require their respective services.

### Two-device peer sync without a signaling server

In `/offline.html`, create an offer on device A and manually copy it to device B. On B paste the offer and choose Create answer; copy the answer back to A and choose Connect. Once connected, choose Send local records. WebRTC uses a direct data channel and no STUN/TURN service. Direct connectivity is not guaranteed on every NAT/firewall/network. Both devices must be awake, online/reachable, and the page open at the same time. There is no automatic background sync while either device is off. Record merge uses last-updated timestamp per record ID; this simple demo data model is not a full conflict-free replicated database.

### Data safety

IndexedDB is browser/device-local and may be cleared by browser storage cleanup. Export backups regularly. The current JSON export is **not encrypted**; store it securely. This local workspace currently stores book/record titles and notes, not the original app's VedaPack binary book files. It is an additive offline workspace, not a complete replacement of the existing backend feature set.


## v10: local file blobs and chunked P2P transfer

The offline workspace can now store original files as Blob objects in IndexedDB and transfer those binaries over the paired WebRTC data channel in 48 KiB chunks with bufferedAmount backpressure. This is best-effort, non-resumable transfer; browser storage quota/eviction applies. JSON export remains metadata-only. This does not yet migrate the Node `data/founder-vault.json` or existing VedaPack `.vpack` files; a verified export/import bridge is still required before retiring the legacy backend. Direct P2P requires both devices awake with the page open and can fail on restrictive NAT/firewall networks without a relay.

## V11 local vault module (corrected and expanded)

The `/offline.html` workspace is a standalone browser-local module. It now stores both text records and original uploaded files in IndexedDB (records and file Blobs), supports JSON backup/restore including file bytes (base64), and transfers the same snapshot over an ordered WebRTC data channel using bounded chunks and basic sequence/length checks. The database schema is versioned and upgraded in place from earlier local-vault versions.

Important limits: JSON backups are **not encrypted**; protect them yourself. Export/import and P2P snapshots temporarily hold file data in memory and are intended for moderate libraries, not arbitrarily large archives. Per-file browser upload is capped at 100 MB and peer snapshot at 200 MB. Browser quota/eviction policies still apply. The WebRTC connection uses no STUN/TURN service, so connectivity is best-effort and can fail across networks/NATs; manual signaling is required and both devices must be awake with the page open. There is no background sync, resumable transfer, authenticated peer identity, or conflict UI. Same-ID records/files use a simple newer-timestamp-wins merge. This is a useful local workspace and backup transport, **not yet a production-grade multi-device database**.

This does not migrate the Node `data/founder-vault.json`, server-side VedaPack archives, approvals, or the Gmail/Google Drive workflows into the browser. Those remain in the existing authenticated backend. Gmail/Drive features inherently require network access and their Google credentials. Do not remove the backend or its data based on this local module.


## v12: authenticated legacy-vault migration bridge

The Node backend now exposes `GET /api/local-migration/export`, protected by the existing founder session. It returns a versioned, no-store JSON snapshot of the existing VedaPack records, sync history, resolved-email IDs and hash-chain audit entries. The offline workspace has an import action that stores these records in separate IndexedDB stores without overwriting its user-created records or modifying the server. The migration is additive and repeatable (same IDs update the local copy). Local v4 JSON backups and P2P snapshots also include the migrated VedaPacks, audit entries, sync history and resolved-email IDs.

To use: run the original Node app, sign in to its dashboard in the same browser/origin, open `/offline.html`, then choose **Import authenticated server vault**. Keep the original server and its backups until you have independently verified the migrated counts and restored sample books. This migration copies VedaPack tokens/manifests and segments as stored by the app; it does not yet implement browser-side VedaPack decoding/restoration or move Gmail/Drive credentials and workflows offline. The JSON response is not encrypted at rest on the browser and should be treated as sensitive. Large vaults may exceed browser memory/storage limits; this endpoint currently exports the full snapshot in one response.


## V13 hardening update

- Local JSON backups are now encrypted client-side with AES-256-GCM. The key is derived from a user-supplied passphrase using PBKDF2-SHA256 (310,000 iterations); the passphrase is never stored. Losing it means the backup cannot be decrypted.
- Migration export is preflight-validated in the browser before records are written, reducing partial imports caused by malformed payloads. This is not a full multi-store atomic transaction; keep the server-side source and an independent backup until the import is verified.
- WebRTC receive-side transfer validates the announced chunk count, sequential order, per-chunk size and exact total bytes. The transport uses WebRTC's DTLS encryption, but peer identity is not independently authenticated: exchange signaling data only through a trusted channel.
- P2P remains a manual direct connection without STUN/TURN, relay, resumable transfer, or background sync. Cross-network connectivity is not guaranteed.
- Existing browser IndexedDB content is not encrypted at rest. The encrypted export protects backup files, not the live browser database. Device/browser account security and storage quotas still apply.

## V14 hardening notes

- Backup import validates the complete payload and decodes file bytes before opening one IndexedDB read-write transaction across all vault stores. This prevents malformed payloads from leaving a partially applied import (browser quota/transaction failures abort the transaction).
- Existing records/files use updatedAt last-write-wins; legacy VedaPack and append-only audit entries are kept by ID (existing IDs are not overwritten). This is a basic merge policy, not a conflict-free replicated data type; concurrent edits can still require manual resolution.
- Direct WebRTC snapshots are capped at 200 MB, require ordered chunks, validate exact byte counts, and verify SHA-256 before parsing/import. There is no resume, TURN relay, or background sync. WebRTC uses DTLS for channel transport protection.
- Exported backup files use PBKDF2-SHA256 (310,000 iterations) and AES-256-GCM. The live IndexedDB database itself is **not encrypted at rest**; device/browser profile protection remains important.
- The server migration endpoint is authenticated and read-only. It migrates stored VedaPack payloads and vault metadata; it does not migrate Gmail/Drive OAuth credentials or make those services work offline.
- Verification in this build: JavaScript syntax checks and ZIP integrity. Full TypeScript build/Vitest were attempted but the supplied `node_modules` tree is incomplete (missing type definitions), so these tests are not claimed as passing. Real browser, two-device, quota, and security testing remain required before production use.


## V15 final candidate notes

- Local snapshot merge now performs its read/compare/write work inside one IndexedDB readwrite transaction, reducing cross-tab lost-update races and ensuring the import is committed atomically.
- WebRTC uses a public STUN service for ICE candidate discovery. No TURN relay is configured; restrictive NAT/firewall networks may still prevent a direct connection.
- This remains a local-first candidate, not a claim of production certification. Browser IndexedDB records are not encrypted at rest; encrypted backup export protects exported backup files only. P2P transfer is not resumable and is capped at 200 MB.
- Google/Gmail/Drive integrations still require their configured network access and OAuth credentials. They are not offline features.


## v28 Enterprise Control Center Upgrade

- Added versioned Admin/Main App contracts (`src/contracts/vedaflow.v1.ts`), 7-role RBAC middleware (`src/middleware/rbac.ts`), Three-Agent Enterprise Orchestrator (`src/services/enterpriseAgents.ts`), persistent Enterprise Control Store (`src/services/enterpriseStore.ts`), authenticated `/api/enterprise/*` API (`src/routes/enterpriseControl.ts`), and Cloudflare D1 SQL migration (`migrations/0001_vedaflow_enterprise_core.sql`).
- Upgraded `public/dashboard.html` with 4 new operational workspaces while preserving all 7 existing tabs:
  - **8. Three-Agent Control & Live Telemetry**
  - **9. Split-Screen Page & Passage Viewer** (Zoom, Page Nav, OCR Bounding Boxes vs. Immutable/Corrected Text & Linguistic Editor)
  - **10. Field-Level Approval & Knowledge Explorer** (16-field selective approval, scholar hold, staged publish, 2-person revocation)
  - **11. Search Debugger & Media Center** (Main App query simulator with authorship guardrail + SHA-256 rights-gated media pipeline)
- Scrubbed internal `sourceFile` and `driveFileId` from `/v1/search` and enforced default-disabled AI budget gate (`ENTERPRISE_AI_BUDGET_ENABLED=false`).
- Added automated Vitest suite in `src/__tests__/enterpriseControlCenter.test.ts` and architecture/rollback runbook in `deploy/ENTERPRISE-ARCHITECTURE-AND-RUNBOOK.md`.
- Run `npm ci && npm run typecheck && npm test` locally before deploying to Cloudflare.
