import { MAX_PAYOUT_ATTEMPTS } from './config.js';
import { q } from './db.js';
import { awaitTransfer, signTransfer } from './solana.js';

/** Thrown by test hooks to simulate the process dying; never caught/recorded. */
export class SimulatedCrash extends Error {
  constructor(msg = 'simulated crash') {
    super(msg);
    this.simulatedCrash = true;
  }
}

async function setStatus(cfg, id, status, error = null) {
  const rows = await q(
    `UPDATE $S.payouts SET status = $2, error = $3, updated_at = now() WHERE id = $1 RETURNING *`,
    [id, status, error],
    cfg,
  );
  return rows[0];
}

/**
 * Drives one payout row to 'paid' (or leaves it 'sending'/'failed' for a later retry).
 * Signature-first: the signed tx and its signature are stored BEFORE broadcasting, and a new
 * signature is only created once the previous one provably can no longer land.
 */
export async function processPayout(cfg, row, hooks = {}) {
  if (!cfg.payoutsEnabled) return row;
  let p = row;
  try {
    for (let guard = 0; guard < MAX_PAYOUT_ATTEMPTS + 2; guard++) {
      if (p.signature && p.raw_tx) {
        const r = await awaitTransfer(cfg, {
          signature: p.signature,
          rawTx: p.raw_tx,
          lastValidBlockHeight: p.last_valid_block_height,
        });
        if (r.outcome === 'landed') return await setStatus(cfg, p.id, 'paid');
        if (r.outcome === 'pending') {
          // still possibly landing: keep 'sending', a later run checks again
          return (await q(`UPDATE $S.payouts SET updated_at = now() WHERE id = $1 RETURNING *`, [p.id], cfg))[0];
        }
        // 'expired' (never landed) or 'failed_onchain' (no transfer happened): safe to re-sign
        if (r.outcome === 'failed_onchain') p = await setStatus(cfg, p.id, 'sending', `on-chain error: ${r.error}`.slice(0, 500));
      }
      if (p.attempts >= MAX_PAYOUT_ATTEMPTS) return await setStatus(cfg, p.id, 'failed', 'max attempts reached');

      const signed = await signTransfer(cfg, cfg.keypair, p.winner, p.lamports);
      const updated = await q(
        `UPDATE $S.payouts
           SET signature = $2, raw_tx = $3, blockhash = $4, last_valid_block_height = $5,
               attempts = attempts + 1, status = 'sending', updated_at = now()
         WHERE id = $1 AND signature IS NOT DISTINCT FROM $6
         RETURNING *`,
        [p.id, signed.signature, signed.rawTx, signed.blockhash, signed.lastValidBlockHeight, p.signature ?? null],
        cfg,
      );
      if (!updated.length) return p; // someone else re-signed concurrently; leave it to them
      p = updated[0];
      if (hooks.afterSignatureStored) await hooks.afterSignatureStored(p);
    }
    return await setStatus(cfg, p.id, 'failed', 'retry loop exhausted');
  } catch (e) {
    if (e?.simulatedCrash) throw e;
    const msg = String(e?.message || e).slice(0, 500);
    return await setStatus(cfg, p.id, 'failed', msg);
  }
}

/**
 * Retries stale 'sending' rows and 'failed' rows (attempts < max) from draws not currently leased.
 * Claiming bumps updated_at under a re-checked WHERE, so two concurrent runners never take one row.
 */
export async function retryPendingPayouts(cfg, { limit = 5, hooks } = {}) {
  if (!cfg.payoutsEnabled) return [];
  const claimed = await q(
    `UPDATE $S.payouts p SET updated_at = now()
      WHERE p.id IN (
        SELECT p2.id FROM $S.payouts p2 JOIN $S.draws d ON d.draw_id = p2.draw_id
         WHERE (p2.status = 'sending' OR (p2.status = 'failed' AND p2.attempts < $1))
           AND p2.updated_at < now() - interval '2 minutes'
           AND (d.status <> 'running' OR d.lease_until < now())
         ORDER BY p2.id LIMIT $2)
        AND p.updated_at < now() - interval '2 minutes'
        AND (p.status = 'sending' OR (p.status = 'failed' AND p.attempts < $1))
      RETURNING *`,
    [MAX_PAYOUT_ATTEMPTS, limit],
    cfg,
  );
  const out = [];
  for (const row of claimed) out.push(await processPayout(cfg, row, hooks));
  return out;
}
