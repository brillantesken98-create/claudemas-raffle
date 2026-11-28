import { DRAW_INTERVAL_MS } from './config.js';
import { ensureSchema, num, q } from './db.js';
import { buildTickets, computePrizes, computeSplit, cutoffFor, pickIndex, snapshotHash, tiersFor } from './fair.js';
import { processPayout, retryPendingPayouts } from './payouts.js';
import {
  assetFromDraw, christmasAwardFor, fundFromLedger, getPrizeAsset, minPayoutFor, payoutStatusFor, poolAfterDeductions, rawStr, reserveFor,
  rulesFromDraw,
} from './prize.js';
import { fetchHolderAccounts, getPoolBalance, getTipSlot, getTokenPoolBalance, isOnCurve, waitForSeedBlock } from './solana.js';

/** Slots between the tip recorded after the snapshot and the earliest allowed seed block. */
export const SEED_MARGIN_SLOTS = 2;

const RETAIN_TICKETS_MS = 30 * 24 * 3600 * 1000;
const TIER_ORDER = { christmas: 0, daily: 1, hourly: 2, tenMinute: 3 };

/**
 * Sum of the awards a set of in-flight draws will pay (pure; exported for tests): the 10-minute and daily
 * prizes by each draw's own stored rules, plus a Christmas award already taken out of the fund.
 * A draw's Christmas contribution is not here: it is in the fund from the moment it is saved.
 */
export function committedAwards(inflight) {
  let committed = 0n;
  for (const d of inflight) {
    const prizes = computePrizes(BigInt(d.pool), d.tiers ?? tiersFor(num(d.draw_id)), rulesFromDraw(d));
    for (const v of Object.values(prizes)) if (v !== null) committed += v;
    if (d.christmas_award !== null && d.christmas_award !== undefined) committed += BigInt(d.christmas_award);
  }
  return committed;
}

/**
 * Christmas fund in base units of `asset`: contributions saved by draws (running or done, never void) minus
 * Christmas awards taken out, same asset. The funds stay in the prize wallet; this is the ledger total.
 */
export async function christmasFund(cfg, asset) {
  const rows = await q(
    `SELECT COALESCE(SUM(christmas_contrib), 0)::text AS c, COALESCE(SUM(christmas_award), 0)::text AS a FROM $S.draws
      WHERE status IN ('running', 'done') AND prize_mint IS NOT DISTINCT FROM $1`,
    [asset.kind === 'sol' ? null : asset.mint],
    cfg,
  );
  return fundFromLedger(rows[0].c, rows[0].a);
}

/**
 * Pool, in base units of `asset` (default: the configured prize asset) =
 * prize wallet balance of that asset - reserve - unpaid recorded awards in that asset - awards already
 * committed by draws (in that asset) that saved their pool but have not written payout rows yet
 * (so two draws never spend the same funds) - the Christmas fund in that asset. Never negative.
 * SOL: wallet SOL, reserve POOL_RESERVE_SOL. Token: the wallet's associated token account for the mint
 * (the account payouts spend from; other token accounts are ignored, a missing or frozen one is 0),
 * reserve PRIZE_TOKEN_RESERVE. Both use min(finalized, confirmed).
 */
