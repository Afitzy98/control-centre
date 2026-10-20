import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config.js';

const COOKIE = 'cc_session';
const MAX_AGE_S = 60 * 60 * 24 * 90; // 90 days

// The cookie holds a hash of the token, so changing CONTROL_TOKEN logs every device out.
const sessionValue = createHash('sha256').update(`control-centre:${config.token}`).digest('base64url');

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

/**
 * Tailscale Serve adds Tailscale-User-Login to requests from your tailnet devices, replacing any
 * value the client sent. A web page can't forge it either: cross-origin requests with custom headers
 * need a CORS preflight this server never approves, and a DNS-rebinding page arrives with its own
 * Host rather than your *.ts.net name.
 */
function tailscaleUser(req: Request): string | undefined {
  const login = req.headers['tailscale-user-login'];
  if (typeof login !== 'string' || !/\.ts\.net(:\d+)?$/.test(req.headers.host ?? '')) return undefined;
  return config.tailscaleUsers.includes(login.toLowerCase()) ? login : undefined;
}

export function isAuthed(req: Request): boolean {
  if (tailscaleUser(req)) return true;
  if (!config.token) return false;
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return safeEqual(header.slice(7), config.token);
  const cookie = readCookie(req, COOKIE);
  return cookie !== undefined && safeEqual(cookie, sessionValue);
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: 'Not logged in' });
}

// Small in-memory brake on token guessing.
const attempts = new Map<string, { count: number; resetAt: number }>();

export function login(req: Request, res: Response): void {
  const key = req.ip ?? 'unknown';
  const now = Date.now();
  const entry = attempts.get(key);
  if (entry && entry.resetAt > now && entry.count >= 10) {
    res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    return;
  }

  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  if (!config.token || !safeEqual(token, config.token)) {
    attempts.set(key, {
      count: entry && entry.resetAt > now ? entry.count + 1 : 1,
      resetAt: entry && entry.resetAt > now ? entry.resetAt : now + 15 * 60 * 1000,
    });
    res.status(401).json({ error: 'Wrong token' });
    return;
  }

  attempts.delete(key);
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader(
    'Set-Cookie',
    `${COOKIE}=${sessionValue}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE_S}${secure ? '; Secure' : ''}`,
  );
  res.json({ ok: true });
}

export function logout(_req: Request, res: Response): void {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  res.json({ ok: true });
}
