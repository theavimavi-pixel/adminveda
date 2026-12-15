/**
 * Generates cryptographically secure 256-bit keys for VedaFlow Phase 1.
 * NEVER commit generated keys to GitHub!
 */
import crypto from "node:crypto";

const masterKey = crypto.randomBytes(32).toString("hex");
const indexKey = crypto.randomBytes(32).toString("hex");

console.log("================================================================");
console.log("  VedaFlow Phase 1 — Generated 256-bit Secret Keys");
console.log("================================================================\n");

console.log(`VEDA_MASTER_KEY=${masterKey}`);
console.log(`VEDA_INDEX_KEY=${indexKey}\n`);

console.log("--- 1. Save in BOTH Cloudflare Workers (admin.vedaflow.me & vedaflow.me) ---");
console.log("Run these commands inside your admin repo AND your main vedaflow.me repo:\n");
console.log("  npx wrangler secret put VEDA_MASTER_KEY");
console.log("  # Paste VEDA_MASTER_KEY above and press Enter\n");
console.log("  npx wrangler secret put VEDA_INDEX_KEY");
console.log("  # Paste VEDA_INDEX_KEY above and press Enter\n");

console.log("--- 2. Save in Render.com Environment Variables (for Phase 2 Backend) ---");
console.log("  VEDA_MASTER_KEY = <paste same value>");
console.log("  VEDA_INDEX_KEY  = <paste same value>");
console.log("  VEDA_ACTIVE_KEY_ID = k1\n");

console.log("IMPORTANT: Store a backup copy of these two keys in a safe password manager.");
console.log("           If lost, encrypted R2/D1 data cannot be decrypted.");
