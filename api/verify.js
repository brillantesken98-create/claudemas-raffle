import { loadConfig } from '../lib/config.js';
import { ensureSchema, num, q } from '../lib/db.js';
import { METHOD } from '../lib/fair.js';
import { assetFromDraw, rawStr, rulesFromDraw } from '../lib/prize.js';
import { methodNotAllowed, query, send } from '../lib/http.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
  const raw = query(req).get('drawId');
  if (!raw || !/^\d{1,16}$/.test(raw) || Number(raw) % 600000 !== 0) return send(res, 400, { error: 'invalid drawId' });
  let cfg;
  try {
    cfg = loadConfig();
    await ensureSchema(cfg);
  } catch {
    return send(res, 503, { error: 'not configured' });
  }
  try {
    const d = (await q(`SELECT * FROM $S.draws WHERE draw_id = $1 AND status = 'done'`, [raw], cfg))[0];
    if (!d) return send(res, 404, { error: 'draw not found' });
    const ws = await q(
      `SELECT tier, ticket_index, winner, prize_lamports FROM $S.winners WHERE draw_id = $1
        ORDER BY CASE tier WHEN 'christmas' THEN 0 WHEN 'daily' THEN 1 WHEN 'hourly' THEN 2 ELSE 3 END`,
      [raw],
      cfg,
    );
    const asset = assetFromDraw(d);
    return send(res, 200, {
      drawId: num(d.draw_id),
      network: d.network,
      mint: d.mint,
      snapshotSlot: num(d.snapshot_slot),
      snapshotHash: d.snapshot_hash,
      ticketCount: num(d.ticket_count),
      tickets: d.tickets ?? null,
      commitSlot: num(d.commit_slot),
      seedSlot: num(d.seed_slot),
      seedBlockhash: d.seed_blockhash,
      poolLamports: num(d.pool_lamports),
      poolRaw: rawStr(d.pool_lamports),
      prize: { symbol: asset.symbol, mint: asset.mint, decimals: asset.decimals },
      // The percentages this draw was settled with (saved with its pool), what it moved into the Christmas
      // fund, and on a Christmas draw what it paid out of the fund (null on every other draw).
      rules: rulesFromDraw(d),
      christmasContribRaw: rawStr(d.christmas_contrib ?? 0),
      christmasAwardRaw: rawStr(d.christmas_award),
      winners: ws.map((w) => ({
        tier: w.tier,
        ticketIndex: num(w.ticket_index),
        winner: w.winner,
        prizeLamports: num(w.prize_lamports),
        prizeRaw: rawStr(w.prize_lamports),
        prizeSymbol: asset.symbol,
        prizeDecimals: asset.decimals,
      })),
      method: METHOD,
    });
  } catch (e) {
    console.error('[verify] error:', String(e?.message || e).slice(0, 200));
    return send(res, 500, { error: 'internal error' });
  }
}