export async function poolAndFund(cfg, { excludeDrawId = null, asset = null } = {}) {
  if (!cfg.prizeWallet) return { pool: 0n, fund: 0n };
  const a = asset ?? (await getPrizeAsset(cfg));
  const mint = a.kind === 'sol' ? null : a.mint;
  const [balance, rows, inflight, fund] = await Promise.all([
    a.kind === 'sol' ? getPoolBalance(cfg, cfg.prizeWallet) : getTokenPoolBalance(cfg, cfg.prizeWallet, a.mint),
    q(
      `SELECT COALESCE(SUM(lamports), 0)::text AS s FROM $S.payouts
        WHERE status IN ('owed', 'sending', 'failed') AND mint IS NOT DISTINCT FROM $1`,
      [mint],
      cfg,
    ),
    q(
      `SELECT d.draw_id, d.pool_lamports::text AS pool, d.tiers, d.ten_minute_pct, d.christmas_fund_pct, d.daily_pct,
              d.christmas_award::text AS christmas_award
         FROM $S.draws d
        WHERE d.status = 'running' AND d.snapshot_hash IS NOT NULL AND d.pool_lamports IS NOT NULL
          AND d.draw_id IS DISTINCT FROM $1 AND d.prize_mint IS NOT DISTINCT FROM $2
          AND NOT EXISTS (SELECT 1 FROM $S.payouts p WHERE p.draw_id = d.draw_id)`,
      [excludeDrawId, mint],
      cfg,
    ),
    christmasFund(cfg, a),
  ]);
  const pool = poolAfterDeductions({
    balance,
    reserve: reserveFor(a, cfg),
    unpaid: BigInt(rows[0].s),
    committed: committedAwards(inflight),
    christmasFund: fund,
  });
  return { pool, fund };
}

export async function computePool(cfg, opts = {}) {
  return (await poolAndFund(cfg, opts)).pool;
}

async function acquire(cfg, drawId) {
  const inserted = await q(
    `INSERT INTO $S.draws (draw_id, status, lease_until, network, mint)
     VALUES ($1, 'running', now() + interval '5 minutes', $2, $3)
     ON CONFLICT (draw_id) DO NOTHING RETURNING *`,
    [drawId, cfg.network, cfg.mint],
    cfg,
  );
  if (inserted.length) return { row: inserted[0] };
  const existing = (await q(`SELECT status FROM $S.draws WHERE draw_id = $1`, [drawId], cfg))[0];
  if (!existing) return { skipped: 'missing' };
  if (existing.status !== 'running') return { skipped: existing.status };
  const taken = await q(
    `UPDATE $S.draws SET lease_until = now() + interval '5 minutes'
      WHERE draw_id = $1 AND status = 'running' AND lease_until < now() RETURNING *`,
    [drawId],
    cfg,
  );
  if (taken.length) return { row: taken[0], resumed: true };
  return { skipped: 'in_progress' };
}

