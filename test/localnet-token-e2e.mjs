// End-to-end TOKEN-PRIZE draw test against a LOCAL solana-test-validator and a throwaway DB schema.
// Not part of `npm test`. Run:
//   SOLANA_RPC_URL=http://127.0.0.1:8899 SOLANA_NETWORK=localnet TOKEN_MINT=<raffle mint> MIN_TOKENS=10 \
//   PRIZE_TOKEN_MINT=<prize token mint> DB_SCHEMA=raffle_test_token PAYOUTS_ENABLED=true \
//   PRIZE_WALLET_SECRET="$(cat ../devnet/prize.json)" \
//   node --env-file=.env.local test/localnet-token-e2e.mjs [--keys-dir ../devnet]
// It DROPS and recreates the DB_SCHEMA (must start with "raffle_test"); drop it afterwards.
// Rerunnable: it first returns the holders' test prize tokens to the prize wallet and closes their token accounts.
// It temporarily moves most of the prize wallet's SOL to payer.json (and back) for the low-SOL check.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createAccount, createAssociatedTokenAccount, createBurnCheckedInstruction, createCloseAccountInstruction, createInitializeMintInstruction,
  createTransferCheckedInstruction, createInitializeTransferFeeConfigInstruction,
  createMint, ExtensionType, freezeAccount, getAssociatedTokenAddressSync, getMintLen, mintTo, TOKEN_2022_PROGRAM_ID,
} from '@solana/spl-token';
import { Keypair, PublicKey, sendAndConfirmTransaction, SystemProgram, Transaction } from '@solana/web3.js';
import { loadConfig } from '../lib/config.js';
import { ensureSchema, q } from '../lib/db.js';
import { christmasFund, computePool, runDraw } from '../lib/draw.js';
import { cutoffFor, pctOf } from '../lib/fair.js';
import { LOW_SOL_ERROR, retryPendingPayouts, SimulatedCrash } from '../lib/payouts.js';
import { minPayoutFor, getPrizeAsset } from '../lib/prize.js';
import { connection, getMintInfo, getTokenPoolBalance } from '../lib/solana.js';
import { createHarness } from './http-harness.mjs';

const args = process.argv.slice(2);
const keysDir = args.includes('--keys-dir') ? args[args.indexOf('--keys-dir') + 1] : '../devnet';

const cfg = loadConfig();
assert.equal(cfg.network, 'localnet', 'refusing: SOLANA_NETWORK must be localnet');
assert.match(cfg.rpcUrl, /^http:\/\/(127\.0\.0\.1|localhost):\d+/, 'refusing: RPC must be local');
assert.match(cfg.schema, /^raffle_test/, 'refusing: DB_SCHEMA must start with raffle_test');
assert.ok(cfg.payoutsEnabled, 'PAYOUTS_ENABLED=true and PRIZE_WALLET_SECRET required');
assert.ok(cfg.prize.tokenMint, 'PRIZE_TOKEN_MINT required');

const conn = connection(cfg);
const kp = (n) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(keysDir, `${n}.json`), 'utf8'))));
const names = ['h1', 'h2', 'h3', 'h4', 'h5', 'dust'];
const addr = Object.fromEntries(names.map((n) => [n, kp(n).publicKey.toBase58()]));
const nameOf = Object.fromEntries(Object.entries(addr).map(([k, v]) => [v, k]));
const payer = kp('payer');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...m) => console.log(...m);
const MINT = cfg.prize.tokenMint;
const mintPk = new PublicKey(MINT);
const info = await getMintInfo(cfg, MINT);
const ata = (owner) => getAssociatedTokenAddressSync(mintPk, new PublicKey(owner), false, info.programId);
log(`prize token ${MINT} program=${info.program} decimals=${info.decimals} ataSize=${info.ataSize}`);

