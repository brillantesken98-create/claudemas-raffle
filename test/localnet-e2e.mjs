// End-to-end draw test against a LOCAL solana-test-validator and a throwaway DB schema.
// Not part of `npm test`. Run:
//   SOLANA_RPC_URL=http://127.0.0.1:8899 SOLANA_NETWORK=localnet TOKEN_MINT=<mint> MIN_TOKENS=10 \
//   DB_SCHEMA=raffle_test PAYOUTS_ENABLED=true PRIZE_WALLET_SECRET="$(cat ../devnet/prize.json)" \
//   node --env-file=.env.local test/localnet-e2e.mjs [--keys-dir ../devnet] [--with-expiry]
// It DROPS and recreates the DB_SCHEMA (must start with "raffle_test").
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Keypair, PublicKey } from '@solana/web3.js';
import { loadConfig } from '../lib/config.js';
import { ensureSchema, q } from '../lib/db.js';
import { runDraw } from '../lib/draw.js';
import { cutoffFor, pickIndex, sha256Hex } from '../lib/fair.js';
import { SimulatedCrash } from '../lib/payouts.js';
import { connection } from '../lib/solana.js';

const args = process.argv.slice(2);
const keysDir = args.includes('--keys-dir') ? args[args.indexOf('--keys-dir') + 1] : '../devnet';
const withExpiry = args.includes('--with-expiry');

const cfg = loadConfig();
assert.equal(cfg.network, 'localnet', 'refusing: SOLANA_NETWORK must be localnet');
assert.match(cfg.rpcUrl, /^http:\/\/(127\.0\.0\.1|localhost):\d+/, 'refusing: RPC must be local');
assert.match(cfg.schema, /^raffle_test/, 'refusing: DB_SCHEMA must start with raffle_test');
assert.ok(cfg.payoutsEnabled, 'PAYOUTS_ENABLED=true and PRIZE_WALLET_SECRET required');
assert.equal(cfg.prize.tokenMint, null, 'SOL-mode test: unset PRIZE_TOKEN_MINT (token mode: test/localnet-token-e2e.mjs)');

const conn = connection(cfg);
const pub = (n) =>
  Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(keysDir, `${n}.json`), 'utf8')))).publicKey.toBase58();
