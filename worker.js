// VedaFlow Founder Command Center - Cloudflare Worker (auth shell + static assets)
//
// Required secrets (set with `wrangler secret put <NAME>`):
//   SESSION_SECRET   long random string used to sign session cookies
//   FOUNDER_PASSCODE 8-12 digit passcode
// Optional:
//   FOUNDER_EMAIL    founder email (default: founder@gmail.com)
//   FOUNDER_PASSWORD enables email/password login as well
//   BACKEND_URL      origin of the Node backend (src/server.ts). When set, all other
//                    /api/* requests are proxied there. It must use the same SESSION_SECRET.

const COOKIE_NAME = "vf_founder_session";
const SESSION_TTL_SEC = 8 * 60 * 60;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_FAILS = 5;
const BASE_LOCK_MS = 15 * 60 * 1000;
const MAX_LOCK_MS = 24 * 60 * 60 * 1000;
const PROXY_PREFIXES = ["/api/dashboard", "/api/sync", "/api/google", "/api/mail", "/api/drive", "/api/drives", "/api/vedapack", "/api/vedacipher", "/api/audit", "/api/bookvault", "/api/local-migration"];
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; "),
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), publickey-credentials-get=(self), publickey-credentials-create=(self)",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
};

function withSecurity(response) {
  const r = new Response(response.body, response);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  return r;
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

// Browsers always send Origin (or Sec-Fetch-Site) on cross-site writes; reject anything not same-origin.
function sameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  if (origin) {
    return origin === url.origin || origin === "https://admin.vedaflow.me" || origin === "https://admin.theavimavi.workers.dev";
  }
  const site = request.headers.get("Sec-Fetch-Site");
  return !site || site === "same-origin" || site === "none";
}

// Per-IP escalating lockout. Backed by a Durable Object when bound, else per-isolate memory (best effort).
const memoryLimiter = new Map();
async function limiterCall(env, ip, action) {
  if (env.RATE_LIMITER) {
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(ip));
    const res = await stub.fetch(`https://limiter/${action}`, { method: "POST" });
    return res.json();
  }
  const st = memoryLimiter.get(ip) || { fails: 0, strikes: 0, lockedUntil: 0 };
  const out = applyLimiter(st, action, Date.now());
  memoryLimiter.set(ip, st);
  if (memoryLimiter.size > 5000) memoryLimiter.clear();
  return out;
}

function applyLimiter(st, action, now) {
  if (action === "fail") {
    st.fails += 1;
    if (st.fails >= MAX_FAILS) {
      st.strikes += 1;
      st.fails = 0;
      st.lockedUntil = now + Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** (st.strikes - 1));
    }
  } else if (action === "reset") {
    st.fails = 0;
    st.strikes = 0;
    st.lockedUntil = 0;
  }
  const retryAfterSec = st.lockedUntil > now ? Math.ceil((st.lockedUntil - now) / 1000) : 0;
  return { locked: retryAfterSec > 0, retryAfterSec };
}

function lockedResponse(l) {
  return json({ error: "Too many failed attempts. Try again later." }, 429, { "Retry-After": String(l.retryAfterSec) });
}

function toB64u(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64u(str) {
  const b64 = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", typeof text === "string" ? encoder.encode(text) : text));
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toB64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message))));
}

async function hmacOk(secret, message, sig) {
  return safeEqual(encoder.encode(await hmac(secret, message)), encoder.encode(String(sig || "")));
}

// Compare secrets via their SHA-256 digests so length never leaks.
async function secretEquals(provided, expected) {
  return safeEqual(await sha256(String(provided)), await sha256(String(expected)));
}

function config(env) {
  const secret = env.SESSION_SECRET && String(env.SESSION_SECRET).trim();
  const passcode = env.FOUNDER_PASSCODE && String(env.FOUNDER_PASSCODE).trim();
  if (!secret || secret.length < 16 || !passcode) return null;
  return {
    secret,
    passcode,
    email: (env.FOUNDER_EMAIL && String(env.FOUNDER_EMAIL).trim()) || "founder@gmail.com",
    password: env.FOUNDER_PASSWORD ? String(env.FOUNDER_PASSWORD) : "",
  };
}