/** Runs the remaining steps of a leased draw; every step reuses saved state. */
async function execute(cfg, row, hooks, log) {
  const drawId = num(row.draw_id);

  // 1. Snapshot (+ pool and tiers, saved in the same statement) - never re-taken once saved.
  if (!row.snapshot_hash) {
    const { slot, accounts } = await fetchHolderAccounts(cfg);
    const { tickets } = buildTickets(accounts, {
      minTokens: cfg.minTokens,
      excluded: cfg.excluded,
      prizeWallet: cfg.prizeWallet,
      isOnCurve,
    });
    // The prize asset is fixed here, with the pool, so a config change mid-flight can't mix assets.
    const asset = await getPrizeAsset(cfg);
    const { pool, fund } = await poolAndFund(cfg, { excludeDrawId: drawId, asset });
    const hash = snapshotHash(tickets);
    // The rules, the Christmas contribution and (on the Christmas draw) the award taken out of the fund are fixed
    // here from the same pool figure and saved in the same statement, so a resume never recomputes them.
    // A draw without tickets has no winner: nothing is awarded and nothing moves into the fund.
    const tiers = tiersFor(drawId, cfg.rules);
    const rules = cfg.rules;
    const contrib = tickets.length > 0 ? computeSplit(pool, tiers, rules).christmasContrib : 0n;
    const award =
      tiers.includes('christmas') && tickets.length > 0 && cfg.prizeWallet
        ? christmasAwardFor(fund, contrib, minPayoutFor(asset, cfg))
        : null;
    const saved = await q(
      `UPDATE $S.draws SET snapshot_slot = $2, snapshot_hash = $3, ticket_count = $4, tickets = $5::jsonb,
              pool_lamports = $6, tiers = $7, network = $8, mint = $9,
              prize_mint = $10, prize_symbol = $11, prize_decimals = $12,
              christmas_contrib = $13, christmas_award = $14, ten_minute_pct = $15, christmas_fund_pct = $16, daily_pct = $17
        WHERE draw_id = $1 AND status = 'running' AND snapshot_hash IS NULL RETURNING *`,
      [
        drawId, slot, hash, tickets.length, JSON.stringify(tickets), pool.toString(), tiers, cfg.network, cfg.mint,
        asset.mint, asset.symbol, asset.decimals,
        contrib.toString(), award === null ? null : award.toString(), rules.tenMinutePct, rules.christmasFundPct, rules.dailyPct,
      ],
      cfg,
    );
    row = saved[0] ?? (await q(`SELECT * FROM $S.draws WHERE draw_id = $1`, [drawId], cfg))[0];
    log(
      `snapshot slot=${row.snapshot_slot} tickets=${row.ticket_count} pool=${row.pool_lamports} ${row.prize_symbol ?? 'SOL'} ` +
        `christmasContrib=${row.christmas_contrib ?? 0}${row.christmas_award !== null && row.christmas_award !== undefined ? ` christmasAward=${row.christmas_award}` : ''}`,
    );
  }

  const tickets = row.tickets ?? [];
  const ticketCount = num(row.ticket_count);

  if (ticketCount > 0) {
    // 2a. Commit point: the chain tip right after the snapshot is saved (stored once, reused on resume).
    if (row.commit_slot === null || row.commit_slot === undefined) {
      const tip = await getTipSlot(cfg);
      row = (
        await q(
          `UPDATE $S.draws SET commit_slot = GREATEST($2::bigint, snapshot_slot) WHERE draw_id = $1 AND commit_slot IS NULL RETURNING *`,
          [drawId, tip],
          cfg,
        )
      )[0] ?? (await q(`SELECT * FROM $S.draws WHERE draw_id = $1`, [drawId], cfg))[0];
      log(`commit slot=${row.commit_slot}`);
    }
    // 2b. Seed block: first finalized block after commit_slot + margin - it did not exist when the
    // tickets were fixed, so neither the operator nor a holder can know the winner in advance.
    if (!row.seed_blockhash) {
      const seed = await waitForSeedBlock(cfg, num(row.commit_slot) + SEED_MARGIN_SLOTS);
      row = (
        await q(
          `UPDATE $S.draws SET seed_slot = $2, seed_blockhash = $3
            WHERE draw_id = $1 AND seed_blockhash IS NULL RETURNING *`,
          [drawId, seed.slot, seed.blockhash],
          cfg,
        )
      )[0] ?? (await q(`SELECT * FROM $S.draws WHERE draw_id = $1`, [drawId], cfg))[0];
      log(`seed slot=${row.seed_slot} blockhash=${row.seed_blockhash}`);
    }

    // 3. Winners (idempotent insert), then payout rows.
    const tiers = row.tiers ?? tiersFor(drawId);
    const pool = cfg.prizeWallet ? BigInt(row.pool_lamports ?? 0) : 0n;
    const prizes = computePrizes(pool, tiers, rulesFromDraw(row));
    // The Christmas prize is the amount this draw took out of the fund (null on rows from the old rules).
    if (tiers.includes('christmas')) {
      prizes.christmas = row.christmas_award === null || row.christmas_award === undefined ? null : BigInt(row.christmas_award);
    }
    for (const tier of tiers) {
      const idx = pickIndex(row.seed_blockhash, row.snapshot_hash, drawId, tier, ticketCount);
      const prize = prizes[tier];
      await q(
        `INSERT INTO $S.winners (draw_id, tier, winner, ticket_index, prize_lamports)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (draw_id, tier) DO NOTHING`,
        [drawId, tier, tickets[idx], idx, prize === null ? null : prize.toString()],
        cfg,
      );
    }
    const winners = await q(`SELECT * FROM $S.winners WHERE draw_id = $1`, [drawId], cfg);
    const asset = assetFromDraw(row); // always the asset recorded on this draw
    for (const w of winners) {
      if (w.prize_lamports === null) continue;
      const amount = BigInt(w.prize_lamports);
      const status = payoutStatusFor(amount, asset, cfg);
      await q(
        `INSERT INTO $S.payouts (draw_id, tier, winner, lamports, status, mint)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (draw_id, tier) DO NOTHING`,
        [drawId, w.tier, w.winner, amount.toString(), status, asset.mint],
        cfg,
      );
    }

    // 4. Pay this draw's awards (we hold the lease, so no other runner touches them).
    if (cfg.payoutsEnabled) {
      const pending = await q(
        `SELECT * FROM $S.payouts WHERE draw_id = $1 AND (status = 'sending' OR (status = 'failed' AND attempts < 5))
          ORDER BY id`,
        [drawId],
        cfg,
      );
      for (const p of pending) {
        const r = await processPayout(cfg, p, hooks);
        log(`payout ${r.tier} ${r.status} ${r.signature ?? ''}`);
      }
    }
  }

  await q(
    `UPDATE $S.draws SET status = 'done', completed_at = now(), lease_until = NULL, error = NULL WHERE draw_id = $1`,
    [drawId],
    cfg,
  );
}

