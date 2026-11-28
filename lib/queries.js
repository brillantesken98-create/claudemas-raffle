import { num, q } from './db.js';
import { assetFromDraw, rawStr } from './prize.js';

export const TIER_SORT = `CASE w.tier WHEN 'christmas' THEN 0 WHEN 'daily' THEN 1 WHEN 'hourly' THEN 2 ELSE 3 END`;

export const WINNER_SELECT = `
  SELECT w.draw_id, w.tier, w.winner, w.ticket_index, w.prize_lamports, d.ticket_count,
         d.prize_mint, d.prize_symbol, d.prize_decimals,
         p.status AS payout_status, p.signature AS payout_signature
    FROM $S.winners w
    JOIN $S.draws d ON d.draw_id = w.draw_id
    LEFT JOIN $S.payouts p ON p.draw_id = w.draw_id AND p.tier = w.tier`;

export function winnerItem(r) {
  const asset = assetFromDraw(r);
  return {
    drawId: num(r.draw_id),
    at: num(r.draw_id),
    tier: r.tier,
    winner: r.winner,
    ticketIndex: num(r.ticket_index),
    ticketCount: num(r.ticket_count),
    prizeLamports: num(r.prize_lamports), // base units of the draw's prize asset (number: may round above 2^53)
    prizeRaw: rawStr(r.prize_lamports), // the same amount as an exact decimal string
    prizeSymbol: asset.symbol,
    prizeDecimals: asset.decimals,
    prizeMint: asset.mint,
    payout: r.payout_status ? { status: r.payout_status, signature: r.payout_signature ?? null } : null,
  };
}

export async function walletWins(cfg, address, limit = 100) {
  const rows = await q(
    `${WINNER_SELECT} WHERE w.winner = $1 ORDER BY w.draw_id DESC, ${TIER_SORT} LIMIT $2`,
    [address, limit],
    cfg,
  );
  return rows.map(winnerItem);
}
