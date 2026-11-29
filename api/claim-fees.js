// Scheduler entry for the hourly pump.fun creator-fee claim. Same trigger auth as /api/draw
// (QStash signature or Bearer DRAW_SECRET). See lib/fees.js for what it does and what it cannot do.
import { loadConfig } from '../lib/config.js';
import { claimFees } from '../lib/fees.js';
import { isAuthorizedTrigger, methodNotAllowed, readRawBody, send } from '../lib/http.js';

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
  try {
    const out = await claimFees(cfg, { log: (m) => console.log(`[claim-fees] ${m}`) });
    console.log(`[claim-fees] ${out.claimed ? 'claimed' : 'skipped: ' + out.reason} waiting=${out.waitingLamports ?? '-'}`);
    return send(res, 200, { ok: true, ...out });
  } catch (e) {
    console.error('[claim-fees] failed:', String(e?.message || e).slice(0, 300));
    return send(res, 500, { ok: false, error: 'claim failed' });
  }
}
