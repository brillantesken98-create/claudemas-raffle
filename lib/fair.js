// Pure, dependency-light functions for the provably fair draw. Anyone can re-run these.
import { createHash } from 'node:crypto';
import { DRAW_INTERVAL_MS } from './config.js';

export const METHOD =
  'sha256(`${blockhash}:${snapshotHash}:${drawId}:${tier}`) mod ticketCount over tickets sorted ascending; ' +
  'blockhash is from seedSlot, the first finalized block after commitSlot + 2, where commitSlot is the chain tip recorded after the snapshot was saved';

export function sha256Hex(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Cutoff (draw id) for a moment in time: floor(now / 10 min) * 10 min. */
export function cutoffFor(nowMs) {
  return Math.floor(nowMs / DRAW_INTERVAL_MS) * DRAW_INTERVAL_MS;
}

/**
 * Tiers drawn at a cutoff. Manila is UTC+8 with whole-hour offset, so hourly = UTC minute 0;
 * daily = 00:00 Manila = 16:00 UTC; christmas = Dec 25 00:00 Manila = Dec 24 16:00 UTC.
 */
export function tiersFor(drawId) {
  const d = new Date(Number(drawId));
  const tiers = ['tenMinute'];
  if (d.getUTCMinutes() === 0) {
    tiers.push('hourly');
    if (d.getUTCHours() === 16) {
      tiers.push('daily');
      if (d.getUTCMonth() === 11 && d.getUTCDate() === 24) tiers.push('christmas');
    }
  }
  return tiers;
}

/** Decimal UI amount string -> raw BigInt at `decimals`. Truncates extra precision. */
export function uiToRaw(ui, decimals) {
  const s = String(ui).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('invalid token amount');
  const [whole, frac = ''] = s.split('.');
  const scale = 10n ** BigInt(decimals);
  const fracPadded = (frac + '0'.repeat(decimals)).slice(0, decimals);
  return BigInt(whole) * scale + (decimals > 0 ? BigInt(fracPadded || '0') : 0n);
}

/** Raw BigInt -> UI number (for display only). */
export function rawToUi(raw, decimals) {
  const scale = 10n ** BigInt(decimals);
  const whole = raw / scale;
  const frac = raw % scale;
  return Number(whole) + (decimals ? Number(frac) / Number(scale) : 0);
}

/**
 * Groups token accounts by owner wallet and applies the eligibility rules.
 * @param {Array<{owner:string, amount:string|bigint, decimals:number}>} accounts
 * @param {{minTokens:string, excluded:Set<string>, prizeWallet:string|null, isOnCurve:(owner:string)=>boolean}} rules
 * @returns {{tickets:string[], balances:Map<string,bigint>, decimals:number|null, rejected:Array<{owner:string, reason:string}>}}
 */
export function buildTickets(accounts, rules) {
  const balances = new Map();
  let decimals = null;
  for (const a of accounts) {
    if (decimals === null) decimals = a.decimals;
    balances.set(a.owner, (balances.get(a.owner) ?? 0n) + BigInt(a.amount));
  }
  const minRaw = uiToRaw(rules.minTokens, decimals ?? 0);
  const tickets = [];
  const rejected = [];
  for (const [owner, bal] of balances) {
    let reason = null;
    if (bal < minRaw || bal === 0n) reason = 'below_min';
    else if (rules.excluded.has(owner)) reason = 'excluded';
    else if (rules.prizeWallet && owner === rules.prizeWallet) reason = 'prize_wallet';
    else if (!rules.isOnCurve(owner)) reason = 'off_curve';
    if (reason) rejected.push({ owner, reason });
    else tickets.push(owner);
  }
  tickets.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)); // plain code-unit order, locale independent
  return { tickets, balances, decimals, rejected };
}

export function snapshotHash(tickets) {
  return sha256Hex(tickets.join('\n'));
}

export function pickIndex(blockhash, snapHash, drawId, tier, ticketCount) {
  if (!Number.isInteger(ticketCount) || ticketCount <= 0) throw new Error('no tickets');
  const h = sha256Hex(`${blockhash}:${snapHash}:${drawId}:${tier}`);
  return Number(BigInt('0x' + h) % BigInt(ticketCount));
}

/**
 * Prize per tier from the pool (BigInt lamports). tenMinute = floor(20%).
 * Tier shares are percent of the pool left after the 10-minute award, applied christmas -> daily -> hourly,
 * each on what remains after the previous tier. Unset share -> null (prize to confirm).
 */
export function computePrizes(pool, tiers, shares) {
  const out = {};
  const ten = (pool * 20n) / 100n;
  out.tenMinute = ten;
  let remaining = pool - ten;
  for (const t of ['christmas', 'daily', 'hourly']) {
    if (!tiers.includes(t)) continue;
    const pct = shares[t];
    if (pct === null || pct === undefined) {
      out[t] = null;
      continue;
    }
    // percent with up to 4 decimals, integer math
    const bp = BigInt(Math.round(pct * 10_000));
    const prize = (remaining * bp) / 1_000_000n;
    out[t] = prize;
    remaining -= prize;
  }
  return out;
}