const sol = async (a) => BigInt(await conn.getBalance(new PublicKey(a), 'confirmed'));
async function tok(owner) {
  const r = await conn.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: mintPk }, 'confirmed');
  return r.value.reduce((s, x) => s + BigInt(x.account.data.parsed.info.tokenAmount.amount), 0n);
}
/** Balance of ONE token account (0 when it does not exist). */
async function tokAcc(pk) {
  const r = await conn.getParsedAccountInfo(pk, 'confirmed');
  return r.value ? BigInt(r.value.data.parsed.info.tokenAmount.amount) : 0n;
}
let auxAccount = null; // second, non-associated token account of the prize wallet (set in setup)
async function snap() {
  // prizeTok = the prize wallet's ASSOCIATED token account only (what payouts spend and the pool counts)
  const out = { prizeTok: await tokAcc(ata(cfg.prizeWallet)), prizeSol: await sol(cfg.prizeWallet) };
  if (auxAccount) out.prizeAux = await tokAcc(auxAccount);
  for (const n of names) out[n] = await tok(addr[n]);
  return out;
}
const fmt = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.toString()]));
const payoutRow = async (id) => (await q(`SELECT * FROM $S.payouts WHERE draw_id = $1 AND tier = 'tenMinute'`, [id], cfg))[0];
const drawRow = async (id) => (await q(`SELECT * FROM $S.draws WHERE draw_id = $1`, [id], cfg))[0];
// Rules under test: 15% to the 10-minute winner, 5% of the same pool into the Christmas fund (kept in the wallet).
const TEN = cfg.rules.tenMinutePct;
const FUND = cfg.rules.christmasFundPct;
const fundNow = async () => christmasFund(cfg, await getPrizeAsset(cfg));
const unpaid = async () =>
  BigInt((await q(`SELECT COALESCE(SUM(lamports),0)::text s FROM $S.payouts WHERE status IN ('owed','sending','failed') AND mint = $1`, [MINT], cfg))[0].s);

async function txInfo(sig) {
  for (let i = 0; i < 20; i++) {
    const tx = await conn.getParsedTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (tx) {
      const ixs = tx.transaction.message.instructions;
      const t = ixs.find((x) => x.parsed?.type === 'transferChecked');
      const c = ixs.find((x) => x.program === 'spl-associated-token-account');
      return {
        amount: BigInt(t.parsed.info.tokenAmount.amount),
        dest: t.parsed.info.destination,
        source: t.parsed.info.source,
        ataIx: c?.parsed?.type ?? null,
        fee: BigInt(tx.meta.fee),
        slot: tx.slot,
        err: tx.meta.err,
        programs: ixs.map((x) => x.programId.toBase58()),
      };
    }
    await sleep(1000);
  }
  throw new Error('tx not found');
}

async function moveSol(from, to, lamports) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports }));
  return sendAndConfirmTransaction(conn, tx, [from], { commitment: 'confirmed' });
}

