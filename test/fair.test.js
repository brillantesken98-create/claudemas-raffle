import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import { loadConfig, solToLamports } from '../lib/config.js';
import {
  buildTickets, computePrizes, cutoffFor, pickIndex, rawToUi, snapshotHash, tiersFor, uiToRaw,
} from '../lib/fair.js';
import { isOnCurve } from '../lib/solana.js';

const BH = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

test('pickIndex matches the published formula exactly', () => {
  const tickets = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const hash = snapshotHash(tickets);
  assert.equal(hash, createHash('sha256').update('A\nB\nC\nD\nE\nF\nG').digest('hex'));
  const drawId = 1764324000000;
  const h = createHash('sha256').update(`${BH}:${hash}:${drawId}:tenMinute`).digest('hex');
  const expected = Number(BigInt('0x' + h) % 7n);
  assert.equal(pickIndex(BH, hash, drawId, 'tenMinute', 7), expected);
});

test('pickIndex is deterministic, in range, and tier-independent', () => {
  const hash = snapshotHash(['x', 'y', 'z']);
  for (let n = 1; n <= 50; n++) {
    const a = pickIndex(BH, hash, 600000 * n, 'hourly', n);
    assert.equal(a, pickIndex(BH, hash, 600000 * n, 'hourly', n));
    assert.ok(a >= 0 && a < n);
  }
  assert.equal(pickIndex(BH, hash, 600000, 'tenMinute', 1), 0);
  const tiers = ['tenMinute', 'hourly', 'daily', 'christmas'].map((t) => pickIndex(BH, hash, 600000, t, 1_000_003));
  assert.equal(new Set(tiers).size, 4, 'tiers use independent picks');
  assert.throws(() => pickIndex(BH, hash, 600000, 'tenMinute', 0));
});

test('pickIndex uses full 256-bit modulo (no float truncation)', () => {
  const hash = 'f'.repeat(64);
  const h = createHash('sha256').update(`${BH}:${hash}:0:tenMinute`).digest('hex');
  const big = 2 ** 31 - 1;
  assert.equal(pickIndex(BH, hash, 0, 'tenMinute', big), Number(BigInt('0x' + h) % BigInt(big)));
});

test('roughly uniform over many draws', () => {
  const counts = new Array(5).fill(0);
  const hash = snapshotHash(['1', '2', '3', '4', '5']);
  for (let i = 0; i < 5000; i++) counts[pickIndex(BH, hash, i * 600000, 'tenMinute', 5)]++;
  for (const c of counts) assert.ok(c > 850 && c < 1150, `count ${c}`);
});

test('cutoff and tiers', () => {
  const t = Date.UTC(2026, 10, 28, 10, 17, 42, 123);
  assert.equal(cutoffFor(t), Date.UTC(2026, 10, 28, 10, 10));
  assert.deepEqual(tiersFor(Date.UTC(2026, 10, 28, 10, 10)), ['tenMinute']);
  assert.deepEqual(tiersFor(Date.UTC(2026, 10, 28, 10, 0)), ['tenMinute', 'hourly']);
  // 00:00 Manila = 16:00 UTC previous day
  assert.deepEqual(tiersFor(Date.UTC(2026, 10, 28, 16, 0)), ['tenMinute', 'hourly', 'daily']);
  assert.deepEqual(tiersFor(Date.UTC(2026, 11, 24, 16, 0)), ['tenMinute', 'hourly', 'daily', 'christmas']);
  assert.deepEqual(tiersFor(Date.UTC(2026, 11, 25, 16, 0)), ['tenMinute', 'hourly', 'daily']);
});

test('uiToRaw / rawToUi', () => {
  assert.equal(uiToRaw('10', 6), 10_000_000n);
  assert.equal(uiToRaw('0.5', 6), 500_000n);
  assert.equal(uiToRaw('1.1234567', 6), 1_123_456n);
  assert.equal(uiToRaw('3', 0), 3n);
  assert.equal(rawToUi(500_700_000_000n, 6), 500700);
  assert.equal(solToLamports('0.01'), 10_000_000n);
});

