import crypto from 'node:crypto';

// Zero-signup, per-browser workspaces. Each browser gets a random workspace id
// stored in an HMAC-signed, httpOnly cookie. The id doubles as a "workspace key"
// the user can copy to another device to sync their history.

export const COOKIE = 'vaani_ws';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

export function sign(value, secret) {
  const mac = crypto.createHmac('sha256', secret).update(value).digest('base64url');
  return `${value}.${mac}`;
}

export function unsign(signed, secret) {
  if (typeof signed !== 'string') return null;
  const i = signed.lastIndexOf('.');
  if (i <= 0) return null;
  const value = signed.slice(0, i);
  const expected = Buffer.from(sign(value, secret));
  const actual = Buffer.from(signed);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  return value;
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || k in out) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[k] = part.slice(i + 1).trim();
    }
  }
  return out;
}

/** Resolve the owner id from a raw Cookie header; returns null when absent/invalid. */
export function ownerFromCookieHeader(header, secret) {
  const v = unsign(parseCookies(header)[COOKIE], secret);
  return isUuid(v) ? v.toLowerCase() : null;
}

export function cookieOptions(config) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProd,
    path: '/',
    maxAge: 1000 * 60 * 60 * 24 * 400,
  };
}

export function setOwnerCookie(res, ownerId, config) {
  res.cookie(COOKIE, sign(ownerId, config.sessionSecret), cookieOptions(config));
}

/** Express middleware: attaches req.ownerId, issuing a new workspace when needed. */
export function identity(config) {
  return (req, res, next) => {
    let owner = ownerFromCookieHeader(req.headers.cookie, config.sessionSecret);
    if (!owner) {
      owner = crypto.randomUUID();
      setOwnerCookie(res, owner, config);
    }
    req.ownerId = owner;
    next();
  };
}
