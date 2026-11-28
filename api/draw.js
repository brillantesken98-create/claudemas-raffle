import { loadConfig } from '../lib/config.js';
import { runDraw } from '../lib/draw.js';
import { isAuthorizedTrigger, methodNotAllowed, readRawBody, send } from '../lib/http.js';

export const config = { maxDuration: 300 };

function isLocalTestEnv(cfg) {
  if (process.env.ALLOW_TEST_DRAW_ID !== 'true' || cfg.network !== 'localnet') return false;
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(cfg.rpcUrl).hostname);
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
  let cfg;
  try {
    cfg = loadConfig();
  } catch {
    return send(res, 500, { error: 'server misconfigured' });
  }
  let raw;
  try {
    raw = await readRawBody(req);
  } catch (e) {
    return send(res, e?.status === 413 ? 413 : 400, { error: 'invalid body' });
  }
  if (!(await isAuthorizedTrigger(req, cfg, raw))) return send(res, 401, { error: 'unauthorized' });
  if (!cfg.mint) return send(res, 503, { error: 'not configured' });
  // TEST-ONLY: an authorised trigger may pick an explicit cutoff with the `X-Test-Draw-Id` header,
  // honoured only when ALLOW_TEST_DRAW_ID=true AND SOLANA_NETWORK=localnet AND the RPC is loopback.
  // Ignored everywhere else (production never sets these), so the cutoff stays floor(now / 10 min).
  let drawId;
  const testId = req.headers['x-test-draw-id'];
  if (typeof testId === 'string' && isLocalTestEnv(cfg)) {
    if (!/^\d{13}$/.test(testId) || Number(testId) % 600000 !== 0) return send(res, 400, { error: 'invalid test draw id' });
    drawId = Number(testId);
  }
  try {
    const r = await runDraw(cfg, { drawId, log: (m) => console.log(`[draw] ${m}`) });
    return send(res, 200, {
      ok: true,
      drawId: r.drawId,
      ...(r.skipped ? { skipped: true, reason: r.reason } : {}),
      tickets: r.tickets,
      winners: r.winners,
    });
  } catch (e) {
    console.error('[draw] failed:', String(e?.message || e).slice(0, 300));
    return send(res, 500, { ok: false, error: 'draw failed' });
  }
}