/** Normal paid draw: asserts pool, prize, ATA, balances. Returns details. */
async function checkPaidDraw(id, label, { expectNewAta = null } = {}) {
  const before = await snap();
  const owedBefore = await unpaid();
  const fundBefore = await fundNow();
  const r = await runDraw(cfg, { drawId: id, log: (m) => log(`  [${label}] ${m}`) });
  const d = await drawRow(id);
  assert.equal(d.prize_mint, MINT, 'asset recorded on draw');
  assert.equal(d.prize_symbol, cfg.prize.symbol);
  assert.equal(Number(d.prize_decimals), info.decimals);
  assert.equal(d.ticket_count, 5);
  const pool = BigInt(d.pool_lamports);
  assert.equal(pool, before.prizeTok - owedBefore - fundBefore, 'pool = prize wallet token balance - reserve(0) - unpaid - Christmas fund');
  const prize = pctOf(pool, TEN);
  assert.equal(BigInt(d.christmas_contrib), pctOf(pool, FUND), 'Christmas contribution = floor(5% pool), in the prize token');
  assert.equal(await fundNow(), fundBefore + pctOf(pool, FUND), 'fund grew by exactly the contribution');
  const p = await payoutRow(id);
  assert.equal(p.mint, MINT, 'payout stores its mint');
  assert.equal(BigInt(p.lamports), prize);
  assert.equal(p.status, 'paid', `payout status ${p.status} ${p.error ?? ''}`);
  assert.equal(r.winners[0].prizeSymbol, cfg.prize.symbol);
  const wn = nameOf[p.winner];
  const t = await txInfo(p.signature);
  assert.equal(t.err, null);
  assert.equal(t.amount, prize, 'transferChecked amount = floor(15% pool)');
  assert.equal(t.dest, ata(p.winner).toBase58(), 'sent to winner ATA');
  assert.equal(t.source, ata(cfg.prizeWallet).toBase58(), 'sent from prize ATA');
  assert.equal(t.ataIx, 'createIdempotent', 'one tx with createIdempotent + transferChecked');
  const after = await snap();
  assert.equal(after[wn] - before[wn], prize, 'winner received exactly the prize');
  assert.equal(before.prizeTok - after.prizeTok, prize, 'prize wallet token dropped by exactly the prize');
  const solSpent = before.prizeSol - after.prizeSol;
  const rent = BigInt(await conn.getMinimumBalanceForRentExemption(info.ataSize));
  const createdAta = before[wn] === 0n && (await conn.getAccountInfo(ata(p.winner))) !== null && solSpent === t.fee + rent;
  if (expectNewAta === true) assert.equal(solSpent, t.fee + rent, 'SOL spent = fee + ATA rent (ATA created)');
  if (expectNewAta === false) assert.equal(solSpent, t.fee, 'SOL spent = fee only (existing ATA reused)');
  log(
    `${label} drawId=${id} winner=${wn} pool=${pool} prize=${prize} sig=${p.signature} slot=${t.slot} fee=${t.fee} ` +
      `solSpent=${solSpent} ataCreated=${createdAta} winnerTok ${before[wn]}->${after[wn]} prizeTok ${before.prizeTok}->${after.prizeTok}`,
  );
  return { pool, prize, winner: p.winner, wn, sig: p.signature, before, after };
}

// ---------- setup ----------
await q(`DROP SCHEMA IF EXISTS "${cfg.schema}" CASCADE`, [], cfg);
await ensureSchema(cfg);
log(`schema ${cfg.schema} recreated`);
const base = cutoffFor(Date.now());
const ids = [];
for (let k = 1; ids.length < 15; k++) {
  const id = base - k * 600000;
  if (new Date(id).getUTCMinutes() !== 0) ids.push(id);
}

// ---------- Reset from earlier runs: holders send their prize tokens back and close their ATAs ----------
{
  let lastSig = null;
  for (const n of names) {
    const holder = kp(n);
    const hAta = ata(addr[n]);
    if ((await conn.getAccountInfo(hAta, 'confirmed')) === null) continue;
    const bal = await tokAcc(hAta);
    const tx = new Transaction();
    if (bal > 0n) tx.add(createTransferCheckedInstruction(hAta, mintPk, ata(cfg.prizeWallet), holder.publicKey, bal, info.decimals, [], info.programId));
    tx.add(createCloseAccountInstruction(hAta, payer.publicKey, holder.publicKey, [], info.programId));
    lastSig = await sendAndConfirmTransaction(conn, tx, [payer, holder], { commitment: 'confirmed' });
    log(`reset: ${n} returned ${bal} and closed its ATA`);
  }
  if (lastSig) {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    await conn.confirmTransaction({ signature: lastSig, blockhash, lastValidBlockHeight }, 'finalized');
  }
}