export async function drawSummary(cfg, drawId) {
  const d = (
    await q(`SELECT draw_id, status, ticket_count, prize_mint, prize_symbol, prize_decimals FROM $S.draws WHERE draw_id = $1`, [drawId], cfg)
  )[0];
  const asset = assetFromDraw(d);
  const ws = await q(
    `SELECT w.tier, w.winner, w.prize_lamports, p.status, p.signature
       FROM $S.winners w LEFT JOIN $S.payouts p ON p.draw_id = w.draw_id AND p.tier = w.tier
      WHERE w.draw_id = $1`,
    [drawId],
    cfg,
  );
  ws.sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier]);
  return {
    drawId: Number(drawId),
    status: d?.status ?? null,
    tickets: d ? num(d.ticket_count) : null,
    prize: { symbol: asset.symbol, mint: asset.mint, decimals: asset.decimals },
    winners: ws.map((w) => ({
      tier: w.tier,
      winner: w.winner,
      prizeLamports: num(w.prize_lamports),
      prizeRaw: rawStr(w.prize_lamports),
      prizeSymbol: asset.symbol,
      prizeDecimals: asset.decimals,
      status: w.status ?? null,
      signature: w.signature ?? null,
    })),
  };
}

async function runOne(cfg, drawId, hooks, log) {
  const lease = await acquire(cfg, drawId);
  if (!lease.row) return { skipped: true, reason: lease.skipped };
  try {
    await execute(cfg, lease.row, hooks, log);
    return { skipped: false, resumed: !!lease.resumed };
  } catch (e) {
    if (!e?.simulatedCrash) {
      await q(`UPDATE $S.draws SET error = $2 WHERE draw_id = $1`, [drawId, String(e?.message || e).slice(0, 500)], cfg).catch(() => {});
    }
    throw e;
  }
}

/**
 * Entry point used by /api/draw and scripts/run-draw.mjs.
 * opts.drawId overrides the cutoff (local testing only); hooks.afterSignatureStored simulates a crash.
 */
