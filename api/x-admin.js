// Owner console API for Santa Claude on X. Bearer ADMIN_SECRET (timing-safe); 503 while ADMIN_SECRET is unset or weak.
//   GET  /api/x-admin                      -> { ok, status, posts }
//   POST /api/x-admin { action, id?, text?, note?, updatedAt? }   actions: approve, reject, edit, regenerate, add_news, retry
//   approve and retry need updatedAt: the value the page read, so the approval is for the text the owner saw.
// Wrong secrets are counted in memory: 429 after 10 from one address, or 20 from everywhere, within 10 minutes.
// Nothing here posts to X: approved posts are sent by /api/x-tick.
import { createHash, timingSafeEqual } from 'node:crypto';
import { loadConfig } from '../lib/config.js';
import { methodNotAllowed, readRawBody, send } from '../lib/http.js';
import { adminAction, adminList } from '../lib/xbot.js';
import { createWriter } from '../lib/xbot-writer.js';

const MIN_SECRET_LENGTH = 16;
const MIN_DISTINCT_CHARS = 4;
const digest = (s) => createHash('sha256').update(String(s)).digest();

/** The secret, or null when it is unset, shorter than 16 characters or trivially weak ("aaaaaaaaaaaaaaaa"). */
export function adminSecret(env = process.env) {
  const s = typeof env.ADMIN_SECRET === 'string' ? env.ADMIN_SECRET.trim() : '';
  if (s.length < MIN_SECRET_LENGTH) return null;
  if (new Set(s).size < MIN_DISTINCT_CHARS) return null;
  return s;
}

function bearer(req) {
  const auth = req.headers['authorization'];
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null;
  return auth.slice(7) || null;
}

export function isAdmin(req, secret) {
  const supplied = bearer(req);
  if (!secret || supplied === null) return false;
  return timingSafeEqual(digest(supplied), digest(secret));
}

/**
 * Counts wrong secrets in a sliding window, per caller and for everyone together (the caller's address comes from
 * a header and can be forged, so the shared count is the one that really bounds guessing).
 * In memory: it resets when the server restarts, and each server instance counts on its own.
 */
export function createFailureLimiter({ max = 10, globalMax = 20, windowMs = 600_000, maxKeys = 2000 } = {}) {
  const byKey = new Map();
  let all = [];
  const fresh = (list, now) => list.filter((t) => now - t < windowMs);
  return {
    blocked(key, now = Date.now()) {
      all = fresh(all, now);
      if (all.length >= globalMax) return true;
      const mine = fresh(byKey.get(key) || [], now);
      if (mine.length) byKey.set(key, mine);
      else byKey.delete(key);
      return mine.length >= max;
    },
    /** Records one wrong secret. Returns how many this caller has in the window. */
    fail(key, now = Date.now()) {
      all = fresh(all, now);
      all.push(now);
      if (!byKey.has(key) && byKey.size >= maxKeys) {
        for (const [k, list] of byKey) if (!fresh(list, now).length) byKey.delete(k);
        if (byKey.size >= maxKeys) byKey.clear(); // the shared count still holds
      }
      const mine = fresh(byKey.get(key) || [], now);
      mine.push(now);
      byKey.set(key, mine);
      return mine.length;
    },
    reset() {
      byKey.clear();
      all = [];
    },
  };
}

export const failures = createFailureLimiter();

/** Caller address for the limiter and the log line. Only address characters are kept, so it is safe to log. */
export function clientAddress(req) {
  const fwd = req.headers['x-forwarded-for'];
  const first = typeof fwd === 'string' ? fwd.split(',')[0] : '';
  const raw = first.trim() || req.socket?.remoteAddress || '';
  return String(raw).replace(/[^0-9a-fA-F:.]/g, '').slice(0, 45) || 'unknown';
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return methodNotAllowed(res, 'GET, POST');
  const secret = adminSecret();
  if (!secret) return send(res, 503, { ok: false, error: 'not configured', missing: ['ADMIN_SECRET'] });
  // No secret sent at all: plain 401, not counted (a stray visitor must not be able to lock the owner out).
  if (bearer(req) === null) return send(res, 401, { ok: false, error: 'unauthorized' });
  const who = clientAddress(req);
  // While the limit is reached nothing is compared, so a guess made during the lockout tells the caller nothing.
  if (failures.blocked(who)) {
    res.setHeader('Retry-After', '600');
    return send(res, 429, { ok: false, error: 'too many wrong attempts, wait 10 minutes' });
  }
  if (!isAdmin(req, secret)) {
    const n = failures.fail(who);
    console.warn(`[x-admin] wrong secret from ${who} (${n} in the last 10 minutes)`); // never the supplied value
    return send(res, 401, { ok: false, error: 'unauthorized' });
  }
  let cfg;
  try {
    cfg = loadConfig();
  } catch {
    return send(res, 500, { ok: false, error: 'server misconfigured' });
  }
  if (!cfg.databaseUrl) return send(res, 503, { ok: false, error: 'not configured', missing: ['DATABASE_URL'] });
  try {
    if (req.method === 'GET') return send(res, 200, await adminList(cfg));
    let body;
    try {
      body = JSON.parse(await readRawBody(req, 8 * 1024));
    } catch (e) {
      return send(res, e?.status === 413 ? 413 : 400, { ok: false, error: 'invalid body' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { ok: false, error: 'invalid body' });
    const r = await adminAction(cfg, body, { writer: createWriter() });
    return send(res, r.status, r.body);
  } catch (e) {
    console.error('[x-admin] failed:', String(e?.message || e).slice(0, 300));
    return send(res, 500, { ok: false, error: 'internal error' });
  }
}
