// Production web server for Render (and any plain Node host).
// Serves the static site and routes /api/<name> to the same handlers Vercel used.
//   node server.mjs            (PORT from the environment, default 10000)
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const ROUTES = ['draw', 'state', 'winners', 'verify', 'wallet', 'x-tick', 'x-admin', 'claim-fees'];
const root = fileURLToPath(new URL('.', import.meta.url));
// A map without a prototype: /api/constructor or /api/valueOf must be "not found", never an inherited function.
const handlers = Object.assign(
  Object.create(null),
  Object.fromEntries(await Promise.all(ROUTES.map(async (r) => [r, (await import(`./api/${r}.js`)).default]))),
);

// Only these files are public. Everything else (lib/, api/ source, package files, .env) is never served.
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  '/index.html': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  // Owner console for Santa Claude on X. The page holds no secrets; its API needs Bearer ADMIN_SECRET.
  '/admin': ['admin.html', 'text/html; charset=utf-8', 'no-store'],
  '/og.png': ['og.png', 'image/png', 'public, max-age=86400'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml', 'public, max-age=86400'],
  '/favicon-32.png': ['favicon-32.png', 'image/png', 'public, max-age=86400'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png', 'public, max-age=86400'],
  '/robots.txt': ['robots.txt', 'text/plain; charset=utf-8', 'public, max-age=3600'],
  '/sitemap.xml': ['sitemap.xml', 'application/xml', 'public, max-age=3600'],
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
};

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
  res.end(JSON.stringify({ error: 'not found' }));
}

export function createAppServer() {
  return createServer(async (req, res) => {
    let path;
    try {
      path = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      return notFound(res);
    }

    if (path === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return res.end('ok');
    }

    // Redirect www to the bare domain so there is one canonical address.
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
    if (/^www\./i.test(host)) {
      res.writeHead(308, { Location: `https://${host.slice(4)}${req.url || '/'}` });
      return res.end();
    }

    const api = path.match(/^\/api\/([a-z]+(?:-[a-z]+)*)\/?$/);
    if (api) {
      const handler = Object.hasOwn(handlers, api[1]) ? handlers[api[1]] : null;
      if (typeof handler !== 'function') return notFound(res);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      try {
        await handler(req, res);
      } catch (e) {
        console.error(`[api/${api[1]}]`, String(e?.message || e).slice(0, 300));
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        if (!res.writableEnded) res.end(JSON.stringify({ error: 'internal error' }));
      }
      return;
    }

    const entry = STATIC[path];
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) return notFound(res);
    const [file, type, cache] = entry;
    let size;
    try {
      size = statSync(root + file).size;
    } catch {
      return notFound(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Cache-Control': cache, ...SECURITY_HEADERS });
    if (req.method === 'HEAD') return res.end();
    createReadStream(root + file).pipe(res);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 10000);
  const server = createAppServer();
  // A draw can take up to ~2 minutes (it waits for the seed block); keep connections open long enough.
  server.requestTimeout = 300_000;
  server.headersTimeout = 60_000;
  server.listen(port, '0.0.0.0', () => console.log(`claudemas-raffle listening on :${port}`));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