// ---------- Pool reads the ATA only: tokens in a second, non-ATA account are ignored ----------
const AUX_AMOUNT = 500_000n * 10n ** BigInt(info.decimals);
{
  const ataBal = await tokAcc(ata(cfg.prizeWallet));
  const poolBefore = await computePool(cfg);
  assert.equal(poolBefore, ataBal - (await unpaid()), 'pool = ATA balance (reserve 0, nothing unpaid)');
  // an explicit keypair makes a plain token account (not the associated one) owned by the prize wallet
  auxAccount = await createAccount(conn, payer, mintPk, new PublicKey(cfg.prizeWallet), Keypair.generate(), { commitment: 'confirmed' }, info.programId);
  assert.notEqual(auxAccount.toBase58(), ata(cfg.prizeWallet).toBase58());
  const mintSig = await mintTo(conn, payer, mintPk, auxAccount, payer, AUX_AMOUNT, [], { commitment: 'finalized', preflightCommitment: 'confirmed' }, info.programId);
  assert.equal(await tokAcc(auxAccount), AUX_AMOUNT);
  const allAccounts = await tok(cfg.prizeWallet);
  assert.ok(allAccounts >= ataBal + AUX_AMOUNT, 'the wallet now holds more of the mint than its ATA');
  const poolAfter = await computePool(cfg);
  assert.equal(await getTokenPoolBalance(cfg, cfg.prizeWallet, MINT), ataBal, 'token pool balance = ATA balance only');
  assert.equal(poolAfter, poolBefore, 'pool unchanged by tokens in a non-ATA account');
  log(`NON-ATA: aux account ${auxAccount.toBase58()} holds ${AUX_AMOUNT} (mint tx ${mintSig}, finalized); ATA=${ataBal} allAccounts=${allAccounts} pool ${poolBefore} -> ${poolAfter} (unchanged)`);
}

// ---------- Missing / frozen ATA count as 0 (throwaway mint with a freeze authority) ----------
{
  const m2 = await createMint(conn, payer, payer.publicKey, payer.publicKey, 9, Keypair.generate(), { commitment: 'confirmed' });
  assert.equal(await getTokenPoolBalance(cfg, cfg.prizeWallet, m2.toBase58()), 0n, 'missing ATA -> 0');
  const ata2 = await createAssociatedTokenAccount(conn, payer, m2, new PublicKey(cfg.prizeWallet), { commitment: 'confirmed' });
  await mintTo(conn, payer, m2, ata2, payer, 100n, [], { commitment: 'finalized', preflightCommitment: 'confirmed' });
  const healthy = await getTokenPoolBalance(cfg, cfg.prizeWallet, m2.toBase58());
  assert.equal(healthy, 100n, 'healthy ATA counted');
  await freezeAccount(conn, payer, ata2, m2, payer, [], { commitment: 'confirmed' });
  const frozen = await getTokenPoolBalance(cfg, cfg.prizeWallet, m2.toBase58());
  assert.equal(frozen, 0n, 'frozen ATA -> 0');
  log(`MISSING/FROZEN: throwaway mint ${m2.toBase58()} missing ATA=0, healthy ATA=${healthy}, frozen ATA=${frozen}`);
}

const start = await snap();
log('start balances:', fmt(start));
for (const n of ['h1', 'h2', 'h3', 'h4', 'h5']) {
  assert.equal(await conn.getAccountInfo(ata(addr[n])), null, `${n} has no ATA yet`);
}
const winnersSeen = new Map();

// ---------- Draw 1: ATA created + paid ----------
const A = ids.shift();
const a = await checkPaidDraw(A, 'D1', { expectNewAta: true });
winnersSeen.set(a.winner, 1);

// ---------- Re-run D1: skipped ----------
const ra2 = await runDraw(cfg, { drawId: A });
assert.equal(ra2.skipped, true);
assert.equal(ra2.reason, 'done');
assert.deepEqual(await snap(), a.after, 'no balance change on re-run');
log(`D1 re-run: skipped=${ra2.skipped} reason=${ra2.reason}; balances unchanged`);

