// Prize asset helpers: SOL (fallback) or an SPL token set by PRIZE_TOKEN_MINT.
// Amounts are BigInt base units of the asset (lamports for SOL).
import { LEGACY_RULES, MIN_PAYOUT_LAMPORTS } from './config.js';
import { uiToRaw } from './fair.js';
import { getMintInfo } from './solana.js';

export const SOL_ASSET = Object.freeze({ kind: 'sol', mint: null, symbol: 'SOL', decimals: 9, program: null });

/** The asset new draws pay in, from config (reads the mint once per process in token mode). */
export async function getPrizeAsset(cfg) {
  if (!cfg.prize?.tokenMint) return SOL_ASSET;
  const info = await getMintInfo(cfg, cfg.prize.tokenMint);
  return { kind: 'token', mint: info.mint, symbol: cfg.prize.symbol, decimals: info.decimals, program: info.program };
}

/** The asset recorded on a draw row. Draws saved before the prize columns existed paid SOL. */
export function assetFromDraw(row) {
  if (!row || !row.prize_mint) return SOL_ASSET;
  return {
    kind: 'token',
    mint: row.prize_mint,
    symbol: row.prize_symbol || 'TOKEN',
    decimals: row.prize_decimals === null || row.prize_decimals === undefined ? null : Number(row.prize_decimals),
    program: null,
  };
}

/** Amount kept back from the pool: POOL_RESERVE_SOL in SOL mode, PRIZE_TOKEN_RESERVE in token mode. */
export function reserveFor(asset, cfg) {
  if (asset.kind === 'sol') return cfg.reserveLamports;
  return uiToRaw(cfg.prize.tokenReserveUi ?? '0', asset.decimals);
}

/**
 * Smallest award that is paid. SOL: 0.001 SOL. Token: PRIZE_TOKEN_MIN (UI units, default 1 whole token)
 * when it refers to the configured mint, never below one base unit (so a UI value of 0 is never paid).
 * A smaller award gets status 'none': nothing is sent and the tokens stay in the pool (carry over).
 */
export function minPayoutFor(asset, cfg) {
  if (asset.kind === 'sol') return MIN_PAYOUT_LAMPORTS;
  let min = 1n;
  if (cfg.prize?.tokenMinUi && asset.mint === cfg.prize.tokenMint && asset.decimals !== null) {
    const m = uiToRaw(cfg.prize.tokenMinUi, asset.decimals);
    if (m > min) min = m;
  }
  return min;
}

/** Initial payout row status for an award. */
export function payoutStatusFor(amount, asset, cfg) {
  if (amount < minPayoutFor(asset, cfg)) return 'none';
  return cfg.payoutsEnabled ? 'sending' : 'owed';
}

/** Exact decimal string of a base-unit amount (BigInt, number or BIGINT text from Postgres); null stays null. */
export function rawStr(v) {
  if (v === null || v === undefined) return null;
  return typeof v === 'bigint' ? v.toString() : BigInt(v).toString();
}

/** Public, secret-free text for a prize configuration or prize mint problem (shown as prizeError). */
export function prizeErrorText(e) {
  if (e?.code === 'prize_config' || e?.code === 'prize_mint_unsupported') return String(e.message);
  const m = String(e?.message || '');
  if (/^prize token mint \S+ (not found|is not owned by a token program)$/.test(m)) return m;
  return 'prize token mint could not be read';
}

/** balance - reserve - unpaid - committed - christmasFund, never negative (all BigInt). */
export function poolAfterDeductions({ balance, reserve, unpaid, committed, christmasFund = 0n }) {
  const pool = balance - reserve - unpaid - committed - christmasFund;
  return pool > 0n ? pool : 0n;
}

/**
 * Christmas fund of one asset = every contribution saved on a draw minus every Christmas award taken out of it,
 * never negative. Contributions count from the moment a draw saves them (with its pool), awards likewise.
 */
export function fundFromLedger(contributed, awarded) {
  const fund = BigInt(contributed ?? 0) - BigInt(awarded ?? 0);
  return fund > 0n ? fund : 0n;
}

/**
 * Christmas award fixed on a Christmas draw: the fund before the draw plus the draw's own contribution.
 * Below the minimum payout nothing leaves the fund (0): it stays for the next Christmas draw.
 */
export function christmasAwardFor(fundBefore, contrib, minPayout) {
  const total = fundBefore + contrib;
  return total >= minPayout ? total : 0n;
}

/**
 * The percentages a draw was (or will be) settled with: the ones stored on its row with the pool.
 * Rows saved before those columns existed used the old rules (20%, no fund, no tier share).
 */
export function rulesFromDraw(row) {
  if (!row || row.ten_minute_pct === null || row.ten_minute_pct === undefined) {
    return { tenMinutePct: LEGACY_RULES.tenMinutePct, christmasFundPct: LEGACY_RULES.christmasFundPct, dailyPct: LEGACY_RULES.dailyPct };
  }
  return {
    tenMinutePct: Number(row.ten_minute_pct),
    christmasFundPct: Number(row.christmas_fund_pct ?? 0),
    dailyPct: row.daily_pct === null || row.daily_pct === undefined ? null : Number(row.daily_pct),
  };
}