const names = ['h1', 'h2', 'h3', 'h4', 'h5', 'dust'];
const addr = Object.fromEntries(names.map((n) => [n, pub(n)]));
const nameOf = Object.fromEntries(Object.entries(addr).map(([k, v]) => [v, k]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bal = async (a) => BigInt(await conn.getBalance(new PublicKey(a), 'confirmed'));
const log = (...m) => console.log(...m);

async function balances() {
  const out = { prize: await bal(cfg.prizeWallet) };
  for (const n of names) out[n] = await bal(addr[n]);
  return out;
}
async function payoutRow(drawId) {
  return (await q(`SELECT * FROM $S.payouts WHERE draw_id = $1 AND tier = 'tenMinute'`, [drawId], cfg))[0];
}
async function drawRow(drawId) {
  return (await q(`SELECT * FROM $S.draws WHERE draw_id = $1`, [drawId], cfg))[0];
}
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

// Fresh schema
await q(`DROP SCHEMA IF EXISTS "${cfg.schema}" CASCADE`, [], cfg);
await ensureSchema(cfg);
log(`schema ${cfg.schema} recreated`);

// Use non-hourly cutoffs in the recent past so only the tenMinute tier is drawn.
const base = cutoffFor(Date.now());
const ids = [];
for (let k = 1; ids.length < 3; k++) {
  const id = base - k * 600000;
  if (new Date(id).getUTCMinutes() !== 0) ids.push(id);
}
const [A, B, C] = ids;

// ---------- Draw A: real draw + payout ----------
const before = await balances();
const prizeFinalized = BigInt(await conn.getBalance(new PublicKey(cfg.prizeWallet), 'finalized'));
log('balances before (lamports):', Object.fromEntries(Object.entries(before).map(([k, v]) => [k, v.toString()])));
const ra = await runDraw(cfg, { drawId: A, log: (m) => log(`  [A] ${m}`) });
const da = await drawRow(A);
const tickets = da.tickets;
log(`A drawId=${A} tickets=${tickets.length} -> ${tickets.map((t) => nameOf[t] || t).join(',')}`);
assert.equal(tickets.length, 5);
assert.deepEqual([...tickets].sort(), [addr.h1, addr.h2, addr.h3, addr.h4, addr.h5].sort());
assert.ok(!tickets.includes(addr.dust), 'dust excluded');
assert.equal(new Set(tickets).size, 5, 'h1 counted once (accounts merged)');
assert.deepEqual(tickets, [...tickets].sort(), 'sorted');
assert.equal(da.snapshot_hash, sha256Hex(tickets.join('\n')));
assert.ok(Number(da.seed_slot) > Number(da.snapshot_slot), 'seed block after snapshot');
const idx = pickIndex(da.seed_blockhash, da.snapshot_hash, A, 'tenMinute', 5);
const winnerA = tickets[idx];
assert.equal(ra.winners[0].winner, winnerA, 'independent recomputation matches');
const poolA = BigInt(da.pool_lamports);
// pool read at draw time; prize wallet may not have changed since our finalized read
assert.equal(poolA, prizeFinalized - cfg.reserveLamports, 'pool = finalized balance - reserve - unpaid(0)');
const prizeA = (poolA * 20n) / 100n;
const pa = await payoutRow(A);
assert.equal(pa.status, 'paid');
assert.equal(BigInt(pa.lamports), prizeA);
const txA = await txTransfer(pa.signature);
assert.equal(txA.lamports, prizeA);
assert.equal(txA.to, winnerA);
const afterA = await balances();
const wName = nameOf[winnerA];
assert.equal(afterA[wName] - before[wName], prizeA, 'winner received exactly the prize');
assert.equal(before.prize - afterA.prize, prizeA + txA.fee, 'prize wallet paid prize + fee');
log(`A winner=${wName} (${winnerA}) index=${idx} pool=${poolA} prize=${prizeA} fee=${txA.fee}`);
log(`A signature=${pa.signature} slot=${txA.slot}`);
log(`A seed slot=${da.seed_slot} blockhash=${da.seed_blockhash} snapshot slot=${da.snapshot_slot}`);
log(`A winner balance ${before[wName]} -> ${afterA[wName]}; prize wallet ${before.prize} -> ${afterA.prize}`);

// ---------- Re-run A: skipped ----------
const ra2 = await runDraw(cfg, { drawId: A });
assert.equal(ra2.skipped, true);
assert.equal(ra2.reason, 'done');
const afterA2 = await balances();
assert.deepEqual(afterA2, afterA, 'no balance change on re-run');
log(`A re-run: skipped=${ra2.skipped} reason=${ra2.reason}; balances unchanged`);

// ---------- Draw B: crash after signature stored, then resume ----------
let crashedSig = null;
await assert.rejects(
  runDraw(cfg, {
    drawId: B,
    hooks: {
      afterSignatureStored: async (p) => {
        crashedSig = p.signature;
        throw new SimulatedCrash();
      },
    },
  }),
  (e) => e.simulatedCrash === true,
);
const pbCrash = await payoutRow(B);
const dbCrash = await drawRow(B);
assert.equal(pbCrash.status, 'sending');
assert.equal(pbCrash.signature, crashedSig);
assert.equal(dbCrash.status, 'running');
const stCrash = (await conn.getSignatureStatuses([crashedSig], { searchTransactionHistory: true })).value[0];
assert.equal(stCrash, null, 'not broadcast yet');
const midB = await balances();
const winnerB = pbCrash.winner;
const prizeB = BigInt(pbCrash.lamports);
assert.equal(prizeB, ((afterA2.prize - cfg.reserveLamports) * 20n) / 100n, 'B pool reflects A payout (not stale finalized balance)');
log(`B crashed after storing signature ${crashedSig} (status=${pbCrash.status}, on-chain=null); winner=${nameOf[winnerB]} prize=${prizeB}`);

// while the lease is live another run must not touch it
const rbLive = await runDraw(cfg, { drawId: B });
assert.equal(rbLive.skipped, true);
assert.equal(rbLive.reason, 'in_progress');
log(`B concurrent run while lease live: skipped (${rbLive.reason})`);

await q(`UPDATE $S.draws SET lease_until = now() - interval '1 second' WHERE draw_id = $1`, [B], cfg);
const rb = await runDraw(cfg, { drawId: B, log: (m) => log(`  [B resume] ${m}`) });
assert.equal(rb.resumed, true);
const pb = await payoutRow(B);
assert.equal(pb.status, 'paid');
assert.equal(pb.signature, crashedSig, 'resume rebroadcast the stored tx (same signature)');
assert.equal(pb.attempts, 1);
const afterB = await balances();
assert.equal(afterB[nameOf[winnerB]] - midB[nameOf[winnerB]], prizeB, 'paid exactly once');
const dbB = await drawRow(B);
assert.equal(dbB.snapshot_hash, dbCrash.snapshot_hash, 'snapshot reused, not re-taken');
assert.equal(dbB.seed_blockhash, dbCrash.seed_blockhash, 'seed reused');
const rb2 = await runDraw(cfg, { drawId: B });
assert.equal(rb2.skipped, true);
assert.deepEqual(await balances(), afterB);
log(`B resumed: status=paid signature=${pb.signature} attempts=${pb.attempts}; winner balance ${midB[nameOf[winnerB]]} -> ${afterB[nameOf[winnerB]]}; re-run skipped`);

// ---------- Draw C (optional): crash, let the blockhash expire, resume re-signs ----------
if (withExpiry) {
  let sig1 = null;
  await assert.rejects(
    runDraw(cfg, {
      drawId: C,
      hooks: { afterSignatureStored: async (p) => { sig1 = p.signature; throw new SimulatedCrash(); } },
    }),
    (e) => e.simulatedCrash === true,
  );
  const pc1 = await payoutRow(C);
  assert.equal(BigInt(pc1.lamports), ((afterB.prize - cfg.reserveLamports) * 20n) / 100n, 'C pool reflects B payout');
  const lvbh = Number(pc1.last_valid_block_height);
  log(`C crashed with ${sig1}; waiting for finalized block height > ${lvbh} ...`);
  while ((await conn.getBlockHeight('finalized')) <= lvbh) await sleep(3000);
  const midC = await balances();
  await q(`UPDATE $S.draws SET lease_until = now() - interval '1 second' WHERE draw_id = $1`, [C], cfg);
  await runDraw(cfg, { drawId: C, log: (m) => log(`  [C resume] ${m}`) });
  const pc = await payoutRow(C);
  assert.equal(pc.status, 'paid');
  assert.notEqual(pc.signature, sig1, 'expired tx was re-signed');
  assert.equal(pc.attempts, 2);
  assert.equal((await conn.getSignatureStatuses([sig1], { searchTransactionHistory: true })).value[0], null, 'old sig never landed');
  const afterC = await balances();
  const wn = nameOf[pc.winner];
  assert.equal(afterC[wn] - midC[wn], BigInt(pc.lamports), 'paid exactly once after re-sign');
  log(`C re-signed: old=${sig1} (never landed) new=${pc.signature} attempts=${pc.attempts} prize=${pc.lamports} winner=${wn}`);
}

log('E2E PASS');