// ---------- Draw 2: crash after signature stored, resume pays once ----------
const B = ids.shift();
const midB0 = await snap();
const fundB0 = await fundNow();
let crashedSig = null;
await assert.rejects(
  runDraw(cfg, { drawId: B, hooks: { afterSignatureStored: async (p) => { crashedSig = p.signature; throw new SimulatedCrash(); } } }),
  (e) => e.simulatedCrash === true,
);
const pbCrash = await payoutRow(B);
assert.equal(pbCrash.status, 'sending');
assert.equal(pbCrash.signature, crashedSig);
assert.equal(pbCrash.mint, MINT);
assert.equal((await conn.getSignatureStatuses([crashedSig], { searchTransactionHistory: true })).value[0], null, 'not broadcast');
assert.deepEqual(await snap(), midB0, 'nothing moved at crash');
const prizeB = BigInt(pbCrash.lamports);
assert.equal(prizeB, pctOf(midB0.prizeTok - fundB0, TEN), 'D2 pool reflects D1 payout and excludes the fund');
const rbLive = await runDraw(cfg, { drawId: B });
assert.equal(rbLive.reason, 'in_progress');
await q(`UPDATE $S.draws SET lease_until = now() - interval '1 second' WHERE draw_id = $1`, [B], cfg);
const rb = await runDraw(cfg, { drawId: B, log: (m) => log(`  [D2 resume] ${m}`) });
assert.equal(rb.resumed, true);
const pb = await payoutRow(B);
assert.equal(pb.status, 'paid');
assert.equal(pb.signature, crashedSig, 'resume broadcast the stored tx');
assert.equal(pb.attempts, 1);
const afterB = await snap();
const wnB = nameOf[pb.winner];
assert.equal(afterB[wnB] - midB0[wnB], prizeB, 'paid exactly once');
assert.equal(midB0.prizeTok - afterB.prizeTok, prizeB);
assert.equal((await runDraw(cfg, { drawId: B })).skipped, true);
assert.deepEqual(await snap(), afterB);
const tB = await txInfo(pb.signature);
log(`D2 crash+resume: sig=${pb.signature} attempts=${pb.attempts} winner=${wnB} prize=${prizeB} winnerTok ${midB0[wnB]}->${afterB[wnB]} ataIx=${tB.ataIx}`);
winnersSeen.set(pb.winner, (winnersSeen.get(pb.winner) ?? 0) + 1);

// ---------- Draw 3 (+ more until some wallet wins a second time on an existing ATA) ----------
let repeatChecked = winnersSeen.get(pb.winner) === 2;
if (repeatChecked) log(`D2 winner ${wnB} won twice; existing ATA reused (SOL check done via D3+ too)`);
let n = 3;
let repeatInfo = null;
do {
  const id = ids.shift();
  const before = await snap();
  const winnerHasAta = async (w) => (await conn.getAccountInfo(ata(w))) !== null;
  const r = await checkPaidDraw(id, `D${n}`);
  const existed = before[r.wn] > 0n;
  if (existed) {
    // existing ATA: SOL spent must be fee only
    const t = await txInfo(r.sig);
    assert.equal(before.prizeSol - r.after.prizeSol, t.fee, 'existing ATA: no rent charged, no failure');
    repeatChecked = true;
    repeatInfo = `D${n} winner ${r.wn} already had an ATA (balance ${before[r.wn]}); paid ok, SOL spent = fee ${t.fee} only`;
  } else {
    assert.ok(await winnerHasAta(r.winner));
  }
  winnersSeen.set(r.winner, (winnersSeen.get(r.winner) ?? 0) + 1);
  n++;
} while (!repeatChecked && ids.length > 4);
assert.ok(repeatChecked, 'saw a repeat winner on an existing ATA');
log(repeatInfo ?? 'repeat winner covered in D2');

// ---------- Low-SOL guard ----------
const solBefore = await sol(cfg.prizeWallet);
const keep = 30_000_000n; // 0.03 SOL < 0.05 reserve
const moved = solBefore - keep - 5000n;
const sigOut = await moveSol(cfg.keypair, payer.publicKey, moved);
const solLow = await sol(cfg.prizeWallet);
log(`low-SOL: moved ${moved} lamports prize->payer (${sigOut}); prize SOL ${solBefore} -> ${solLow}`);
assert.ok(solLow < cfg.prize.solFeeReserveLamports);
const L = ids.shift();
const beforeL = await snap();
const fundL = await fundNow();
const rl = await runDraw(cfg, { drawId: L, log: (m) => log(`  [LOW] ${m}`) });
const pl = await payoutRow(L);
assert.equal(pl.status, 'failed');
assert.equal(pl.error, LOW_SOL_ERROR);
assert.equal(pl.signature, null, 'nothing signed');
assert.equal(pl.attempts, 0, 'attempt not consumed');
assert.equal(rl.status, 'done');
const afterL = await snap();
assert.deepEqual(afterL, beforeL, 'NO token or SOL moved');
log(`LOW drawId=${L} payout status=${pl.status} error="${pl.error}" signature=${pl.signature} attempts=${pl.attempts}; balances unchanged ${JSON.stringify(fmt(afterL))}`);

