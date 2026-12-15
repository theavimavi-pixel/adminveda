import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { env } from '../config/env';

const COOKIE_NAME = 'vf_founder_session';

function signSession(email: string, expiresAt: number): string {
  const payload = `${email}|${expiresAt}`;
  const sig = crypto
    .createHmac('sha256', env.SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return `${Buffer.from(payload, 'utf8').toString('base64url')}.${sig}`;
}

export function verifySessionCookie(token?: string): { email: string } | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const payload = Buffer.from(payloadB64, 'base64url').toString('utf8');
  const expectedSig = crypto
    .createHmac('sha256', env.SESSION_SECRET)
    .update(payload)
    .digest('base64url');

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  const [email, expStr] = payload.split('|');
  if (email !== env.FOUNDER_EMAIL || Number(expStr) < Date.now()) {
    return null;
  }
  return { email };
}

export function verifyFounderPasscode(passcode: string): boolean {
  const trimmed = passcode.trim();
  if (!/^\d{8,12}$/.test(trimmed)) return false;

  const providedHash = crypto.createHash('sha256').update(trimmed).digest();
  const expectedHash = crypto.createHash('sha256').update(env.FOUNDER_PASSCODE).digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

export function verifyFounderCredentials(email: string, password: string): boolean {
  const normalizedEmail = email.trim().toLowerCase();
  const expectedEmail = env.FOUNDER_EMAIL.trim().toLowerCase();
  if (normalizedEmail !== expectedEmail) return false;

  const providedHash = crypto.createHash('sha256').update(password).digest();
  const expectedHash = crypto.createHash('sha256').update(env.FOUNDER_PASSWORD).digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

export function issueFounderSessionCookie(res: Response, email: string): void {
  const ttlMs = 8 * 60 * 60 * 1000; // 8 hours
  const token = signSession(email, Date.now() + ttlMs);
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: env.NODE_ENV === 'production',
    maxAge: ttlMs,
    path: '/',
  });
}

export function clearFounderSessionCookie(res: Response): void {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

export function requireFounderAuth(req: Request, res: Response, next: NextFunction): void {
  if (env.PROXY_SECRET) {
    const given = Buffer.from(req.get('x-proxy-secret') ?? '');
    const want = Buffer.from(env.PROXY_SECRET);
    const proxiedEmail = (req.get('x-founder-email') ?? '').trim().toLowerCase();
    if (
      given.length === want.length &&
      crypto.timingSafeEqual(given, want) &&
      proxiedEmail === env.FOUNDER_EMAIL.trim().toLowerCase()
    ) {
      next();
      return;
    }
  }
  const token = req.cookies?.[COOKIE_NAME] as string | undefined;
  const verified = verifySessionCookie(token);
  if (!verified) {
    res.status(401).json({ error: 'Founder authentication required' });
    return;
  }
  next();
}
