import { DRAW_INTERVAL_MS } from '../lib/config.js';
import { loadConfig } from '../lib/config.js';
import { ensureSchema, num, q } from '../lib/db.js';
import { computePool } from '../lib/draw.js';
import { methodNotAllowed, send } from '../lib/http.js';

const CACHE = 'public, max-age=0, s-maxage=10';
let poolCache = { at: 0, key: '', value: null };

async function cachedPool(cfg) {
  const key = `${cfg.rpcUrl}|${cfg.prizeWallet}|${cfg.schema}`;
  if (poolCache.key === key && Date.now() - poolCache.at < 15_000) return poolCache.value;
  const value = Number(await computePool(cfg));
  poolCache = { at: Date.now(), key, value };
  return value;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
  const now = Date.now();
  let cfg;
  try {
    cfg = loadConfig();
  } catch {
    return send(res, 200, { configured: false, serverTime: now }, CACHE);
  }
  const base = {
    configured: false,
    network: cfg.network,
    mint: cfg.mint,
    minTokens: Number(cfg.minTokens),
    prizeWallet: cfg.prizeWallet,
    poolLamports: null,
    reserveLamports: Number(cfg.reserveLamports),
    nextDrawAt: Math.floor(now / DRAW_INTERVAL_MS) * DRAW_INTERVAL_MS + DRAW_INTERVAL_MS,
    lastDraw: null,
    totals: { draws: 0, paidLamports: 0, owedLamports: 0, prizesPaid: 0 },
    payoutsEnabled: cfg.payoutsEnabled,
    tierShares: { ...cfg.shares },
    serverTime: now,
  };
  if (!cfg.mint) return send(res, 200, base, CACHE);
  try {
    await ensureSchema(cfg);
    const [last, totals, paid] = await Promise.all([
      q(
        `SELECT d.draw_id, d.ticket_count, w.winner, w.prize_lamports, p.status, p.signature
           FROM $S.draws d
           LEFT JOIN $S.winners w ON w.draw_id = d.draw_id AND w.tier = 'tenMinute'
           LEFT JOIN $S.payouts p ON p.draw_id = d.draw_id AND p.tier = 'tenMinute'
          WHERE d.status = 'done' ORDER BY d.draw_id DESC LIMIT 1`,
        [],
        cfg,
      ),
      q(`SELECT count(*)::int AS n FROM $S.draws WHERE status = 'done'`, [], cfg),
      q(
        `SELECT COALESCE(SUM(lamports) FILTER (WHERE status = 'paid'), 0)::text AS paid,
                COALESCE(SUM(lamports) FILTER (WHERE status IN ('owed','sending','failed')), 0)::text AS owed,
                count(*) FILTER (WHERE status = 'paid')::int AS prizes_paid
           FROM $S.payouts`,
        [],
        cfg,
      ),
    ]);
    base.configured = true;
    const l = last[0];
    base.lastDraw = l
      ? {
          drawId: num(l.draw_id),
          winner: l.winner ?? null,
          prizeLamports: num(l.prize_lamports),
          status: l.status ?? null,
          signature: l.signature ?? null,
          ticketCount: num(l.ticket_count),
        }
      : null;
    base.totals = {
      draws: totals[0].n,
      paidLamports: Number(paid[0].paid),
      owedLamports: Number(paid[0].owed),
      prizesPaid: paid[0].prizes_paid,
    };
  } catch (e) {
    console.error('[state] db error:', String(e?.message || e).slice(0, 200));
    return send(res, 200, base, CACHE); // configured:false -> frontend falls back to demo
  }
  try {
    base.poolLamports = await cachedPool(cfg);
  } catch (e) {
    console.error('[state] rpc error:', String(e?.message || e).slice(0, 200));
  }
  return send(res, 200, base, CACHE);
}
