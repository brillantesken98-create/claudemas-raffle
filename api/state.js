import { DRAW_INTERVAL_MS } from '../lib/config.js';
import { loadConfig } from '../lib/config.js';
import { ensureSchema, num, q } from '../lib/db.js';
import { poolAndFund } from '../lib/draw.js';
import { christmasAt, nextDailyAt } from '../lib/fair.js';
import { methodNotAllowed, send } from '../lib/http.js';
import { assetFromDraw, getPrizeAsset, minPayoutFor, prizeErrorText, rawStr, reserveFor, SOL_ASSET } from '../lib/prize.js';
import { getSolBalance } from '../lib/solana.js';

const CACHE = 'public, max-age=0, s-maxage=10';
let poolCache = { at: 0, key: '', value: null };

/** Pool and Christmas fund (base units of the prize asset) and, in token mode, the prize wallet's SOL for fees. */
async function cachedPool(cfg, asset) {
  const key = `${cfg.rpcUrl}|${cfg.prizeWallet}|${cfg.schema}|${asset.mint ?? 'SOL'}`;
  if (poolCache.key === key && Date.now() - poolCache.at < 15_000) return poolCache.value;
  const [{ pool, fund }, sol] = await Promise.all([
    poolAndFund(cfg, { asset }),
    asset.kind === 'token' && cfg.prizeWallet ? getSolBalance(cfg, cfg.prizeWallet) : null,
  ]);
  const value = { pool, fund, sol }; // BigInt base units
  poolCache = { at: Date.now(), key, value };
  return value;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
  const now = Date.now();
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    const out = { configured: false, serverTime: now };
    // a bad prize setting stops everything (fail closed); say which setting, never its value
    // (a bad prize percentage is reported the same way)
    if (e?.code === 'prize_config') out.prizeError = prizeErrorText(e);
    return send(res, 200, out, CACHE);
  }
  const base = {
    configured: false,
    network: cfg.network,
    mint: cfg.mint,
    minTokens: Number(cfg.minTokens),
    prizeWallet: cfg.prizeWallet,
    prize: cfg.prize.tokenMint
      ? { symbol: cfg.prize.symbol, mint: cfg.prize.tokenMint, decimals: null, program: null }
      : { symbol: SOL_ASSET.symbol, mint: null, decimals: SOL_ASSET.decimals, program: null },
    // Amounts are base units of prize.symbol. *Lamports are numbers (may round above 2^53 for a token);
    // the *Raw twins are the same amounts as exact decimal strings.
    poolLamports: null,
    poolRaw: null,
    reserveLamports: cfg.prize.tokenMint ? null : Number(cfg.reserveLamports),
    reserveRaw: cfg.prize.tokenMint ? null : rawStr(cfg.reserveLamports),
    minPayoutRaw: null, // awards below this are not sent (status 'none') and stay in the pool
    prizeError: null, // set when the prize token cannot be used: no pool figure, no draws, no payouts
    nextDrawAt: Math.floor(now / DRAW_INTERVAL_MS) * DRAW_INTERVAL_MS + DRAW_INTERVAL_MS,
    lastDraw: null,
    totals: { draws: 0, paidLamports: 0, paidRaw: '0', owedLamports: 0, owedRaw: '0', prizesPaid: 0 },
    payoutsEnabled: cfg.payoutsEnabled,
    // Rules: each 10-minute winner gets tenMinutePct of the pool, christmasFundPct of the pool goes into the
    // Christmas fund at every draw, the daily winner gets dailyPct of what is left after those two, and the
    // Christmas winner gets the whole fund. The pool figures above never include the fund.
    rules: { ...cfg.rules },
    christmasFundLamports: null,
    christmasFundRaw: null,
    nextDailyAt: nextDailyAt(now),
    christmasAt: christmasAt(now),
    // Kept for older pages: the old per-tier shares. Only the daily share still exists.
    tierShares: { hourly: null, daily: cfg.rules.dailyPct, christmas: null },
    serverTime: now,
  };
  if (cfg.prize.tokenMint) {
    base.solFeeBalanceLamports = null;
    base.lowSol = null;
    base.solFeeReserveLamports = Number(cfg.prize.solFeeReserveLamports);
  }
  if (!cfg.mint) return send(res, 200, base, CACHE);
  let asset = SOL_ASSET;
  try {
    asset = await getPrizeAsset(cfg);
    base.prize = { symbol: asset.symbol, mint: asset.mint, decimals: asset.decimals, program: asset.program };
    const reserve = reserveFor(asset, cfg);
    base.reserveLamports = Number(reserve);
    base.reserveRaw = rawStr(reserve);
    base.minPayoutRaw = rawStr(minPayoutFor(asset, cfg));
  } catch (e) {
    asset = null; // mint unreadable or unsupported: no pool figure rather than a SOL figure under a token label
    base.prizeError = prizeErrorText(e);
    console.error('[state] prize mint error:', String(e?.message || e).slice(0, 200));
  }
  const assetMint = cfg.prize.tokenMint ?? null;
  try {
    await ensureSchema(cfg);
    const [last, totals, paid] = await Promise.all([
      q(
        `SELECT d.draw_id, d.ticket_count, d.prize_mint, d.prize_symbol, d.prize_decimals,
                w.winner, w.prize_lamports, p.status, p.signature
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
           FROM $S.payouts WHERE mint IS NOT DISTINCT FROM $1`,
        [assetMint],
        cfg,
      ),
    ]);
    base.configured = true;
    const l = last[0];
    const la = l ? assetFromDraw(l) : null;
    base.lastDraw = l
      ? {
          drawId: num(l.draw_id),
          winner: l.winner ?? null,
          prizeLamports: num(l.prize_lamports),
          prizeRaw: rawStr(l.prize_lamports),
          prizeSymbol: la.symbol,
          prizeDecimals: la.decimals,
          status: l.status ?? null,
          signature: l.signature ?? null,
          ticketCount: num(l.ticket_count),
        }
      : null;
    base.totals = {
      draws: totals[0].n,
      paidLamports: Number(paid[0].paid),
      paidRaw: rawStr(paid[0].paid),
      owedLamports: Number(paid[0].owed),
      owedRaw: rawStr(paid[0].owed),
      prizesPaid: paid[0].prizes_paid,
    };
  } catch (e) {
    console.error('[state] db error:', String(e?.message || e).slice(0, 200));
    return send(res, 200, base, CACHE); // configured:false -> frontend falls back to demo
  }
  try {
    if (asset) {
      const { pool, fund, sol } = await cachedPool(cfg, asset);
      base.poolLamports = Number(pool);
      base.poolRaw = rawStr(pool);
      base.christmasFundLamports = Number(fund);
      base.christmasFundRaw = rawStr(fund);
      if (asset.kind === 'token' && sol !== null) {
        base.solFeeBalanceLamports = Number(sol);
        base.lowSol = sol < cfg.prize.solFeeReserveLamports;
      }
    }
  } catch (e) {
    console.error('[state] rpc error:', String(e?.message || e).slice(0, 200));
  }
  return send(res, 200, base, CACHE);
}
