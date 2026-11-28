// End-to-end draw test of the prize rules against a LOCAL solana-test-validator and a throwaway DB schema.
// SOL prizes: 15% of the pool to each 10-minute winner, 5% of the pool into the Christmas fund at every draw,
// 10% of the remainder to the daily winner, the whole fund to the Christmas winner. Not part of `npm test`. Run:
//   SOLANA_RPC_URL=http://127.0.0.1:8899 SOLANA_NETWORK=localnet TOKEN_MINT=<mint> MIN_TOKENS=10 \
//   DB_SCHEMA=raffle_test PAYOUTS_ENABLED=true PRIZE_WALLET_SECRET="$(cat ../devnet/prize.json)" \
//   node --env-file=.env.local test/localnet-e2e.mjs [--keys-dir ../devnet] [--token-mint <prize token mint>]
//        [--with-expiry] [--keep-schema]
// --token-mint  also runs one draw paid in that SPL token (same schema) to check the fund is kept per asset
// It DROPS and recreates the DB_SCHEMA (must start with "raffle_test") and drops it again at the end.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Keypair, PublicKey } from '@solana/web3.js';
import { loadConfig } from '../lib/config.js';
import { ensureSchema, q } from '../lib/db.js';
import { christmasFund, computePool, runDraw } from '../lib/draw.js';
import { christmasAt, cutoffFor, nextDailyAt, pctOf, pickIndex, sha256Hex, tiersFor } from '../lib/fair.js';
import { SimulatedCrash } from '../lib/payouts.js';
import { getPrizeAsset, SOL_ASSET } from '../lib/prize.js';
import { connection } from '../lib/solana.js';
import { createHarness } from './http-harness.mjs';

const args = process.argv.slice(2);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
const keysDir = opt('--keys-dir') ?? '../devnet';
const withExpiry = args.includes('--with-expiry');
const tokenMint = opt('--token-mint');

const cfg = loadConfig();
assert.equal(cfg.network, 'localnet', 'refusing: SOLANA_NETWORK must be localnet');
assert.match(cfg.rpcUrl, /^http:\/\/(127\.0\.0\.1|localhost):\d+/, 'refusing: RPC must be local');
assert.match(cfg.schema, /^raffle_test/, 'refusing: DB_SCHEMA must start with raffle_test');
assert.ok(cfg.payoutsEnabled, 'PAYOUTS_ENABLED=true and PRIZE_WALLET_SECRET required');
assert.equal(cfg.prize.tokenMint, null, 'SOL-mode test: unset PRIZE_TOKEN_MINT (token mode: --token-mint, or test/localnet-token-e2e.mjs)');
assert.deepEqual(cfg.rules, { tenMinutePct: 15, christmasFundPct: 5, dailyPct: 10, hourlyEnabled: false }, 'default rules expected');

const conn = connection(cfg);
const pub = (n) =>
  Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(keysDir, `${n}.json`), 'utf8')))).publicKey.toBase58();
