import { timingSafeEqual } from 'node:crypto';
import { Receiver } from '@upstash/qstash';

export function send(res, status, body, cacheControl = 'no-store') {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

export function methodNotAllowed(res, allow) {
  res.setHeader('Allow', allow);
  send(res, 405, { error: 'method not allowed' });
}

export function query(req) {
  return new URL(req.url || '/', 'http://localhost').searchParams;
}

/** Raw request body as a string (needed byte-exact for QStash signature verification). */
export async function readRawBody(req, maxBytes = 64 * 1024) {
  if (typeof req.rawBody === 'string') return req.rawBody;
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody.toString('utf8');
  if (req.readableEnded || req.complete && req.readable === false) {
    // stream already consumed by the platform; fall back to what it parsed
    if (typeof req.body === 'string') return req.body;
    if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
    return '';
  }
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Bearer DRAW_SECRET or a valid QStash signature for `${SITE_URL}${path}` (or the request's own host). */
export async function isAuthorizedTrigger(req, cfg, rawBody) {
  const auth = req.headers['authorization'];
  if (cfg.drawSecret && typeof auth === 'string' && auth.startsWith('Bearer ')) {
    if (safeEqual(auth.slice(7), cfg.drawSecret)) return true;
  }
  const signature = req.headers['upstash-signature'];
  if (typeof signature !== 'string' || !signature) return false;
  if (!cfg.qstash.currentSigningKey || !cfg.qstash.nextSigningKey) return false;
  const receiver = new Receiver({
    currentSigningKey: cfg.qstash.currentSigningKey,
    nextSigningKey: cfg.qstash.nextSigningKey,
    devMode: false,
  });
  const path = (req.url || '/api/draw').split('?')[0];
  const urls = new Set([`${cfg.siteUrl}${path}`]);
  const host = req.headers['x-forwarded-host'] || req.headers['host'];
  if (typeof host === 'string' && /^[a-z0-9.-]+(:\d+)?$/i.test(host)) urls.add(`https://${host}${path}`);
  for (const url of urls) {
    try {
      if (await receiver.verify({ signature, body: rawBody, url, clockTolerance: 5 })) return true;
    } catch {
      /* try next candidate */
    }
  }
  return false;
}