test('eligibility: merge accounts per owner, min balance, exclusions, off-curve, prize wallet', () => {
  const kp = () => Keypair.generate().publicKey.toBase58();
  const [h1, h2, dust, excl, prize] = [kp(), kp(), kp(), kp(), kp()];
  const pda = PublicKey.findProgramAddressSync([Buffer.from('curve')], new PublicKey('11111111111111111111111111111111'))[0].toBase58();
  assert.equal(isOnCurve(pda), false);
  assert.equal(isOnCurve(h1), true);
  const d = 6;
  const accounts = [
    { owner: h1, amount: '6000000', decimals: d }, // 6 tokens
    { owner: h1, amount: '4000000', decimals: d }, // + 4 = 10 -> eligible only when merged
    { owner: h2, amount: '120000000000', decimals: d },
    { owner: dust, amount: '5000000', decimals: d },
    { owner: excl, amount: '99000000', decimals: d },
    { owner: prize, amount: '99000000', decimals: d },
    { owner: pda, amount: '999000000000', decimals: d },
  ];
  const r = buildTickets(accounts, { minTokens: '10', excluded: new Set([excl]), prizeWallet: prize, isOnCurve });
  assert.deepEqual(r.tickets, [h1, h2].sort());
  assert.equal(r.balances.get(h1), 10_000_000n);
  const reasons = Object.fromEntries(r.rejected.map((x) => [x.owner, x.reason]));
  assert.deepEqual(reasons, { [dust]: 'below_min', [excl]: 'excluded', [prize]: 'prize_wallet', [pda]: 'off_curve' });
  // sorted ascending by plain string order
  const sorted = [...r.tickets].sort();
  assert.deepEqual(r.tickets, sorted);
  // zero balance is never eligible even with MIN_TOKENS=0
  const z = buildTickets([{ owner: h1, amount: '0', decimals: d }], { minTokens: '0', excluded: new Set(), prizeWallet: null, isOnCurve });
  assert.deepEqual(z.tickets, []);
  assert.deepEqual(buildTickets([], { minTokens: '1', excluded: new Set(), prizeWallet: null, isOnCurve }).tickets, []);
});

test('snapshot hash of empty ticket list', () => {
  assert.equal(snapshotHash([]), createHash('sha256').update('').digest('hex'));
});

test('prizes: 20% floor, tier shares applied christmas -> daily -> hourly on remainder', () => {
  const p = computePrizes(1_000_000_007n, ['tenMinute'], { hourly: null, daily: null, christmas: null });
  assert.deepEqual(p, { tenMinute: 200_000_001n });
  const all = ['tenMinute', 'hourly', 'daily', 'christmas'];
  assert.deepEqual(computePrizes(1000n, all, { hourly: null, daily: null, christmas: null }), {
    tenMinute: 200n, christmas: null, daily: null, hourly: null,
  });
  assert.deepEqual(computePrizes(1000n, all, { hourly: 10, daily: 25, christmas: 50 }), {
    tenMinute: 200n, christmas: 400n, daily: 100n, hourly: 30n,
  });
});

test('config: schema validation, defaults, secret parsing', () => {
  assert.throws(() => loadConfig({ DB_SCHEMA: 'bad;drop' }));
  const kp = Keypair.generate();
  const c = loadConfig({ PRIZE_WALLET_SECRET: JSON.stringify([...kp.secretKey]), PAYOUTS_ENABLED: 'true', HOURLY_SHARE_PCT: '150' });
  assert.equal(c.prizeWallet, kp.publicKey.toBase58());
  assert.equal(c.payoutsEnabled, true);
  assert.equal(c.shares.hourly, null);
  assert.equal(c.minTokens, '1');
  assert.equal(c.reserveLamports, 10_000_000n);
  assert.equal(c.schema, 'public');
  const d = loadConfig({ PAYOUTS_ENABLED: 'true', PRIZE_WALLET_ADDRESS: kp.publicKey.toBase58() });
  assert.equal(d.payoutsEnabled, false, 'no secret -> no payouts');
  assert.equal(d.prizeWallet, kp.publicKey.toBase58());
});
