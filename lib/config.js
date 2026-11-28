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

function parseShare(v) {
  const s = str(v);
  if (s === null) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return n;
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
    shares: {
      hourly: parseShare(env.HOURLY_SHARE_PCT),
      daily: parseShare(env.DAILY_SHARE_PCT),
      christmas: parseShare(env.CHRISTMAS_SHARE_PCT),
    },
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
