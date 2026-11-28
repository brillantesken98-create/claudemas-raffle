import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig, parsePrizeConfig, solToLamports } from '../lib/config.js';
import { committedAwards } from '../lib/draw.js';
import { computePrizes } from '../lib/fair.js';
import {
  assetFromDraw, minPayoutFor, payoutStatusFor, poolAfterDeductions, prizeErrorText, rawStr, reserveFor, SOL_ASSET,
} from '../lib/prize.js';
import { winnerItem } from '../lib/queries.js';
import { blockedMintExtensions, spendableTokenAmount, UnsupportedPrizeMintError } from '../lib/solana.js';
import { ExtensionType } from '@solana/spl-token';

const ANT = '7eZp7Q8hZLkihVuPYEQPGjKw6pQYNTWCoTkNCuMqfhyz';
const tokenAsset = { kind: 'token', mint: ANT, symbol: 'ANT', decimals: 9, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' };

test('config: SOL is the fallback when PRIZE_TOKEN_MINT is unset', () => {
  const p = parsePrizeConfig({});
  assert.equal(p.tokenMint, null);
  assert.equal(p.symbol, 'SOL');
  assert.equal(p.tokenReserveUi, '0');
  assert.equal(p.tokenMinUi, null);
  assert.equal(p.solFeeReserveLamports, 50_000_000n);
  assert.deepEqual(p.ignored, []);
  // symbol env ignored in SOL mode
  assert.equal(parsePrizeConfig({ PRIZE_TOKEN_SYMBOL: 'ANT' }).symbol, 'SOL');
});

test('config: token mode parsing, defaults and validation', () => {
  const p = parsePrizeConfig({ PRIZE_TOKEN_MINT: ` ${ANT} ` });
  assert.equal(p.tokenMint, ANT);
  assert.equal(p.symbol, 'ANT');
  const q = parsePrizeConfig({
    PRIZE_TOKEN_MINT: ANT, PRIZE_TOKEN_SYMBOL: '$ANT', PRIZE_TOKEN_RESERVE: '1000.5', PRIZE_TOKEN_MIN: '0.01', SOL_FEE_RESERVE_SOL: '0.2',
  });
  assert.equal(q.symbol, 'ANT', 'leading $ stripped');
  assert.equal(q.tokenReserveUi, '1000.5');
  assert.equal(q.tokenMinUi, '0.01');
  assert.equal(q.solFeeReserveLamports, solToLamports('0.2'));
  assert.equal(parsePrizeConfig({ PRIZE_TOKEN_MINT: ANT, PRIZE_TOKEN_SYMBOL: 'bad symbol!' }).symbol, 'ANT');
  assert.throws(() => parsePrizeConfig({ PRIZE_TOKEN_MINT: 'not-a-mint' }), /PRIZE_TOKEN_MINT is invalid/);
  assert.throws(() => parsePrizeConfig({ PRIZE_TOKEN_MINT: ANT, PRIZE_TOKEN_RESERVE: '-1' }), /PRIZE_TOKEN_RESERVE/);
  assert.throws(() => parsePrizeConfig({ PRIZE_TOKEN_MINT: ANT, PRIZE_TOKEN_MIN: '1e3' }), /PRIZE_TOKEN_MIN/);
  assert.throws(() => parsePrizeConfig({ PRIZE_TOKEN_MINT: ANT, SOL_FEE_RESERVE_SOL: 'abc' }), /SOL_FEE_RESERVE_SOL/);
  assert.equal(p.tokenMinUi, '1', 'PRIZE_TOKEN_MIN defaults to 1 whole token');
  assert.equal(p.tokenReserveUi, '0');
  assert.equal(p.solFeeReserveLamports, 50_000_000n);
  try {
    parsePrizeConfig({ PRIZE_TOKEN_MINT: ANT, PRIZE_TOKEN_RESERVE: 'x' });
    assert.fail('should throw');
  } catch (e) {
    assert.equal(e.code, 'prize_config');
    assert.equal(prizeErrorText(e), 'PRIZE_TOKEN_RESERVE is invalid');
  }
  // loadConfig exposes it and fails closed on a bad mint
  assert.equal(loadConfig({ PRIZE_TOKEN_MINT: ANT }).prize.tokenMint, ANT);
  assert.throws(() => loadConfig({ PRIZE_TOKEN_MINT: 'xyz' }), /PRIZE_TOKEN_MINT is invalid/);
});

test('config: token-only settings are ignored (not validated) in SOL mode, logged once', () => {
  const warned = [];
  const orig = console.warn;
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    const bad = { PRIZE_TOKEN_RESERVE: '-1', PRIZE_TOKEN_MIN: 'abc', SOL_FEE_RESERVE_SOL: 'abc' };
    const p = parsePrizeConfig(bad);
    assert.equal(p.tokenMint, null);
    assert.equal(p.symbol, 'SOL');
    assert.equal(p.tokenReserveUi, '0');
    assert.equal(p.tokenMinUi, null);
    assert.equal(p.solFeeReserveLamports, 50_000_000n);
    assert.deepEqual(p.ignored, ['PRIZE_TOKEN_RESERVE', 'PRIZE_TOKEN_MIN', 'SOL_FEE_RESERVE_SOL']);
    const cfg = loadConfig(bad); // does not throw
    assert.equal(cfg.prize.tokenMint, null);
    assert.equal(minPayoutFor(SOL_ASSET, cfg), 1_000_000n);
    parsePrizeConfig(bad);
    assert.equal(warned.length, 1, 'logged once per process');
    assert.match(warned[0], /PRIZE_TOKEN_RESERVE, PRIZE_TOKEN_MIN, SOL_FEE_RESERVE_SOL/);
    assert.doesNotMatch(warned[0], /abc|-1/, 'names only, never values');
    // the same values are rejected as soon as the mint is set
    assert.throws(() => parsePrizeConfig({ ...bad, PRIZE_TOKEN_MINT: ANT }), (e) => e.code === 'prize_config');
  } finally {
    console.warn = orig;
  }
});