export async function runDraw(cfg, { now = Date.now(), drawId, hooks = {}, log = () => {} } = {}) {
  if (!cfg.mint) throw Object.assign(new Error('TOKEN_MINT is not configured'), { code: 'not_configured' });
  await ensureSchema(cfg);
  const id = drawId ?? cutoffFor(now);
  if (id % DRAW_INTERVAL_MS !== 0) throw new Error('drawId must be a 10-minute cutoff');

  // Housekeeping first (never fails the trigger): finish older draws whose lease expired after the
  // snapshot was saved, so their awards are recorded before this draw sizes its pool; void ones
  // that never got a snapshot. Each stale draw is isolated so one failure cannot block the rest.
  const housekeeping = { resumed: [], voided: 0, retried: 0, errors: 0 };
  let stale = [];
  try {
    stale = await q(
      `SELECT draw_id, snapshot_hash FROM $S.draws
        WHERE status = 'running' AND lease_until < now() AND draw_id < $1 ORDER BY draw_id LIMIT 3`,
      [id],
      cfg,
    );
  } catch (e) {
    housekeeping.errors++;
    log(`housekeeping error: ${String(e?.message || e).slice(0, 200)}`);
  }
  for (const s of stale) {
    try {
      if (s.snapshot_hash || tiersFor(num(s.draw_id), cfg.rules).includes('christmas')) {
        // A Christmas draw is never voided: it holds the whole fund, so it is re-run with a late snapshot.
        await runOne(cfg, num(s.draw_id), hooks, log);
        housekeeping.resumed.push(num(s.draw_id));
      } else {
        const v = await q(
          `UPDATE $S.draws SET status = 'void', lease_until = NULL, completed_at = now(),
                  error = COALESCE(error, 'no snapshot before lease expired')
            WHERE draw_id = $1 AND status = 'running' AND lease_until < now() AND snapshot_hash IS NULL RETURNING draw_id`,
          [num(s.draw_id)],
          cfg,
        );
        housekeeping.voided += v.length;
      }
    } catch (e) {
      if (e?.simulatedCrash) throw e;
      housekeeping.errors++;
      log(`housekeeping error (draw ${num(s.draw_id)}): ${String(e?.message || e).slice(0, 200)}`);
    }
  }

  // Christmas catch-up: if the Dec 25 00:00 Manila draw was missed (no trigger in that window) or voided,
  // run it now, for up to 7 days after, so the fund is never left unpaid for a year. Its tickets are the
  // holders at the time it actually runs; /api/verify shows the real snapshot slot.
  if (drawId === undefined) {
    try {
      const y = new Date(now).getUTCFullYear();
      const thisYear = Date.UTC(y, 11, 24, 16);
      const lastXmas = thisYear <= now ? thisYear : Date.UTC(y - 1, 11, 24, 16);
      if (lastXmas < id && now - lastXmas <= 7 * 86_400_000) {
        const row = (await q(`SELECT status FROM $S.draws WHERE draw_id = $1`, [lastXmas], cfg))[0];
        if (!row || row.status === 'void') {
          if (row) {
            await q(
              `UPDATE $S.draws SET status = 'running', lease_until = now() - interval '1 second', completed_at = NULL, error = NULL
                WHERE draw_id = $1 AND status = 'void'`,
              [lastXmas],
              cfg,
            );
          }
          log(`christmas catch-up: running missed draw ${lastXmas}`);
          await runOne(cfg, lastXmas, hooks, log);
          housekeeping.resumed.push(lastXmas);
        }
      }
    } catch (e) {
      if (e?.simulatedCrash) throw e;
      housekeeping.errors++;
      log(`christmas catch-up error: ${String(e?.message || e).slice(0, 200)}`);
    }
  }

  const r = await runOne(cfg, id, hooks, log);
  const summary = await drawSummary(cfg, id);

  try {
    housekeeping.retried = (await retryPendingPayouts(cfg, { hooks })).length;
  } catch (e) {
    if (e?.simulatedCrash) throw e;
    housekeeping.errors++;
    log(`payout retry error: ${String(e?.message || e).slice(0, 200)}`);
  }
  try {
    await q(`UPDATE $S.draws SET tickets = NULL WHERE draw_id < $1 AND tickets IS NOT NULL AND status <> 'running'`, [
      id - RETAIN_TICKETS_MS,
    ], cfg);
  } catch (e) {
    housekeeping.errors++;
    log(`prune error: ${String(e?.message || e).slice(0, 200)}`);
  }

  return { ok: true, ...summary, skipped: r.skipped || undefined, reason: r.reason, resumed: r.resumed || undefined, housekeeping };
}