// a later draw must count the failed (unpaid) award out of the pool -- checked by checkPaidDraw via unpaid()
const sigBack = await moveSol(payer, new PublicKey(cfg.prizeWallet), moved);
const solRestored = await sol(cfg.prizeWallet);
log(`restored ${moved} lamports payer->prize (${sigBack}); prize SOL ${solLow} -> ${solRestored}`);
await q(`UPDATE $S.payouts SET updated_at = now() - interval '3 minutes' WHERE draw_id = $1`, [L], cfg);
const beforeR = await snap();
const retried = await retryPendingPayouts(cfg);
assert.equal(retried.length, 1);
const pr = await payoutRow(L);
assert.equal(pr.status, 'paid');
assert.equal(pr.attempts, 1);
const afterR = await snap();
const wnL = nameOf[pr.winner];
assert.equal(afterR[wnL] - beforeR[wnL], BigInt(pr.lamports), 'retry paid exactly once');
assert.equal(beforeR.prizeTok - afterR.prizeTok, BigInt(pr.lamports));
assert.equal(BigInt(pr.lamports), pctOf(beforeL.prizeTok - fundL, TEN));
const tR = await txInfo(pr.signature);
log(`LOW retry: paid sig=${pr.signature} amount=${pr.lamports} winner=${wnL} winnerTok ${beforeR[wnL]}->${afterR[wnL]} ataIx=${tR.ataIx} fee=${tR.fee}`);
await q(`UPDATE $S.payouts SET updated_at = now() - interval '3 minutes' WHERE draw_id = $1`, [L], cfg);
assert.equal((await retryPendingPayouts(cfg)).length, 0, 'paid row is not retried');
assert.deepEqual(await snap(), afterR);
log('LOW second retry: nothing claimed; balances unchanged');

// ---------- PRIZE_TOKEN_MIN: an award below the minimum is 'none', nothing moves, it carries over ----------
{
  const asset = await getPrizeAsset(cfg);
  assert.equal(minPayoutFor(asset, cfg), 10n ** BigInt(info.decimals), 'default minimum = 1 whole token');
  const hiCfg = { ...cfg, prize: { ...cfg.prize, tokenMinUi: '900000000' } }; // above any 15% award here
  const M = ids.shift();
  const beforeM = await snap();
  const poolM = await computePool(cfg);
  await runDraw(hiCfg, { drawId: M, log: (m) => log(`  [MIN] ${m}`) });
  const pm = await payoutRow(M);
  assert.equal(pm.status, 'none');
  assert.equal(pm.signature, null);
  assert.equal(BigInt(pm.lamports), pctOf(poolM, TEN));
  assert.ok(BigInt(pm.lamports) < minPayoutFor(asset, hiCfg));
  assert.deepEqual(await snap(), beforeM, 'nothing moved');
  assert.equal(await computePool(cfg), poolM - pctOf(poolM, FUND), "a 'none' award stays in the pool; only the Christmas contribution left it");
  log(`MIN drawId=${M} award=${pm.lamports} < min ${minPayoutFor(asset, hiCfg)} -> status=${pm.status}, signature=${pm.signature}; pool ${poolM} -> ${poolM - pctOf(poolM, FUND)} (5% to the fund)`);
}

