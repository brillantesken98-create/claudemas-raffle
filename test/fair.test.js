import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import { DEFAULT_RULES, LEGACY_RULES, loadConfig, parseRules, solToLamports } from '../lib/config.js';
import {
  buildTickets, christmasAt, computePrizes, computeSplit, cutoffFor, nextDailyAt, pctOf, pickIndex, rawToUi, snapshotHash, tiersFor, uiToRaw,
} from '../lib/fair.js';
import { committedAwards } from '../lib/draw.js';
import { christmasAwardFor, fundFromLedger, poolAfterDeductions, rulesFromDraw } from '../lib/prize.js';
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
  // the hourly draw is gone by default
  assert.deepEqual(tiersFor(Date.UTC(2026, 10, 28, 10, 0)), ['tenMinute']);
  // 00:00 Manila = 16:00 UTC previous day
  assert.deepEqual(tiersFor(Date.UTC(2026, 10, 28, 16, 0)), ['tenMinute', 'daily']);
  assert.deepEqual(tiersFor(Date.UTC(2026, 11, 24, 16, 0)), ['tenMinute', 'daily', 'christmas']);
  assert.deepEqual(tiersFor(Date.UTC(2026, 11, 25, 16, 0)), ['tenMinute', 'daily']);
  assert.deepEqual(tiersFor(Date.UTC(2026, 11, 24, 16, 10)), ['tenMinute']);
  for (let h = 0; h < 24; h++) assert.ok(!tiersFor(Date.UTC(2026, 11, 24, h, 0)).includes('hourly'));
  assert.deepEqual(tiersFor(Date.UTC(2026, 10, 28, 16, 0), loadConfig({}).rules), ['tenMinute', 'daily']);
  // HOURLY_ENABLED=true brings the old tier back
  const on = { hourlyEnabled: true };
  assert.deepEqual(tiersFor(Date.UTC(2026, 10, 28, 10, 0), on), ['tenMinute', 'hourly']);
  assert.deepEqual(tiersFor(Date.UTC(2026, 11, 24, 16, 0), on), ['tenMinute', 'hourly', 'daily', 'christmas']);
  assert.deepEqual(tiersFor(Date.UTC(2026, 10, 28, 10, 10), on), ['tenMinute']);
});

