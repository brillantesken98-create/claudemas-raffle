// Scheduler entry for Santa Claude on X. Same trigger auth as /api/draw (QStash signature or Bearer DRAW_SECRET).
// With X_ENABLED !== 'true' it only reports "disabled". Missing keys never throw: the tick reports "not configured".
import { loadConfig } from '../lib/config.js';
import { isAuthorizedTrigger, methodNotAllowed, readRawBody, send } from '../lib/http.js';
import { runTick, xbotSettings } from '../lib/xbot.js';
import { createWriter } from '../lib/xbot-writer.js';
import { createXClient } from '../lib/xbot-x.js';

export const config = { maxDuration: 120 };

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
  const settings = xbotSettings();
  if (!settings.enabled) return send(res, 200, { ok: true, status: 'disabled' });
  if (!cfg.databaseUrl) return send(res, 503, { ok: false, error: 'not configured', missing: ['DATABASE_URL'] });
  try {
    const out = await runTick({ cfg, writer: createWriter(), xClient: createXClient() });
    return send(res, 200, { ...out, ...(settings.missing.length ? { notConfigured: settings.missing } : {}) });
  } catch (e) {
    console.error('[x-tick] failed:', String(e?.message || e).slice(0, 300));
    return send(res, 500, { ok: false, error: 'tick failed' });
  }
}
