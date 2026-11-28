import { Keypair, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';

export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const DRAW_INTERVAL_MS = 600_000;
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const MIN_PAYOUT_LAMPORTS = 1_000_000n; // 0.001 SOL
export const MAX_PAYOUT_ATTEMPTS = 5;
export const TIERS = ['tenMinute', 'hourly', 'daily', 'christmas'];

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** SOL amount (decimal string) -> lamports BigInt, no float rounding. */
export function solToLamports(v) {
  const s = String(v).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('invalid SOL amount');
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * LAMPORTS_PER_SOL + BigInt((frac + '000000000').slice(0, 9));
}

export function parseSecretKey(secret) {
  const s = str(secret);
  if (!s) return null;
  let bytes;
  if (s.startsWith('[')) {
    const arr = JSON.parse(s);
    if (!Array.isArray(arr)) throw new Error('PRIZE_WALLET_SECRET is not a byte array');
    bytes = Uint8Array.from(arr);
  } else {
    bytes = bs58.decode(s);
  }
  return Keypair.fromSecretKey(bytes);
}

function validPubkey(s) {
  try {
    return new PublicKey(s).toBase58();
  } catch {
    return null;
  }
}

function uiAmount(v, fallback, name) {
  const s = str(v);
  if (s === null) return fallback;
  if (!/^\d+(\.\d+)?$/.test(s)) throw new PrizeConfigError(`${name} is invalid`);
  return s;
}

/** Error for a bad prize setting. Its message names the variable only (never a value) and is safe to show. */
export class PrizeConfigError extends Error {
  constructor(msg) {
    super(msg);
    this.code = 'prize_config';
  }
}

export const DEFAULT_PRIZE_TOKEN_MIN = '1'; // one whole token (UI units)
export const DEFAULT_SOL_FEE_RESERVE_SOL = '0.05';
const TOKEN_ONLY_VARS = ['PRIZE_TOKEN_RESERVE', 'PRIZE_TOKEN_MIN', 'SOL_FEE_RESERVE_SOL'];
let warnedTokenOnlyVars = false;

/**
 * Prize asset settings. PRIZE_TOKEN_MINT set -> winners are paid in that SPL token (SOL is the fallback
 * when it is unset). A set-but-invalid mint throws (fail closed: never silently pay SOL instead).
 * Token amounts stay UI strings here; they become base units once the mint's decimals are known.
 * PRIZE_TOKEN_RESERVE, PRIZE_TOKEN_MIN and SOL_FEE_RESERVE_SOL only exist in token mode: they are
 * validated when PRIZE_TOKEN_MINT is set and ignored (logged once, never validated) in SOL mode.
 * PRIZE_TOKEN_MIN defaults to 1 whole token; awards below it are recorded with status 'none'.
 */
export function parsePrizeConfig(env = process.env) {
  const rawMint = str(env.PRIZE_TOKEN_MINT);
  if (rawMint === null) {
    const ignored = TOKEN_ONLY_VARS.filter((k) => str(env[k]) !== null);
    if (ignored.length && !warnedTokenOnlyVars) {
      warnedTokenOnlyVars = true;
      console.warn(`[config] PRIZE_TOKEN_MINT is unset (prizes are SOL): ignoring ${ignored.join(', ')}`);
    }
    return {
      tokenMint: null,
      symbol: 'SOL',
      tokenReserveUi: '0',
      tokenMinUi: null,
      solFeeReserveLamports: solToLamports(DEFAULT_SOL_FEE_RESERVE_SOL),
      ignored,
    };
  }
  const tokenMint = validPubkey(rawMint);
  if (!tokenMint) throw new PrizeConfigError('PRIZE_TOKEN_MINT is invalid');
  const sym = str(env.PRIZE_TOKEN_SYMBOL);
  const symbol = sym && /^[A-Za-z0-9$]{1,12}$/.test(sym) ? sym.replace(/^\$/, '') || 'ANT' : 'ANT';
  let solFeeReserveLamports;
  try {
    solFeeReserveLamports = solToLamports(str(env.SOL_FEE_RESERVE_SOL) ?? DEFAULT_SOL_FEE_RESERVE_SOL);
  } catch {
    throw new PrizeConfigError('SOL_FEE_RESERVE_SOL is invalid');
  }
  return {
    tokenMint,
    symbol,
    tokenReserveUi: uiAmount(env.PRIZE_TOKEN_RESERVE, '0', 'PRIZE_TOKEN_RESERVE'),
    tokenMinUi: uiAmount(env.PRIZE_TOKEN_MIN, DEFAULT_PRIZE_TOKEN_MIN, 'PRIZE_TOKEN_MIN'),
    solFeeReserveLamports,
    ignored: [],
  };
}

export const DEFAULT_RULES = Object.freeze({ tenMinutePct: 15, christmasFundPct: 5, dailyPct: 10, hourlyEnabled: false });
/** Rules of draws saved before the percentages were stored on the draw row: a hard 20%, no fund, no tier share set. */
export const LEGACY_RULES = Object.freeze({ tenMinutePct: 20, christmasFundPct: 0, dailyPct: null, hourlyEnabled: true });
const OLD_SHARE_VARS = ['HOURLY_SHARE_PCT', 'CHRISTMAS_SHARE_PCT'];
let warnedOldShareVars = false;

function pctSetting(env, name, fallback) {
  const s = str(env[name]);
  if (s === null) return fallback;
  if (!/^\d+(\.\d{1,4})?$/.test(s) || Number(s) > 100) throw new PrizeConfigError(`${name} is invalid`);
  return Number(s);
}

/**
 * Prize rules. Every 10-minute draw: the winner gets TEN_MINUTE_SHARE_PCT of the pool and CHRISTMAS_FUND_PCT of
 * the pool moves into the Christmas fund. At 00:00 Manila the daily winner gets DAILY_SHARE_PCT of what is left
 * after those two. The Christmas winner (Dec 25, 00:00 Manila) gets the whole fund. Percentages are 0 to 100
 * with up to 4 decimals; a bad value throws (fail closed, the message names the variable only).
 * The hourly draw only exists while HOURLY_ENABLED is "true" (it has no prize share: its prize is "to confirm").
 * HOURLY_SHARE_PCT and CHRISTMAS_SHARE_PCT are from the old rules and are ignored (logged once).
 */
export function parseRules(env = process.env) {
  const old = OLD_SHARE_VARS.filter((k) => str(env[k]) !== null);
  if (old.length && !warnedOldShareVars) {
    warnedOldShareVars = true;
    console.warn(`[config] ignoring ${old.join(', ')}: replaced by TEN_MINUTE_SHARE_PCT, CHRISTMAS_FUND_PCT and DAILY_SHARE_PCT`);
  }
  const rules = {
    tenMinutePct: pctSetting(env, 'TEN_MINUTE_SHARE_PCT', DEFAULT_RULES.tenMinutePct),
    christmasFundPct: pctSetting(env, 'CHRISTMAS_FUND_PCT', DEFAULT_RULES.christmasFundPct),
    dailyPct: pctSetting(env, 'DAILY_SHARE_PCT', DEFAULT_RULES.dailyPct),
    hourlyEnabled: str(env.HOURLY_ENABLED) === 'true',
  };
  if (Math.round(rules.tenMinutePct * 10_000) + Math.round(rules.christmasFundPct * 10_000) > 1_000_000) {
    throw new PrizeConfigError('TEN_MINUTE_SHARE_PCT plus CHRISTMAS_FUND_PCT is above 100');
  }
  return rules;
}

/** Reads env into a normalised config object. Never exposes secrets beyond the keypair object. */
export function loadConfig(env = process.env) {
  const schema = str(env.DB_SCHEMA) || 'public';
  if (!SCHEMA_RE.test(schema)) throw new Error('DB_SCHEMA is invalid');

  const minTokensRaw = str(env.MIN_TOKENS);
  let minTokens = minTokensRaw === null ? '1' : minTokensRaw;
  if (!/^\d+(\.\d+)?$/.test(minTokens)) minTokens = '1';

  let keypair = null;
  try {
    keypair = parseSecretKey(env.PRIZE_WALLET_SECRET);
  } catch {
    keypair = null; // unparsable secret: treat as unset, never echo it
  }
  const prizeWallet = keypair ? keypair.publicKey.toBase58() : validPubkey(str(env.PRIZE_WALLET_ADDRESS) || '');

  let reserveLamports;
  try {
    reserveLamports = solToLamports(str(env.POOL_RESERVE_SOL) ?? '0.01');
  } catch {
    reserveLamports = solToLamports('0.01');
  }

  const mint = str(env.TOKEN_MINT) ? validPubkey(str(env.TOKEN_MINT)) : null;
  const prize = parsePrizeConfig(env);

  return {
    mint,
    rpcUrl: str(env.SOLANA_RPC_URL) || 'https://api.devnet.solana.com',
    network: str(env.SOLANA_NETWORK) || 'devnet',
    minTokens,
    excluded: new Set(
      (env.EXCLUDED_WALLETS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(validPubkey)
        .filter(Boolean),
    ),
    keypair,
    prizeWallet,
    payoutsEnabled: env.PAYOUTS_ENABLED === 'true' && !!keypair,
    payoutsFlag: env.PAYOUTS_ENABLED === 'true',
    reserveLamports,
    prize,
    rules: parseRules(env),
    drawSecret: str(env.DRAW_SECRET),
    schema,
    databaseUrl: str(env.DATABASE_URL),
    qstash: {
      currentSigningKey: str(env.QSTASH_CURRENT_SIGNING_KEY),
      nextSigningKey: str(env.QSTASH_NEXT_SIGNING_KEY),
    },
    siteUrl: (str(env.SITE_URL) || 'https://claudemasraffle.fun').replace(/\/+$/, ''),
  };
}