test('next daily draw and Christmas draw times (Manila midnight = 16:00 UTC)', () => {
  assert.equal(nextDailyAt(Date.UTC(2026, 10, 29, 4, 5)), Date.UTC(2026, 10, 29, 16, 0));
  assert.equal(nextDailyAt(Date.UTC(2026, 10, 29, 15, 59, 59, 999)), Date.UTC(2026, 10, 29, 16, 0));
  assert.equal(nextDailyAt(Date.UTC(2026, 10, 29, 16, 0)), Date.UTC(2026, 10, 30, 16, 0), 'strictly after now');
  assert.equal(nextDailyAt(Date.UTC(2026, 10, 29, 23, 0)), Date.UTC(2026, 10, 30, 16, 0));
  assert.ok(tiersFor(nextDailyAt(Date.now())).includes('daily'));
  assert.equal(christmasAt(Date.UTC(2026, 10, 29)), Date.UTC(2026, 11, 24, 16, 0));
  assert.equal(christmasAt(Date.UTC(2026, 11, 24, 15, 59)), Date.UTC(2026, 11, 24, 16, 0));
  assert.equal(christmasAt(Date.UTC(2026, 11, 24, 16, 0)), Date.UTC(2027, 11, 24, 16, 0), 'strictly after now');
  assert.equal(christmasAt(Date.UTC(2026, 11, 26)), Date.UTC(2027, 11, 24, 16, 0));
  assert.ok(tiersFor(christmasAt(Date.now())).includes('christmas'));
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

const R = DEFAULT_RULES;

test('rules defaults: 15% to the 10-minute winner, 5% to the Christmas fund, 10% daily, no hourly draw', () => {
  assert.deepEqual({ ...R }, { tenMinutePct: 15, christmasFundPct: 5, dailyPct: 10, hourlyEnabled: false });
  assert.deepEqual(parseRules({}), { ...R });
  assert.deepEqual(loadConfig({}).rules, { ...R });
});

test('prizes: floor(15% pool), floor(5% pool) to the fund, both from the same pool figure', () => {
  const s = computeSplit(1_000_000_007n, ['tenMinute'], R);
  assert.deepEqual(s, { prizes: { tenMinute: 150_000_001n }, christmasContrib: 50_000_000n });
  // floors, never rounds up: 15% of 19 = 2.85 -> 2, 5% of 19 = 0.95 -> 0
  assert.deepEqual(computeSplit(19n, ['tenMinute'], R), { prizes: { tenMinute: 2n }, christmasContrib: 0n });
  assert.deepEqual(computeSplit(0n, ['tenMinute'], R), { prizes: { tenMinute: 0n }, christmasContrib: 0n });
  assert.equal(pctOf(999n, 15), 149n);
  assert.equal(pctOf(999n, 5), 49n);
  assert.equal(pctOf(10n ** 30n + 7n, 15), (10n ** 30n + 7n) * 15n / 100n, 'BigInt exact above 2^53');
  assert.equal(pctOf(1_000_000n, 12.3456), 123_456n, 'up to 4 decimals');
  assert.deepEqual(computePrizes(1000n, ['tenMinute'], R), { tenMinute: 150n });
});

test('prizes: the daily winner gets floor(10%) of what is left after the 10-minute award and the Christmas contribution', () => {
  const pool = 49_990_000_000n;
  const s = computeSplit(pool, ['tenMinute', 'daily'], R);
  assert.equal(s.prizes.tenMinute, 7_498_500_000n);
  assert.equal(s.christmasContrib, 2_499_500_000n);
  assert.equal(s.prizes.daily, (pool - 7_498_500_000n - 2_499_500_000n) / 10n);
  assert.equal(s.prizes.daily, 3_999_200_000n);
  // order matters: 10% of the remainder, not 10% of the pool
  assert.notEqual(s.prizes.daily, pool / 10n);
  const odd = computeSplit(1_000_000_007n, ['tenMinute', 'daily'], R);
  assert.equal(odd.prizes.daily, (1_000_000_007n - 150_000_001n - 50_000_000n) * 10n / 100n);
  assert.equal(odd.prizes.daily, 80_000_000n);
  // everything a draw hands out or sets aside always fits in its pool
  for (const p of [0n, 1n, 19n, 999n, 1_000_000_007n, 2n ** 62n + 5n]) {
    const x = computeSplit(p, ['tenMinute', 'daily'], R);
    assert.ok(x.prizes.tenMinute + x.christmasContrib + x.prizes.daily <= p);
  }
});

test('prizes: the christmas tier is paid from the fund, not from the pool; hourly has no share', () => {
  const all = ['tenMinute', 'hourly', 'daily', 'christmas'];
  const s = computeSplit(1000n, all, R);
  assert.deepEqual(s, { prizes: { tenMinute: 150n, daily: 80n, hourly: null }, christmasContrib: 50n });
  assert.equal('christmas' in s.prizes, false);
  // the same pool with or without the Christmas tier: the regular prizes do not change
  assert.deepEqual(computeSplit(1000n, ['tenMinute', 'daily', 'christmas'], R).prizes, computeSplit(1000n, ['tenMinute', 'daily'], R).prizes);
});

test('Christmas fund ledger: accumulates per draw, pays out whole, restarts at 0', () => {
  // three draws, each on the pool left after the one before (the fund is not part of the next pool)
  let balance = 50_000_000_000n;
  const reserve = 10_000_000n;
  let contributed = 0n;
  const contribs = [];
  for (let i = 0; i < 3; i++) {
    const fund = fundFromLedger(contributed, 0n);
    const pool = poolAfterDeductions({ balance, reserve, unpaid: 0n, committed: 0n, christmasFund: fund });
    const s = computeSplit(pool, ['tenMinute'], R);
    contribs.push(s.christmasContrib);
    contributed += s.christmasContrib;
    balance -= s.prizes.tenMinute; // the contribution stays in the wallet
  }
  assert.deepEqual(contribs, [2_499_500_000n, 1_999_600_000n, 1_599_680_000n]);
  assert.equal(fundFromLedger(contributed, 0n), 6_098_780_000n);
  // Christmas draw: the award is the fund before plus the draw's own contribution
  const fundBefore = fundFromLedger(contributed, 0n);
  const pool = poolAfterDeductions({ balance, reserve, unpaid: 0n, committed: 0n, christmasFund: fundBefore });
  assert.equal(pool, 25_594_880_000n);
  const s = computeSplit(pool, ['tenMinute', 'daily', 'christmas'], R);
  const award = christmasAwardFor(fundBefore, s.christmasContrib, 1_000_000n);
  assert.equal(award, fundBefore + s.christmasContrib);
  assert.equal(award, 7_378_524_000n);
  assert.equal(fundFromLedger(contributed + s.christmasContrib, award), 0n, 'the fund restarts at 0');
  // the next year starts from the next contribution only
  assert.equal(fundFromLedger(contributed + s.christmasContrib + 123n, award), 123n);
  // below the minimum payout nothing leaves the fund
  assert.equal(christmasAwardFor(600_000n, 399_999n, 1_000_000n), 0n);
  assert.equal(fundFromLedger(999_999n, christmasAwardFor(600_000n, 399_999n, 1_000_000n)), 999_999n);
  assert.equal(christmasAwardFor(600_000n, 400_000n, 1_000_000n), 1_000_000n);
  // never negative, strings from Postgres accepted
  assert.equal(fundFromLedger('5', '9'), 0n);
  assert.equal(fundFromLedger('9007199254740993123', '123'), 9007199254740993000n);
  assert.equal(fundFromLedger(null, null), 0n);
});

test('the fund is excluded from the spendable pool, which is never negative', () => {
  assert.equal(poolAfterDeductions({ balance: 1000n, reserve: 100n, unpaid: 50n, committed: 30n, christmasFund: 200n }), 620n);
  assert.equal(poolAfterDeductions({ balance: 1000n, reserve: 100n, unpaid: 50n, committed: 30n }), 820n, 'fund defaults to 0');
  assert.equal(poolAfterDeductions({ balance: 300n, reserve: 100n, unpaid: 0n, committed: 0n, christmasFund: 500n }), 0n);
});

test('idempotency: a draw is settled with the rules stored on its row, whatever the config says later', () => {
  const row = { draw_id: '1764324600000', pool: '1000000000', pool_lamports: '1000000000', tiers: ['tenMinute'], ten_minute_pct: '15', christmas_fund_pct: '5', daily_pct: '10' };
  assert.deepEqual(rulesFromDraw(row), { tenMinutePct: 15, christmasFundPct: 5, dailyPct: 10 });
  const once = computeSplit(BigInt(row.pool), row.tiers, rulesFromDraw(row));
  const again = computeSplit(BigInt(row.pool), row.tiers, rulesFromDraw(row));
  assert.deepEqual(once, again);
  assert.equal(once.prizes.tenMinute, 150_000_000n);
  // a config change (30% / 20%) does not touch a saved draw
  const changed = parseRules({ TEN_MINUTE_SHARE_PCT: '30', CHRISTMAS_FUND_PCT: '20' });
  assert.equal(computeSplit(BigInt(row.pool), row.tiers, changed).prizes.tenMinute, 300_000_000n);
  assert.equal(computeSplit(BigInt(row.pool), row.tiers, rulesFromDraw(row)).prizes.tenMinute, 150_000_000n);
  // rows from before the columns existed keep the old rules: 20%, nothing to the fund, tier prize to confirm
  const legacy = { draw_id: '1764324000000', pool: '1000', tiers: ['tenMinute', 'hourly', 'daily'] };
  assert.deepEqual(rulesFromDraw(legacy), { tenMinutePct: 20, christmasFundPct: 0, dailyPct: null });
  assert.equal(LEGACY_RULES.tenMinutePct, 20);
  assert.deepEqual(computeSplit(1000n, legacy.tiers, rulesFromDraw(legacy)), { prizes: { tenMinute: 200n, daily: null, hourly: null }, christmasContrib: 0n });
  // in-flight commitments: awards by each draw's own rules, plus a Christmas award already taken out of the fund
  assert.equal(committedAwards([row]), 150_000_000n);
  assert.equal(committedAwards([row, legacy]), 150_000_200n);
  const daily = { ...row, tiers: ['tenMinute', 'daily'] };
  assert.equal(committedAwards([daily]), 150_000_000n + 80_000_000n);
  const xmas = { ...row, tiers: ['tenMinute', 'daily', 'christmas'], christmas_award: '7000000000' };
  assert.equal(committedAwards([xmas]), 150_000_000n + 80_000_000n + 7_000_000_000n);
  assert.equal(committedAwards([]), 0n);
});

test('config: percentages are validated (0 to 100, ten-minute plus Christmas fund at most 100)', () => {
  assert.deepEqual(parseRules({ TEN_MINUTE_SHARE_PCT: '12.5', CHRISTMAS_FUND_PCT: '0', DAILY_SHARE_PCT: '100', HOURLY_ENABLED: 'true' }),
    { tenMinutePct: 12.5, christmasFundPct: 0, dailyPct: 100, hourlyEnabled: true });
  assert.deepEqual(parseRules({ TEN_MINUTE_SHARE_PCT: '95', CHRISTMAS_FUND_PCT: '5' }).tenMinutePct, 95);
  assert.equal(parseRules({ HOURLY_ENABLED: 'false' }).hourlyEnabled, false);
  assert.equal(parseRules({ HOURLY_ENABLED: '1' }).hourlyEnabled, false);
  for (const bad of ['-1', '101', '100.00001', 'abc', '1e1', '15%', '1.23456', '.5']) {
    for (const name of ['TEN_MINUTE_SHARE_PCT', 'CHRISTMAS_FUND_PCT', 'DAILY_SHARE_PCT']) {
      assert.throws(() => parseRules({ [name]: bad }), (e) => e.code === 'prize_config' && e.message === `${name} is invalid`, `${name}=${bad}`);
    }
  }
  assert.throws(() => parseRules({ TEN_MINUTE_SHARE_PCT: '96', CHRISTMAS_FUND_PCT: '5' }), /TEN_MINUTE_SHARE_PCT plus CHRISTMAS_FUND_PCT is above 100/);
  assert.throws(() => parseRules({ TEN_MINUTE_SHARE_PCT: '99.9999', CHRISTMAS_FUND_PCT: '0.0002' }), (e) => e.code === 'prize_config');
  assert.throws(() => parseRules({ CHRISTMAS_FUND_PCT: '86' }), /above 100/, 'checked against the default 15 too');
  assert.throws(() => loadConfig({ DAILY_SHARE_PCT: '150' }), /DAILY_SHARE_PCT is invalid/, 'loadConfig fails closed');
});

test('config: the old HOURLY_SHARE_PCT and CHRISTMAS_SHARE_PCT are ignored with one warning', () => {
  const warned = [];
  const orig = console.warn;
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    const r = parseRules({ HOURLY_SHARE_PCT: '150', CHRISTMAS_SHARE_PCT: 'abc' });
    assert.deepEqual(r, { ...R }, 'not validated, not used');
    parseRules({ HOURLY_SHARE_PCT: '10' });
    loadConfig({ CHRISTMAS_SHARE_PCT: '50' });
    assert.equal(warned.length, 1, 'logged once per process');
    assert.match(warned[0], /HOURLY_SHARE_PCT, CHRISTMAS_SHARE_PCT/);
    assert.doesNotMatch(warned[0], /150|abc/, 'names only, never values');
  } finally {
    console.warn = orig;
  }
});

test('config: schema validation, defaults, secret parsing', () => {
  assert.throws(() => loadConfig({ DB_SCHEMA: 'bad;drop' }));
  const kp = Keypair.generate();
  const c = loadConfig({ PRIZE_WALLET_SECRET: JSON.stringify([...kp.secretKey]), PAYOUTS_ENABLED: 'true' });
  assert.equal(c.prizeWallet, kp.publicKey.toBase58());
  assert.equal(c.payoutsEnabled, true);
  assert.equal(c.shares, undefined);
  assert.equal(c.rules.tenMinutePct, 15);
  assert.equal(c.minTokens, '1');
  assert.equal(c.reserveLamports, 10_000_000n);
  assert.equal(c.schema, 'public');
  const d = loadConfig({ PAYOUTS_ENABLED: 'true', PRIZE_WALLET_ADDRESS: kp.publicKey.toBase58() });
  assert.equal(d.payoutsEnabled, false, 'no secret -> no payouts');
  assert.equal(d.prizeWallet, kp.publicKey.toBase58());
});
