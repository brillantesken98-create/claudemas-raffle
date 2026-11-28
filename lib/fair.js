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
 * Tiers drawn at a cutoff. Manila is UTC+8 with whole-hour offset, so daily = 00:00 Manila = 16:00 UTC and
 * christmas = Dec 25 00:00 Manila = Dec 24 16:00 UTC. The hourly tier (UTC minute 0) was removed from the rules:
 * it is only returned when hourlyEnabled is true.
 */
export function tiersFor(drawId, { hourlyEnabled = false } = {}) {
  const d = new Date(Number(drawId));
  const tiers = ['tenMinute'];
  if (d.getUTCMinutes() === 0) {
    if (hourlyEnabled) tiers.push('hourly');
    if (d.getUTCHours() === 16) {
      tiers.push('daily');
      if (d.getUTCMonth() === 11 && d.getUTCDate() === 24) tiers.push('christmas');
    }
  }
  return tiers;
}

const DAY_MS = 86_400_000;
const MANILA_MIDNIGHT_UTC_MS = 16 * 3_600_000;

/** The next daily draw: the first 00:00 Manila (16:00 UTC) strictly after `nowMs`. */
export function nextDailyAt(nowMs) {
  return Math.floor((nowMs - MANILA_MIDNIGHT_UTC_MS) / DAY_MS) * DAY_MS + DAY_MS + MANILA_MIDNIGHT_UTC_MS;
}

/** The next Christmas draw: the first Dec 25 00:00 Manila (Dec 24 16:00 UTC) strictly after `nowMs`. */
export function christmasAt(nowMs) {
  const y = new Date(nowMs).getUTCFullYear();
  const at = Date.UTC(y, 11, 24, 16);
  return at > nowMs ? at : Date.UTC(y + 1, 11, 24, 16);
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

/** floor(amount x pct%), pct with up to 4 decimals, integer math only. */
export function pctOf(amount, pct) {
  return (amount * BigInt(Math.round(Number(pct) * 10_000))) / 1_000_000n;
}

/**
 * Splits one draw's pool (BigInt base units). `rules` are the percentages stored on the draw.
 *   tenMinute       = floor(pool x tenMinutePct)
 *   christmasContrib = floor(pool x christmasFundPct), moved into the Christmas fund (a ledger)
 *   daily           = floor((pool - tenMinute - christmasContrib) x dailyPct), only when the daily tier is drawn
 *   hourly          = null (the tier has no share any more; only drawn when HOURLY_ENABLED or on old rows)
 * The christmas tier is not here: its prize is the whole Christmas fund, fixed on the draw row.
 * An unset share (old rows) gives null: prize to confirm.
 */
export function computeSplit(pool, tiers, rules) {
  const tenMinute = pctOf(pool, rules.tenMinutePct);
  const christmasContrib = pctOf(pool, rules.christmasFundPct ?? 0);
  const prizes = { tenMinute };
  if (tiers.includes('daily')) {
    const pct = rules.dailyPct;
    prizes.daily = pct === null || pct === undefined ? null : pctOf(pool - tenMinute - christmasContrib, pct);
  }
  if (tiers.includes('hourly')) prizes.hourly = null;
  return { prizes, christmasContrib };
}

/** Prizes per tier for a draw (see computeSplit). */
export function computePrizes(pool, tiers, rules) {
  return computeSplit(pool, tiers, rules).prizes;
}