// ---------- API: exact decimal-string fields next to the numeric ones ----------
const server = createHarness();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${server.address().port}`;
const getJson = async (path) => (await fetch(API + path)).json();
{
  const st = await getJson('/api/state');
  const expPool = await computePool(cfg);
  assert.equal(st.prizeError, null);
  assert.equal(st.prize.mint, MINT);
  assert.equal(st.poolRaw, expPool.toString());
  assert.equal(st.poolLamports, Number(expPool));
  assert.equal(st.reserveRaw, '0');
  const expFund = await fundNow();
  assert.ok(expFund > 0n);
  assert.equal(st.christmasFundRaw, expFund.toString(), 'state shows the fund in the prize token');
  assert.equal(st.christmasFundLamports, Number(expFund));
  assert.deepEqual(st.rules, { tenMinutePct: 15, christmasFundPct: 5, dailyPct: 10, hourlyEnabled: false });
  assert.equal(expPool, (await tokAcc(ata(cfg.prizeWallet))) - (await unpaid()) - expFund, 'pool excludes the fund');
  assert.equal(st.minPayoutRaw, (10n ** BigInt(info.decimals)).toString());
  const sums = (await q(
    `SELECT COALESCE(SUM(lamports) FILTER (WHERE status='paid'),0)::text paid,
            COALESCE(SUM(lamports) FILTER (WHERE status IN ('owed','sending','failed')),0)::text owed FROM $S.payouts WHERE mint = $1`, [MINT], cfg))[0];
  assert.equal(st.totals.paidRaw, sums.paid);
  assert.equal(st.totals.owedRaw, sums.owed);
  assert.equal(st.totals.paidLamports, Number(sums.paid));
  const lastW = (await q(`SELECT w.draw_id, w.prize_lamports::text p FROM $S.winners w JOIN $S.draws d ON d.draw_id = w.draw_id
                          WHERE d.status='done' AND w.tier='tenMinute' ORDER BY w.draw_id DESC LIMIT 1`, [], cfg))[0];
  assert.equal(st.lastDraw.prizeRaw, lastW.p);
  assert.equal(typeof st.lastDraw.prizeRaw, 'string');
  const wl = await getJson('/api/winners?limit=50');
  assert.ok(wl.items.length >= 4);
  for (const it of wl.items) {
    const row = (await q(`SELECT prize_lamports::text p FROM $S.winners WHERE draw_id = $1 AND tier = $2`, [it.drawId, it.tier], cfg))[0];
    assert.equal(it.prizeRaw, row.p);
    assert.equal(it.prizeLamports, Number(row.p));
  }
  const vf = await getJson(`/api/verify?drawId=${A}`);
  assert.equal(vf.winners[0].prizeRaw, a.prize.toString());
  assert.equal(vf.poolRaw, a.pool.toString());
  assert.equal(vf.christmasContribRaw, pctOf(a.pool, FUND).toString());
  assert.deepEqual(vf.rules, { tenMinutePct: 15, christmasFundPct: 5, dailyPct: 10 });
  const wa = await getJson(`/api/wallet?address=${a.winner}`);
  const winA = wa.wins.find((w) => w.drawId === A);
  assert.equal(winA.prizeRaw, a.prize.toString());
  log(`API state: christmasFundRaw=${st.christmasFundRaw} rules=${JSON.stringify(st.rules)}`);
  log(`API state: poolRaw=${st.poolRaw} reserveRaw=${st.reserveRaw} minPayoutRaw=${st.minPayoutRaw} totals.paidRaw=${st.totals.paidRaw} totals.owedRaw=${st.totals.owedRaw} lastDraw.prizeRaw=${st.lastDraw.prizeRaw} prizeError=${st.prizeError}`);
  log(`API winners: ${wl.items.length} items, prizeRaw matches DB; verify winners[0].prizeRaw=${vf.winners[0].prizeRaw} poolRaw=${vf.poolRaw}; wallet wins[].prizeRaw=${winA.prizeRaw}`);
}

// ---------- Blocked Token-2022 extension: fail closed (prizeError, no draw, no payout) ----------
{
  const feeMint = Keypair.generate();
  const len = getMintLen([ExtensionType.TransferFeeConfig]);
  const tx = new Transaction().add(
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey, newAccountPubkey: feeMint.publicKey, space: len,
      lamports: await conn.getMinimumBalanceForRentExemption(len), programId: TOKEN_2022_PROGRAM_ID,
    }),
    createInitializeTransferFeeConfigInstruction(feeMint.publicKey, payer.publicKey, payer.publicKey, 100, 1_000_000n, TOKEN_2022_PROGRAM_ID),
    createInitializeMintInstruction(feeMint.publicKey, 9, payer.publicKey, null, TOKEN_2022_PROGRAM_ID),
  );
  await sendAndConfirmTransaction(conn, tx, [payer, feeMint], { commitment: 'confirmed' });
  const bad = feeMint.publicKey.toBase58();
  await assert.rejects(getMintInfo(cfg, bad), (e) => e.code === 'prize_mint_unsupported' && /TransferFeeConfig/.test(e.message));
  const badCfg = { ...cfg, prize: { ...cfg.prize, tokenMint: bad } };
  const X = ids.shift();
  const beforeX = await snap();
  const payoutsBefore = (await q(`SELECT count(*)::int n FROM $S.payouts`, [], cfg))[0].n;
  await assert.rejects(runDraw(badCfg, { drawId: X }), /not supported.*TransferFeeConfig/);
  const dx = await drawRow(X);
  assert.equal(dx.status, 'running');
  assert.equal(dx.snapshot_hash, null, 'no snapshot, no winner');
  assert.match(dx.error, /TransferFeeConfig/);
  assert.equal((await q(`SELECT count(*)::int n FROM $S.payouts`, [], cfg))[0].n, payoutsBefore, 'no payout row created');
  assert.deepEqual(await snap(), beforeX, 'nothing moved');
  const realMint = process.env.PRIZE_TOKEN_MINT;
  process.env.PRIZE_TOKEN_MINT = bad;
  const stBad = await getJson('/api/state');
  process.env.PRIZE_TOKEN_MINT = 'not-a-mint';
  const stInvalid = await getJson('/api/state');
  process.env.PRIZE_TOKEN_MINT = realMint;
  assert.match(stBad.prizeError, /not supported.*TransferFeeConfig/);
  assert.equal(stBad.poolLamports, null);
  assert.equal(stBad.poolRaw, null);
  assert.equal(stInvalid.configured, false);
  assert.equal(stInvalid.prizeError, 'PRIZE_TOKEN_MINT is invalid');
  await q(`DELETE FROM $S.draws WHERE draw_id = $1`, [X], cfg);
  log(`BLOCKED: Token-2022 mint ${bad} with TransferFeeConfig -> getMintInfo rejects; runDraw rejected ("${dx.error}"), no snapshot, no payout row, balances unchanged`);
  log(`BLOCKED /api/state: prizeError="${stBad.prizeError}" poolRaw=${stBad.poolRaw}; invalid mint -> configured=${stInvalid.configured} prizeError="${stInvalid.prizeError}"`);
}
await new Promise((r) => server.close(r));

const end = await snap();
log('end balances:', fmt(end));
assert.equal(end.prizeAux, AUX_AMOUNT, 'the non-ATA account was never spent from or counted');
// tidy up: burn the test tokens in the non-ATA account and close it (rent back to the prize wallet)
await sendAndConfirmTransaction(
  conn,
  new Transaction().add(
    createBurnCheckedInstruction(auxAccount, mintPk, cfg.keypair.publicKey, AUX_AMOUNT, info.decimals, [], info.programId),
    createCloseAccountInstruction(auxAccount, cfg.keypair.publicKey, cfg.keypair.publicKey, [], info.programId),
  ),
  [payer, cfg.keypair],
  { commitment: 'confirmed' },
);
log(`prize wallet token: ${start.prizeTok} -> ${end.prizeTok} (paid ${start.prizeTok - end.prizeTok})`);
const paidSum = BigInt((await q(`SELECT COALESCE(SUM(lamports),0)::text s FROM $S.payouts WHERE status='paid'`, [], cfg))[0].s);
assert.equal(start.prizeTok - end.prizeTok, paidSum, 'total token out = sum of paid rows');
const holderGain = ['h1', 'h2', 'h3', 'h4', 'h5', 'dust'].reduce((s, k) => s + (end[k] - start[k]), 0n);
assert.equal(holderGain, paidSum, 'holders gained exactly the paid sum');
log(`sum of paid rows = ${paidSum}; holders gained ${holderGain}`);
log('TOKEN E2E PASS');