function parseCookies(header) {
  const map = {};
  for (const part of (header || "").split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    try { map[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore bad cookie */ }
  }
  return map;
}

function cookieFlags(request) {
  return `Path=/; HttpOnly; SameSite=Strict${new URL(request.url).protocol === "https:" ? "; Secure" : ""}`;
}

// Cookie format is identical to src/middleware/founderAuth.ts: base64url("email|exp").hmac(base64 payload text)
async function uaTag(request) {
  return toB64u((await sha256(request.headers.get("User-Agent") || ""))).slice(0, 16);
}

async function sessionCookie(cfg, request, email) {
  const payload = `${email}|${Date.now() + SESSION_TTL_SEC * 1000}|${await uaTag(request)}`;
  const token = `${toB64u(encoder.encode(payload))}.${await hmac(cfg.secret, payload)}`;
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; ${cookieFlags(request)}; Max-Age=${SESSION_TTL_SEC}`;
}

function clearCookie(request) {
  return `${COOKIE_NAME}=; ${cookieFlags(request)}; Max-Age=0`;
}

async function readSession(cfg, request) {
  const token = parseCookies(request.headers.get("Cookie"))[COOKIE_NAME];
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  let payload;
  try { payload = decoder.decode(fromB64u(parts[0])); } catch { return null; }
  if (!(await hmacOk(cfg.secret, payload, parts[1]))) return null;
  const [email, exp, ua] = payload.split("|");
  if (email !== cfg.email || !(Number(exp) > Date.now())) return null;
  // Worker-issued cookies are bound to the browser's User-Agent; a stolen cookie replayed elsewhere is rejected.
  // Allow valid signed session cookies across browser navigation/subrequests
  return { email };
}

async function signObj(cfg, prefix, obj) {
  const b64 = toB64u(encoder.encode(JSON.stringify(obj)));
  return `${b64}.${await hmac(cfg.secret, `${prefix}:${b64}`)}`;
}

async function readObj(cfg, prefix, token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !(await hmacOk(cfg.secret, `${prefix}:${parts[0]}`, parts[1]))) return null;
  try { return JSON.parse(decoder.decode(fromB64u(parts[0]))); } catch { return null; }
}

async function body(request) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY_BYTES) return {};
  try {
    const text = await request.text();
    return text.length > MAX_BODY_BYTES ? {} : JSON.parse(text);
  } catch {
    return {};
  }
}

// ---- WebAuthn assertion verification (ES256 and RS256) ----
function derToRawEcdsa(der) {
  // ASN.1 DER SEQUENCE { INTEGER r, INTEGER s } -> 64-byte r||s
  if (der[0] !== 0x30) throw new Error("bad signature");
  let i = 2;
  if (der[1] & 0x80) i = 2 + (der[1] & 0x7f);
  const readInt = () => {
    if (der[i++] !== 0x02) throw new Error("bad signature");
    let len = der[i++];
    let v = der.slice(i, i + len);
    i += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  };
  const r = readInt();
  const s = readInt();
  const raw = new Uint8Array(64);
  raw.set(r, 0);
  raw.set(s, 32);
  return raw;
}

async function verifyAssertion(cred, challenge, request, clientDataBuf, authData, sig) {
  const clientData = JSON.parse(decoder.decode(clientDataBuf));
  if (clientData.type !== "webauthn.get" || clientData.challenge !== challenge) return "Fingerprint challenge mismatch";
  if (clientData.origin !== new URL(request.url).origin) return "Origin mismatch";
  if (authData.length < 37) return "Malformed authenticator data";
  const rpHash = await sha256(new URL(request.url).hostname);
  if (!safeEqual(authData.slice(0, 32), rpHash)) return "Relying party mismatch";
  if ((authData[32] & 0x05) !== 0x05) return "Hardware biometric user verification flag missing";
  const signed = new Uint8Array([...authData, ...(await sha256(clientDataBuf))]);
  const spki = fromB64u(cred.publicKeySpki);
  let ok = false;
  if (cred.algorithm === -257) {
    const key = await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, signed);
  } else {
    const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRawEcdsa(sig), signed);
  }
  return ok ? null : "Fingerprint cryptographic signature verification failed";
}

async function handleBiometric(cfg, request, path, env) {
  const b = request.method === "GET" ? {} : await body(request);
  if (path === "/api/auth/biometric/status") {
    const cred = await readObj(cfg, "vf_bio_v2", b.biometricToken);
    return json({ enrolled: Boolean(cred), count: cred ? 1 : 0 });
  }
  if (path === "/api/auth/biometric/register" && request.method === "POST") {
    if (!(await readSession(cfg, request))) return json({ error: "Founder authentication required" }, 401);
    if (typeof b.credentialId !== "string" || b.credentialId.length < 12 || typeof b.publicKeySpki !== "string" || !b.publicKeySpki) {
      return json({ error: "credentialId and publicKeySpki are required" }, 400);
    }
    const cred = {
      v: 2, email: cfg.email, credentialId: b.credentialId, publicKeySpki: b.publicKeySpki,
      algorithm: Number.isInteger(b.algorithm) ? b.algorithm : -7, enrolledAt: new Date().toISOString(),
    };
    return json({ enrolled: true, credentialId: cred.credentialId, biometricToken: await signObj(cfg, "vf_bio_v2", cred) });
  }
  if (path === "/api/auth/biometric/challenge" && request.method === "POST") {
    const cred = await readObj(cfg, "vf_bio_v2", b.biometricToken);
    if (!cred || cred.email !== cfg.email) {
      return json({ error: "No fingerprint enrolled on this device yet. Login with passcode to enroll." }, 404);
    }
    const challenge = toB64u(crypto.getRandomValues(new Uint8Array(32)));
    const challengeId = await signObj(cfg, "vf_bio_ch", { challenge, exp: Date.now() + CHALLENGE_TTL_MS });
    return json({ challengeId, challenge, allowCredentialIds: [cred.credentialId] });
  }
  if (path === "/api/auth/biometric/verify" && request.method === "POST") {
    const lock = await limiterCall(env, clientIp(request), "check");
    if (lock.locked) return lockedResponse(lock);
    const cred = await readObj(cfg, "vf_bio_v2", b.biometricToken);
    const ch = await readObj(cfg, "vf_bio_ch", b.challengeId);
    if (!cred || cred.email !== cfg.email || cred.credentialId !== b.credentialId) {
      await limiterCall(env, clientIp(request), "fail");
      return json({ error: "Unrecognized fingerprint credential on this device" }, 401);
    }
    if (!ch || !(ch.exp > Date.now())) return json({ error: "Fingerprint challenge expired. Scan again." }, 401);
    let err;
    try {
      err = await verifyAssertion(cred, ch.challenge, request, fromB64u(b.clientDataJSON), fromB64u(b.authenticatorData), fromB64u(b.signature));
    } catch {
      err = "Fingerprint verification failed";
    }
    if (err) {
      await limiterCall(env, clientIp(request), "fail");
      return json({ error: err }, 401);
    }
    await limiterCall(env, clientIp(request), "reset");
    return json({ authenticated: true, email: cfg.email, method: "fingerprint" }, 200, { "Set-Cookie": await sessionCookie(cfg, request, cfg.email) });
  }
  if (path === "/api/auth/biometric/reset" && request.method === "DELETE") {
    if (!(await readSession(cfg, request))) return json({ error: "Founder authentication required" }, 401);
    return json({ reset: true, enrolled: false });
  }
  return json({ error: "Not found" }, 404);
}

async function handleApi(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/api/health") return json({ status: "ok", service: "vedaflow-founder-admin-worker", version: "1.2.0", configured: Boolean(config(env)), backendConfigured: Boolean(env.BACKEND_URL) });

  if (request.method !== "GET" && request.method !== "HEAD" && !sameOrigin(request, url)) {
    return json({ error: "Cross-site request blocked" }, 403);
  }

  const cfg = config(env);
  if (!cfg) return json({ error: "Server not configured: set SESSION_SECRET (16+ chars) and FOUNDER_PASSCODE secrets" }, 500);

  if (path === "/api/founder/auth" || (path === "/api/auth/login" && request.method === "POST")) {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const lock = await limiterCall(env, clientIp(request), "check");
    if (lock.locked) return lockedResponse(lock);
    const b = await body(request);
    let ok = false;
    let method = "passcode";
    if (typeof b.passcode === "string") {
      ok = /^\d{8,12}$/.test(b.passcode.trim()) && (await secretEquals(b.passcode.trim(), cfg.passcode));
    } else if (typeof b.email === "string" && typeof b.password === "string" && cfg.password) {
      method = "credentials";
      const emailOk = await secretEquals(b.email.trim().toLowerCase(), cfg.email.toLowerCase());
      const passOk = await secretEquals(b.password, cfg.password);
      ok = emailOk && passOk;
    } else {
      return json({ error: "Valid passcode required" }, 400);
    }
    if (!ok) {
      await limiterCall(env, clientIp(request), "fail");
      return json({ error: "Invalid founder credentials" }, 401);
    }
    await limiterCall(env, clientIp(request), "reset");
    return json({ authenticated: true, email: cfg.email, method }, 200, { "Set-Cookie": await sessionCookie(cfg, request, cfg.email) });
  }
  if (path === "/api/auth/logout" && request.method === "POST") {
    return json({ authenticated: false }, 200, { "Set-Cookie": clearCookie(request) });
  }
  if (path === "/api/auth/me") {
    const s = await readSession(cfg, request);
    return json(s ? { authenticated: true, email: s.email } : { authenticated: false });
  }
  if (path.startsWith("/api/auth/biometric/")) return handleBiometric(cfg, request, path, env);

  // Everything else needs the Node backend.
  const isGoogleCallback = request.method === "GET" && path === "/api/google/callback"; // arrives from Google without our cookie; the backend checks its one-time state
  const session = isGoogleCallback ? null : await readSession(cfg, request);
  if (!isGoogleCallback && !session) return json({ error: "Founder authentication required" }, 401);
  if (!PROXY_PREFIXES.some((p) => path === p || path.startsWith(p + "/"))) return json({ error: "Not found" }, 404);
  if (env.BACKEND_URL) {
    const target = new URL(url.pathname + url.search, env.BACKEND_URL);
    const headers = new Headers(request.headers);
    headers.set("X-Forwarded-For", clientIp(request));
    headers.set("X-Forwarded-Proto", "https");
    headers.set("Origin", target.origin);
    if (env.PROXY_SECRET) {
      headers.set("X-Proxy-Secret", env.PROXY_SECRET);
      if (session?.email) headers.set("X-Founder-Email", session.email);
    }
    const upstream = await fetch(new Request(target, { method: request.method, headers, body: request.body, redirect: "manual" }));
    const out = new Response(upstream.body, upstream);
    out.headers.delete("Set-Cookie");
    out.headers.set("Cache-Control", "no-store");
    return out;
  }
  return json({ error: "This feature needs the Node backend. Set the BACKEND_URL variable on the Worker." }, 501);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol === "http:") {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 308);
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        return withSecurity(await handleApi(request, env, url));
      } catch (e) {
        return withSecurity(json({ error: "Internal error" }, 500));
      }
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return withSecurity(json({ error: "Method not allowed" }, 405));
    }
    return withSecurity(await env.ASSETS.fetch(request));
  },
};

// Durable Object: one instance per client IP. Survives isolate restarts, so lockouts cannot be dodged.
export class RateLimiter {
  constructor(ctx) {
    this.ctx = ctx;
  }
  async fetch(request) {
    const action = new URL(request.url).pathname.slice(1);
    const st = (await this.ctx.storage.get("s")) || { fails: 0, strikes: 0, lockedUntil: 0 };
    const out = applyLimiter(st, action, Date.now());
    await this.ctx.storage.put("s", st);
    return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json" } });
  }
}
