// Tiny local stand-in for Vercel: serves index.html statically and routes /api/<name> to api/<name>.js.
//   node --env-file=.env.local test/http-harness.mjs   (PORT defaults to 3999)
import { createReadStream, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const STATIC_TYPES = { svg: 'image/svg+xml', png: 'image/png', txt: 'text/plain; charset=utf-8', xml: 'application/xml' };
const ROUTES = ['draw', 'state', 'winners', 'verify', 'wallet', 'x-tick', 'x-admin'];
const root = fileURLToPath(new URL('..', import.meta.url));
const handlers = Object.fromEntries(
  await Promise.all(ROUTES.map(async (r) => [r, (await import(`../api/${r}.js`)).default])),
);

export function createHarness() {
  return createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const m = path.match(/^\/api\/([a-z]+(?:-[a-z]+)*)\/?$/);
    if (m && handlers[m[1]]) {
      try {
        await handlers[m[1]](req, res);
      } catch (e) {
        console.error(e);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
      }
      return;
    }
    if (path === '/' || path === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      createReadStream(`${root}index.html`).pipe(res);
      return;
    }
    // Top-level static assets (favicons, og image, robots, sitemap) as Vercel would serve them.
    const asset = path.match(/^\/([a-z0-9-]+\.(svg|png|txt|xml))$/i);
    if (asset && existsSync(`${root}${asset[1]}`)) {
      res.writeHead(200, { 'content-type': STATIC_TYPES[asset[2].toLowerCase()] });
      createReadStream(`${root}${asset[1]}`).pipe(res);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3999);
  createHarness().listen(port, '127.0.0.1', () => console.log(`harness on http://127.0.0.1:${port}`));
}