const names = ['h1', 'h2', 'h3', 'h4', 'h5', 'dust'];
const addr = Object.fromEntries(names.map((n) => [n, pub(n)]));
const nameOf = Object.fromEntries(Object.entries(addr).map(([k, v]) => [v, k]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bal = async (a, c = 'confirmed') => BigInt(await conn.getBalance(new PublicKey(a), c));
const log = (...m) => console.log(...m);
const RESERVE = cfg.reserveLamports;
const MIN10 = 600_000;
const DAY = 86_400_000;
const sol = (v) => `${v} (${Number(v) / 1e9} SOL)`;

async function balances() {
  const out = { prize: await bal(cfg.prizeWallet) };
  for (const n of names) out[n] = await bal(addr[n]);
  return out;
}
const fund = () => christmasFund(cfg, SOL_ASSET);
const drawRow = async (id) => (await q(`SELECT * FROM $S.draws WHERE draw_id = $1`, [id], cfg))[0];
const payoutRows = async (id) => Object.fromEntries((await q(`SELECT * FROM $S.payouts WHERE draw_id = $1`, [id], cfg)).map((p) => [p.tier, p]));
const expireLease = (id) => q(`UPDATE $S.draws SET lease_until = now() - interval '1 second' WHERE draw_id = $1`, [id], cfg);
async function txTransfer(sig) {
  for (let i = 0; i < 15; i++) {
    const tx = await conn.getParsedTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (tx) {
      const ix = tx.transaction.message.instructions.find((x) => x.parsed?.type === 'transfer');
      return { lamports: BigInt(ix.parsed.info.lamports), to: ix.parsed.info.destination, fee: BigInt(tx.meta.fee), slot: tx.slot };
    }
    await sleep(1000);
  }
  throw new Error('tx not found');
}
let lowestPrizeBalance = null;
/** The prize wallet always holds at least the reserve plus the whole Christmas fund. */
async function checkFloor(label) {
  const [b, f] = [await bal(cfg.prizeWallet), await fund()];
  assert.ok(b >= RESERVE + f, `${label}: prize wallet ${b} >= reserve ${RESERVE} + fund ${f}`);
  if (lowestPrizeBalance === null || b < lowestPrizeBalance) lowestPrizeBalance = b;
  return b;
}

/**
 * Checks a finished draw against the rules with on-chain numbers. `before` and `fundBefore` were read before the
 * draw started. Returns what it verified.
 */
async function verifyDraw(id, label, before, fundBefore) {
  const d = await drawRow(id);
  assert.equal(d.status, 'done');
  assert.equal(d.prize_mint, null, 'SOL draw');
  const tiers = d.tiers;
  assert.deepEqual(tiers, tiersFor(id), 'tiers by the rules (no hourly)');
  assert.ok(!tiers.includes('hourly'));
  const pool = BigInt(d.pool_lamports);
  assert.equal(pool, before.prize - RESERVE - fundBefore, `${label}: pool = wallet balance - reserve - Christmas fund (nothing unpaid)`);
  assert.deepEqual([Number(d.ten_minute_pct), Number(d.christmas_fund_pct), Number(d.daily_pct)], [15, 5, 10], 'percentages stored on the draw');
  const ten = pctOf(pool, 15);
  const contrib = pctOf(pool, 5);
  assert.equal(ten, (pool * 15n) / 100n);
  assert.equal(contrib, (pool * 5n) / 100n);
  assert.equal(BigInt(d.christmas_contrib), contrib, `${label}: Christmas contribution = floor(5% pool)`);
  const expected = { tenMinute: ten };
  if (tiers.includes('daily')) expected.daily = ((pool - ten - contrib) * 10n) / 100n;
  if (tiers.includes('christmas')) expected.christmas = fundBefore + contrib;
  assert.equal(d.christmas_award === null ? null : BigInt(d.christmas_award), expected.christmas ?? null);

  const winners = Object.fromEntries((await q(`SELECT * FROM $S.winners WHERE draw_id = $1`, [id], cfg)).map((w) => [w.tier, w]));
  const pays = await payoutRows(id);
  assert.deepEqual(Object.keys(winners).sort(), [...tiers].sort());
  const gain = {};
  let fees = 0n;
  let sent = 0n;
  const sigs = {};
  for (const tier of tiers) {
    const w = winners[tier];
    assert.equal(w.winner, d.tickets[pickIndex(d.seed_blockhash, d.snapshot_hash, id, tier, d.ticket_count)], 'independent recomputation matches');
    assert.equal(BigInt(w.prize_lamports), expected[tier], `${label}: ${tier} prize`);
    const p = pays[tier];
    assert.equal(p.status, 'paid', `${tier} payout ${p.status} ${p.error ?? ''}`);
    assert.equal(BigInt(p.lamports), expected[tier]);
    assert.equal(p.mint, null);
    const t = await txTransfer(p.signature);
    assert.equal(t.lamports, expected[tier], `${label}: ${tier} on-chain transfer amount`);
    assert.equal(t.to, w.winner);
    gain[w.winner] = (gain[w.winner] ?? 0n) + expected[tier];
    fees += t.fee;
    sent += expected[tier];
    sigs[tier] = p.signature;
  }
  const after = await balances();
  for (const n of names) assert.equal(after[n] - before[n], gain[addr[n]] ?? 0n, `${label}: ${n} received exactly its prizes`);
  assert.equal(before.prize - after.prize, sent + fees, `${label}: prize wallet paid the prizes plus fees, nothing else`);
  const fundAfter = await fund();
  assert.equal(fundAfter, tiers.includes('christmas') ? 0n : fundBefore + contrib, `${label}: fund after the draw`);
  await checkFloor(label);
  return { d, pool, ten, contrib, expected, winners, pays, after, fundAfter, fees, sent, sigs, tiers };
}

async function drawAndVerify(id, label) {
  const before = await balances();
  const fundBefore = await fund();
  const r = await runDraw(cfg, { drawId: id, log: (m) => log(`  [${label}] ${m}`) });
  assert.notEqual(r.skipped, true);
  const v = await verifyDraw(id, label, before, fundBefore);
  const w = (t) => `${nameOf[v.winners[t].winner]} ${v.expected[t]}`;
  log(
    `${label} drawId=${id} (${new Date(id).toISOString()}) tiers=${v.tiers.join('+')} pool=${sol(v.pool)}\n` +
      `   tenMinute -> ${w('tenMinute')} = floor(15% pool) sig=${v.sigs.tenMinute}\n` +
      (v.expected.daily !== undefined ? `   daily     -> ${w('daily')} = floor(10% of ${v.pool - v.ten - v.contrib}) sig=${v.sigs.daily}\n` : '') +
      (v.expected.christmas !== undefined ? `   christmas -> ${w('christmas')} = fund ${fundBefore} + contribution ${v.contrib} sig=${v.sigs.christmas}\n` : '') +
      `   Christmas contribution ${v.contrib} = floor(5% pool); fund ${fundBefore} -> ${v.fundAfter}; prize wallet ${before.prize} -> ${v.after.prize} (fees ${v.fees})`,
  );
  return { ...v, before, fundBefore };
}

// ---------- fresh schema, settled balances ----------
await q(`DROP SCHEMA IF EXISTS "${cfg.schema}" CASCADE`, [], cfg);
await ensureSchema(cfg);
log(`schema ${cfg.schema} recreated`);
while ((await bal(cfg.prizeWallet, 'finalized')) !== (await bal(cfg.prizeWallet))) await sleep(1000);
const start = await balances();
log('balances before (lamports):', Object.fromEntries(Object.entries(start).map(([k, v]) => [k, v.toString()])));
assert.equal(await fund(), 0n, 'fund starts at 0');

// Draw ids (test override). Regular: consecutive 10-minute cutoffs in the recent past that are not midnight Manila.
const now = Date.now();
const base = cutoffFor(now);
const regular = [];
for (let k = 12; regular.length < 8 && k > 0; k--) {
  const id = base - k * MIN10;
  if (tiersFor(id).length === 1) regular.push(id);
}
let DAILY = nextDailyAt(now) - DAY; // the latest 00:00 Manila
if (tiersFor(DAILY).includes('christmas')) DAILY -= DAY;
const XMAS = Date.UTC(new Date(christmasAt(now)).getUTCFullYear() - 1, 11, 24, 16); // the last Dec 25 00:00 Manila
assert.deepEqual(tiersFor(DAILY), ['tenMinute', 'daily']);
assert.deepEqual(tiersFor(XMAS), ['tenMinute', 'daily', 'christmas']);
assert.equal(new Date(XMAS + 8 * 3_600_000).toISOString().slice(5, 16), '12-25T00:00', 'Christmas draw id is Dec 25 00:00 Manila');
assert.equal(new Date(DAILY + 8 * 3_600_000).toISOString().slice(11, 16), '00:00', 'daily draw id is 00:00 Manila');

// ---------- 1. Three consecutive 10-minute draws: 15% to the winner, 5% into the fund, next pool excludes it ----------
const t1 = await drawAndVerify(regular[0], 'T1');
assert.equal(t1.d.tickets.length, 5);
assert.deepEqual([...t1.d.tickets].sort(), [addr.h1, addr.h2, addr.h3, addr.h4, addr.h5].sort());
assert.ok(!t1.d.tickets.includes(addr.dust), 'dust excluded');
assert.equal(t1.d.snapshot_hash, sha256Hex(t1.d.tickets.join('\n')));
assert.ok(Number(t1.d.seed_slot) > Number(t1.d.snapshot_slot), 'seed block after snapshot');
const t2 = await drawAndVerify(regular[1], 'T2');
const t3 = await drawAndVerify(regular[2], 'T3');
assert.equal(t2.pool, t1.pool - t1.ten - t1.contrib - t1.fees, 'T2 pool = T1 pool - T1 prize - T1 contribution - fee');
assert.equal(t3.pool, t2.pool - t2.ten - t2.contrib - t2.fees, 'T3 pool = T2 pool - T2 prize - T2 contribution - fee');
assert.equal(t3.fundAfter, t1.contrib + t2.contrib + t3.contrib, 'fund = sum of the three contributions');
assert.equal(await computePool(cfg), t3.after.prize - RESERVE - t3.fundAfter, 'spendable pool excludes the fund');
log(`fund after 3 draws: ${sol(t3.fundAfter)} = ${t1.contrib} + ${t2.contrib} + ${t3.contrib}; spendable pool ${await computePool(cfg)}`);

// ---------- 2. Re-running a finished draw is skipped ----------
{
  const r = await runDraw(cfg, { drawId: regular[0] });
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'done');
  assert.deepEqual(await balances(), t3.after, 'no balance change on re-run');
  assert.equal(await fund(), t3.fundAfter, 'no fund change on re-run');
  log(`T1 re-run: skipped=${r.skipped} reason=${r.reason}; balances and fund unchanged`);
}

// ---------- 3. API fields ----------
const server = createHarness();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${server.address().port}`;
const getJson = async (path) => (await fetch(API + path)).json();
{
  const st = await getJson('/api/state');
  assert.equal(st.configured, true);
  assert.equal(st.christmasFundRaw, t3.fundAfter.toString());
  assert.equal(st.christmasFundLamports, Number(t3.fundAfter));
  assert.deepEqual(st.rules, { tenMinutePct: 15, christmasFundPct: 5, dailyPct: 10, hourlyEnabled: false });
  assert.equal(st.poolRaw, (t3.after.prize - RESERVE - t3.fundAfter).toString(), 'state pool excludes the fund');
  assert.equal(st.nextDailyAt, nextDailyAt(st.serverTime));
  assert.equal(st.christmasAt, christmasAt(st.serverTime));
  assert.ok(st.nextDailyAt > st.serverTime && st.nextDailyAt - st.serverTime <= DAY && new Date(st.nextDailyAt).getUTCHours() === 16);
  assert.equal(new Date(st.christmasAt).toISOString().slice(5), '12-24T16:00:00.000Z');
  assert.equal(st.lastDraw.prizeRaw, t3.ten.toString());
  const vf = await getJson(`/api/verify?drawId=${regular[0]}`);
  assert.equal(vf.poolRaw, t1.pool.toString());
  assert.equal(vf.christmasContribRaw, t1.contrib.toString());
  assert.equal(vf.christmasAwardRaw, null);
  assert.deepEqual(vf.rules, { tenMinutePct: 15, christmasFundPct: 5, dailyPct: 10 });
  assert.equal(vf.winners[0].prizeRaw, t1.ten.toString());
  log(`API /api/state: christmasFundRaw=${st.christmasFundRaw} christmasFundLamports=${st.christmasFundLamports} rules=${JSON.stringify(st.rules)} poolRaw=${st.poolRaw} nextDailyAt=${new Date(st.nextDailyAt).toISOString()} christmasAt=${new Date(st.christmasAt).toISOString()}`);
  log(`API /api/verify T1: poolRaw=${vf.poolRaw} christmasContribRaw=${vf.christmasContribRaw} rules=${JSON.stringify(vf.rules)}`);
}

// ---------- 4. Midnight-Manila draw: the daily winner gets 10% of the remainder ----------
const dd = await drawAndVerify(DAILY, 'DAILY');
assert.equal(dd.expected.daily, ((dd.pool - dd.ten - dd.contrib) * 10n) / 100n);
assert.notEqual(dd.expected.daily, (dd.pool * 10n) / 100n, '10% of the remainder, not of the whole pool');
assert.equal(dd.fundAfter, t3.fundAfter + dd.contrib);

// ---------- 5. Christmas draw: crash after the Christmas payout's signature is stored, resume pays once ----------
const beforeX = await balances();
const fundBeforeX = await fund();
const poolBeforeX = await computePool(cfg);
let crashedSig = null;
await assert.rejects(
  runDraw(cfg, {
    drawId: XMAS,
    log: (m) => log(`  [XMAS] ${m}`),
    hooks: {
      afterSignatureStored: async (p) => {
        if (p.tier !== 'christmas') return;
        crashedSig = p.signature;
        throw new SimulatedCrash();
      },
    },
  }),
  (e) => e.simulatedCrash === true,
);
{
  const d = await drawRow(XMAS);
  const pays = await payoutRows(XMAS);
  const award = BigInt(d.christmas_award);
  assert.equal(d.status, 'running');
  assert.equal(BigInt(d.pool_lamports), poolBeforeX, 'the Christmas draw uses the ordinary pool');
  assert.equal(award, fundBeforeX + pctOf(poolBeforeX, 5), 'award = whole fund including this draw\'s contribution');
  assert.equal(pays.christmas.status, 'sending');
  assert.equal(pays.christmas.signature, crashedSig);
  assert.equal(BigInt(pays.christmas.lamports), award);
  assert.equal((await conn.getSignatureStatuses([crashedSig], { searchTransactionHistory: true })).value[0], null, 'not broadcast yet');
  assert.equal(await fund(), 0n, 'the award left the fund when it was recorded');
  // the unsent award is still set aside: the spendable pool counts it as unpaid, never as prize money
  const unpaid = BigInt((await q(`SELECT COALESCE(SUM(lamports),0)::text s FROM $S.payouts WHERE status IN ('owed','sending','failed')`, [], cfg))[0].s);
  assert.ok(unpaid >= award);
  assert.equal(await computePool(cfg), (await bal(cfg.prizeWallet)) - RESERVE - unpaid, 'pool at the crash = balance - reserve - unpaid awards');
  const mid = await balances();
  const cw = nameOf[pays.christmas.winner];
  const others = Object.values(pays).filter((p) => p.tier !== 'christmas' && p.status === 'paid' && p.winner === pays.christmas.winner).reduce((s, p) => s + BigInt(p.lamports), 0n);
  assert.equal(mid[cw] - beforeX[cw], others, 'the Christmas winner has not been paid the fund yet');
  log(`XMAS crashed after storing the Christmas signature ${crashedSig}: payout sending, on-chain=null, award=${sol(award)}, fund now ${await fund()}, other payouts: ${Object.values(pays).map((p) => `${p.tier}=${p.status}`).join(' ')}`);
  const live = await runDraw(cfg, { drawId: XMAS });
  assert.equal(live.skipped, true);
  assert.equal(live.reason, 'in_progress');
  log(`XMAS concurrent run while the lease is live: skipped (${live.reason})`);
  await expireLease(XMAS);
  const r = await runDraw(cfg, { drawId: XMAS, log: (m) => log(`  [XMAS resume] ${m}`) });
  assert.equal(r.resumed, true);
  const d2 = await drawRow(XMAS);
  assert.equal(d2.snapshot_hash, d.snapshot_hash, 'snapshot reused');
  assert.equal(d2.pool_lamports, d.pool_lamports, 'pool reused');
  assert.equal(d2.christmas_contrib, d.christmas_contrib, 'contribution not recomputed');
  assert.equal(d2.christmas_award, d.christmas_award, 'award not recomputed');
  const paid = (await payoutRows(XMAS)).christmas;
  assert.equal(paid.status, 'paid');
  assert.equal(paid.signature, crashedSig, 'resume broadcast the stored transaction (same signature)');
  assert.equal(paid.attempts, 1);
}
const xx = await verifyDraw(XMAS, 'XMAS', beforeX, fundBeforeX);
{
  const cw = xx.winners.christmas.winner;
  log(
    `XMAS drawId=${XMAS} (${new Date(XMAS).toISOString()} = Dec 25 00:00 Manila) pool=${sol(xx.pool)}\n` +
      `   tenMinute -> ${nameOf[xx.winners.tenMinute.winner]} ${xx.expected.tenMinute}; daily -> ${nameOf[xx.winners.daily.winner]} ${xx.expected.daily}\n` +
      `   christmas -> ${nameOf[cw]} ${sol(xx.expected.christmas)} = fund ${fundBeforeX} + contribution ${xx.contrib}, sig=${xx.sigs.christmas} attempts=1 (paid once)\n` +
      `   ${nameOf[cw]} balance ${beforeX[nameOf[cw]]} -> ${xx.after[nameOf[cw]]}; fund ${fundBeforeX} -> ${xx.fundAfter}; prize wallet ${beforeX.prize} -> ${xx.after.prize}`,
  );
  assert.equal(xx.fundAfter, 0n, 'the fund restarts at 0');
  // regular pool unaffected: after the draw it is the old pool minus this draw's own prizes, contribution and fees
  const poolAfterX = await computePool(cfg);
  assert.equal(poolAfterX, poolBeforeX - xx.ten - xx.expected.daily - xx.contrib - xx.fees, 'the Christmas payout took nothing from the regular pool');
  assert.equal(poolAfterX, xx.after.prize - RESERVE);
  log(`regular pool: ${poolBeforeX} before -> ${poolAfterX} after = before - tenMinute ${xx.ten} - daily ${xx.expected.daily} - contribution ${xx.contrib} - fees ${xx.fees}`);
  const again = await runDraw(cfg, { drawId: XMAS });
  assert.equal(again.skipped, true);
  assert.deepEqual(await balances(), xx.after, 'no second payment on re-run');
  const vf = await getJson(`/api/verify?drawId=${XMAS}`);
  assert.equal(vf.christmasAwardRaw, xx.expected.christmas.toString());
  assert.equal(vf.christmasContribRaw, xx.contrib.toString());
  assert.equal(vf.winners[0].tier, 'christmas');
  assert.equal(vf.winners[0].prizeRaw, xx.expected.christmas.toString());
  log(`XMAS re-run: skipped (${again.reason}); /api/verify christmasAwardRaw=${vf.christmasAwardRaw}`);
}

// ---------- 6. The next draw starts the next year's fund from 0 ----------
const t4 = await drawAndVerify(regular[3], 'T4');
assert.equal(t4.fundBefore, 0n);
assert.equal(t4.pool, xx.after.prize - RESERVE, 'pool after Christmas = balance - reserve (fund is 0)');
assert.equal(t4.fundAfter, t4.contrib, 'the new fund holds only the new contribution');

// ---------- 7. (optional) crash, let the blockhash expire, resume re-signs ----------
if (withExpiry) {
  const C = regular[4];
  const beforeC = await balances();
  const fundC = await fund();
  let sig1 = null;
  await assert.rejects(
    runDraw(cfg, { drawId: C, hooks: { afterSignatureStored: async (p) => { sig1 = p.signature; throw new SimulatedCrash(); } } }),
    (e) => e.simulatedCrash === true,
  );
  const pc1 = (await payoutRows(C)).tenMinute;
  const lvbh = Number(pc1.last_valid_block_height);
  log(`EXPIRY crashed with ${sig1}; waiting for finalized block height > ${lvbh} ...`);
  while ((await conn.getBlockHeight('finalized')) <= lvbh) await sleep(3000);
  await expireLease(C);
  await runDraw(cfg, { drawId: C, log: (m) => log(`  [EXPIRY resume] ${m}`) });
  const pc = (await payoutRows(C)).tenMinute;
  assert.notEqual(pc.signature, sig1, 'expired tx was re-signed');
  assert.equal(pc.attempts, 2);
  assert.equal((await conn.getSignatureStatuses([sig1], { searchTransactionHistory: true })).value[0], null, 'old signature never landed');
  await verifyDraw(C, 'EXPIRY', beforeC, fundC);
  log(`EXPIRY re-signed: old=${sig1} (never landed) new=${pc.signature} attempts=${pc.attempts} prize=${pc.lamports}`);
}

// ---------- 8. (optional) one draw paid in an SPL token: the fund is kept per asset ----------
if (tokenMint) {
  const tcfg = loadConfig({ ...process.env, PRIZE_TOKEN_MINT: tokenMint, PRIZE_TOKEN_SYMBOL: 'ANT' });
  const asset = await getPrizeAsset(tcfg);
  const mintPk = new PublicKey(tokenMint);
  const tok = async (owner) =>
    (await conn.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: mintPk }, 'confirmed')).value.reduce(
      (s, x) => s + BigInt(x.account.data.parsed.info.tokenAmount.amount), 0n);
  const K = regular[5];
  const solFund = await fund();
  const solBefore = await balances();
  assert.equal(await christmasFund(tcfg, asset), 0n, 'no token fund yet (the SOL fund is another asset)');
  const tokPool = await computePool(tcfg);
  const tokBefore = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await tok(addr[n])])));
  const prizeTokBefore = await tok(cfg.prizeWallet);
  await runDraw(tcfg, { drawId: K, log: (m) => log(`  [TOKEN] ${m}`) });
  const d = await drawRow(K);
  const p = (await payoutRows(K)).tenMinute;
  assert.equal(d.prize_mint, tokenMint);
  assert.equal(BigInt(d.pool_lamports), tokPool);
  assert.equal(BigInt(p.lamports), pctOf(tokPool, 15), 'token prize = floor(15% token pool)');
  assert.equal(p.status, 'paid', `${p.status} ${p.error ?? ''}`);
  assert.equal(p.mint, tokenMint);
  assert.equal(BigInt(d.christmas_contrib), pctOf(tokPool, 5), 'contribution in token base units');
  const wn = nameOf[p.winner];
  assert.equal((await tok(p.winner)) - tokBefore[wn], pctOf(tokPool, 15), 'winner received exactly the token prize');
  assert.equal(prizeTokBefore - (await tok(cfg.prizeWallet)), pctOf(tokPool, 15), 'only the prize left the wallet; the contribution stays');
  assert.equal(await christmasFund(tcfg, asset), pctOf(tokPool, 5), 'token fund = this draw\'s contribution');
  assert.equal(await fund(), solFund, 'the SOL fund is untouched by a token draw');
  assert.equal(await computePool(tcfg), tokPool - pctOf(tokPool, 15) - pctOf(tokPool, 5), 'next token pool excludes the token fund');
  const solAfter = await balances();
  assert.equal(await computePool(cfg), solAfter.prize - RESERVE - solFund, 'SOL pool still excludes only the SOL fund');
  for (const n of names) assert.equal(solAfter[n], solBefore[n], 'no SOL prize in a token draw');
  log(
    `TOKEN drawId=${K} mint=${tokenMint} (${asset.symbol}, ${asset.decimals} decimals) pool=${tokPool} winner=${wn} prize=${p.lamports} = floor(15%) sig=${p.signature}\n` +
      `   token contribution ${d.christmas_contrib} = floor(5%); ${asset.symbol} fund 0 -> ${await christmasFund(tcfg, asset)}; SOL fund stays ${solFund}; next token pool ${await computePool(tcfg)}`,
  );
  await checkFloor('TOKEN');
}
await new Promise((r) => server.close(r));

// ---------- 9. Payouts switched off: a Christmas award is recorded as owed and still leaves the fund ----------
{
  const off = { ...cfg, payoutsEnabled: false };
  const X2 = XMAS - 365 * DAY; // an earlier Dec 25 00:00 Manila (draw ids are independent of each other)
  assert.deepEqual(tiersFor(X2), ['tenMinute', 'daily', 'christmas']);
  const before = await balances();
  const fundBefore = await fund();
  assert.ok(fundBefore > 0n);
  const poolBefore = await computePool(cfg);
  await runDraw(off, { drawId: X2, log: (m) => log(`  [OWED] ${m}`) });
  const d = await drawRow(X2);
  const pays = await payoutRows(X2);
  const contrib = pctOf(poolBefore, 5);
  const award = fundBefore + contrib;
  assert.equal(d.status, 'done');
  assert.equal(BigInt(d.pool_lamports), poolBefore);
  assert.equal(BigInt(d.christmas_award), award);
  assert.deepEqual(Object.values(pays).map((p) => p.status).sort(), ['owed', 'owed', 'owed']);
  assert.equal(BigInt(pays.christmas.lamports), award);
  assert.equal(pays.christmas.signature, null);
  assert.deepEqual(await balances(), before, 'nothing was sent');
  assert.equal(await fund(), 0n, 'the owed award left the fund');
  const owed = Object.values(pays).reduce((s, p) => s + BigInt(p.lamports), 0n);
  assert.equal(owed, pctOf(poolBefore, 15) + ((poolBefore - pctOf(poolBefore, 15) - contrib) * 10n) / 100n + award);
  assert.equal(await computePool(cfg), before.prize - RESERVE - owed, 'owed awards stay set aside: not in the pool, not in the fund');
  assert.equal(await computePool(cfg), poolBefore - pctOf(poolBefore, 15) - ((poolBefore - pctOf(poolBefore, 15) - contrib) * 10n) / 100n - contrib, 'regular pool unaffected by the owed Christmas award');
  await checkFloor('OWED');
  log(`OWED drawId=${X2} payouts off: christmas=${pays.christmas.status} ${award} (fund ${fundBefore} + contribution ${contrib}), tenMinute=${pays.tenMinute.status} ${pays.tenMinute.lamports}, daily=${pays.daily.status} ${pays.daily.lamports}; nothing sent; fund -> ${await fund()}; pool ${poolBefore} -> ${await computePool(cfg)}`);
}

// ---------- totals ----------
const end = await balances();
const paidSum = BigInt((await q(`SELECT COALESCE(SUM(lamports),0)::text s FROM $S.payouts WHERE status = 'paid' AND mint IS NULL`, [], cfg))[0].s);
const holderGain = names.reduce((s, k) => s + (end[k] - start[k]), 0n);
assert.equal(holderGain, paidSum, 'holders gained exactly the sum of paid SOL prizes');
assert.ok(lowestPrizeBalance >= RESERVE, 'the prize wallet never dropped below the reserve');
log(`totals: paid ${sol(paidSum)} in SOL prizes = holders' gain ${holderGain}; prize wallet ${start.prize} -> ${end.prize}; lowest balance seen ${sol(lowestPrizeBalance)} vs reserve ${RESERVE}; SOL fund now ${await fund()}`);
if (!args.includes('--keep-schema')) {
  await q(`DROP SCHEMA IF EXISTS "${cfg.schema}" CASCADE`, [], cfg);
  log(`schema ${cfg.schema} dropped`);
}
log('E2E PASS');