test('token pool counts only a healthy associated token account of the right program, mint and owner', () => {
  const OWNER = '11111111111111111111111111111112';
  const SPL = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const want = { mint: ANT, owner: OWNER, tokenProgram: SPL };
  const acc = (over = {}, top = {}) => ({
    owner: SPL,
    data: { parsed: { type: 'account', info: { mint: ANT, owner: OWNER, state: 'initialized', tokenAmount: { amount: '9007199254740993123', decimals: 9 }, ...over } } },
    ...top,
  });
  assert.equal(spendableTokenAmount(acc(), want), 9007199254740993123n, 'exact above 2^53');
  assert.equal(spendableTokenAmount({ ...acc(), owner: { toBase58: () => SPL } }, want), 9007199254740993123n, 'PublicKey owner');
  assert.equal(spendableTokenAmount(null, want), 0n, 'missing ATA');
  assert.equal(spendableTokenAmount(acc({ state: 'frozen' }), want), 0n, 'frozen ATA');
  assert.equal(spendableTokenAmount(acc({ state: 'uninitialized' }), want), 0n);
  assert.equal(spendableTokenAmount(acc({ mint: 'EEJoL3jR15NiEA1x5vySHx8khpeY6TGZwV3rnvBNzCVs' }), want), 0n, 'other mint');
  assert.equal(spendableTokenAmount(acc({ owner: ANT }), want), 0n, 'other owner');
  assert.equal(spendableTokenAmount(acc({}, { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' }), want), 0n, 'other token program');
  assert.equal(spendableTokenAmount({ owner: SPL, data: Buffer.alloc(165) }, want), 0n, 'unparsed data');
  assert.equal(spendableTokenAmount({ owner: SPL, data: { parsed: { type: 'mint', info: {} } } }, want), 0n);
});

test('prize mint: Token-2022 extensions that change or block transfers are rejected', () => {
  assert.deepEqual(blockedMintExtensions([]), []);
  assert.deepEqual(blockedMintExtensions([ExtensionType.MetadataPointer, ExtensionType.TokenMetadata, ExtensionType.MintCloseAuthority]), []);
  assert.deepEqual(
    blockedMintExtensions([
      ExtensionType.TransferFeeConfig, ExtensionType.TransferHook, ExtensionType.NonTransferable,
      ExtensionType.PausableConfig, ExtensionType.ConfidentialTransferMint, ExtensionType.MetadataPointer,
    ]),
    ['TransferFeeConfig', 'TransferHook', 'NonTransferable', 'Pausable', 'ConfidentialTransferMint'],
  );
  const e = new UnsupportedPrizeMintError(['TransferFeeConfig']);
  assert.equal(e.code, 'prize_mint_unsupported');
  assert.match(prizeErrorText(e), /not supported.*TransferFeeConfig/);
  // anything else (RPC failures can carry URLs with keys) is reduced to a fixed text
  assert.equal(prizeErrorText(new Error('fetch failed https://rpc.example/?api-key=SECRET')), 'prize token mint could not be read');
  assert.equal(prizeErrorText(new Error(`prize token mint ${ANT} not found`)), `prize token mint ${ANT} not found`);
});

test('exact amounts: raw decimal strings keep every digit above 2^53', () => {
  assert.equal(rawStr(null), null);
  assert.equal(rawStr(undefined), null);
  assert.equal(rawStr(0n), '0');
  assert.equal(rawStr('9007199254740993123'), '9007199254740993123');
  assert.equal(rawStr(2n ** 62n + 1n), '4611686018427387905');
  const item = winnerItem({
    draw_id: '1764324600000', tier: 'tenMinute', winner: 'w', ticket_index: 0, ticket_count: 5,
    prize_lamports: '9007199254740993123', prize_mint: ANT, prize_symbol: 'ANT', prize_decimals: 9,
    payout_status: 'paid', payout_signature: 'sig',
  });
  assert.equal(item.prizeRaw, '9007199254740993123');
  assert.equal(typeof item.prizeLamports, 'number', 'numeric field kept for compatibility');
  assert.notEqual(String(item.prizeLamports), item.prizeRaw, 'the number is rounded; the string is not');
  assert.equal(winnerItem({ draw_id: '1', tier: 'hourly', winner: 'w', ticket_index: 0, ticket_count: 1, prize_lamports: null }).prizeRaw, null);
});

test('pool math in token mode: balance - reserve - unpaid - committed, BigInt, never negative', () => {
  const cfg = loadConfig({ PRIZE_TOKEN_MINT: ANT, PRIZE_TOKEN_RESERVE: '100', POOL_RESERVE_SOL: '5' });
  const reserve = reserveFor(tokenAsset, cfg);
  assert.equal(reserve, 100_000_000_000n, 'token reserve in base units; POOL_RESERVE_SOL ignored');
  assert.equal(reserveFor(SOL_ASSET, cfg), 5_000_000_000n, 'POOL_RESERVE_SOL applies in SOL mode');
  const balance = 1_000_000_000_000_000n; // 1,000,000 ANT
  const inflight = [{ draw_id: '1764324600000', pool: '500000000000000', tiers: ['tenMinute'], ten_minute_pct: '15', christmas_fund_pct: '5', daily_pct: '10' }];
  const committed = committedAwards(inflight);
  assert.equal(committed, 75_000_000_000_000n, '15% of an in-flight 500k pool');
  const fund = 25_000_000_000_000n; // that draw's 5%, already in the Christmas fund
  const pool = poolAfterDeductions({ balance, reserve, unpaid: 7n, committed, christmasFund: fund });
  assert.equal(pool, balance - 100_000_000_000n - 7n - 75_000_000_000_000n - 25_000_000_000_000n);
  assert.equal(computePrizes(pool, ['tenMinute'], cfg.rules).tenMinute, (pool * 15n) / 100n);
  assert.equal(poolAfterDeductions({ balance: 10n, reserve: 5n, unpaid: 6n, committed: 0n }), 0n);
  // above 2^53: no precision loss
  const big = 2n ** 60n + 3n;
  assert.equal(poolAfterDeductions({ balance: big, reserve: 0n, unpaid: 1n, committed: 0n }), big - 1n);
});

test('asset is recorded per draw and legacy draws are SOL', () => {
  assert.deepEqual(assetFromDraw({ prize_mint: null, prize_symbol: null, prize_decimals: null }), SOL_ASSET);
  assert.deepEqual(assetFromDraw({}), SOL_ASSET);
  const a = assetFromDraw({ prize_mint: ANT, prize_symbol: 'ANT', prize_decimals: 9 });
  assert.equal(a.kind, 'token');
  assert.equal(a.mint, ANT);
  assert.equal(a.symbol, 'ANT');
  assert.equal(a.decimals, 9);
  // config switched back to SOL: a token draw still reads as token (pays in its recorded asset)
  const solCfg = loadConfig({});
  assert.equal(solCfg.prize.tokenMint, null);
  assert.equal(assetFromDraw({ prize_mint: ANT, prize_symbol: 'ANT', prize_decimals: 9 }).mint, ANT);
});

test('min payout: token default is 1 whole token; PRIZE_TOKEN_MIN applies; SOL unchanged', () => {
  const on = loadConfig({ PRIZE_TOKEN_MINT: ANT, PAYOUTS_ENABLED: 'true' });
  assert.equal(minPayoutFor(tokenAsset, on), 1_000_000_000n, 'default = 1 whole token at 9 decimals');
  assert.equal(minPayoutFor({ ...tokenAsset, decimals: 6 }, on), 1_000_000n, 'default = 1 whole token at 6 decimals');
  assert.equal(minPayoutFor({ ...tokenAsset, decimals: 0 }, on), 1n);
  assert.equal(payoutStatusFor(0n, tokenAsset, on), 'none');
  assert.equal(payoutStatusFor(999_999_999n, tokenAsset, on), 'none', 'below 1 token: not sent, carries over');
  assert.equal(payoutStatusFor(1_000_000_000n, tokenAsset, on), 'owed', 'no keypair -> payouts disabled -> owed');
  const withMin = loadConfig({ PRIZE_TOKEN_MINT: ANT, PRIZE_TOKEN_MIN: '0.5' });
  assert.equal(minPayoutFor(tokenAsset, withMin), 500_000_000n);
  assert.equal(payoutStatusFor(499_999_999n, tokenAsset, withMin), 'none');
  assert.equal(payoutStatusFor(500_000_000n, tokenAsset, withMin), 'owed');
  assert.equal(minPayoutFor(tokenAsset, loadConfig({ PRIZE_TOKEN_MINT: ANT, PRIZE_TOKEN_MIN: '0' })), 1n, 'never below one unit');
  // PRIZE_TOKEN_MIN refers to the configured mint only
  const other = { ...tokenAsset, mint: 'EEJoL3jR15NiEA1x5vySHx8khpeY6TGZwV3rnvBNzCVs' };
  assert.equal(minPayoutFor(other, withMin), 1n);
  // SOL: 0.001 SOL as before
  const sol = loadConfig({});
  assert.equal(minPayoutFor(SOL_ASSET, sol), 1_000_000n);
  assert.equal(payoutStatusFor(999_999n, SOL_ASSET, sol), 'none');
  assert.equal(payoutStatusFor(1_000_000n, SOL_ASSET, sol), 'owed');
  const enabled = { ...sol, payoutsEnabled: true };
  assert.equal(payoutStatusFor(1_000_000n, SOL_ASSET, enabled), 'sending');
});
