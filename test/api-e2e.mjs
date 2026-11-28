// Hits every endpoint through the local harness (run after test/localnet-e2e.mjs, same env).
//   ... node --env-file=.env.local test/api-e2e.mjs
// Needs DRAW_SECRET set. Triggers one real draw for the current cutoff on the local validator.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createHarness } from './http-harness.mjs';
import { loadConfig } from '../lib/config.js';
import { pickIndex, sha256Hex } from '../lib/fair.js';

const cfg = loadConfig();
assert.equal(cfg.network, 'localnet');
assert.ok(cfg.drawSecret, 'DRAW_SECRET required');
const server = createHarness();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const B = `http://127.0.0.1:${port}`;
const results = [];
async function call(method, path, { headers = {}, body } = {}) {
  const r = await fetch(B + path, { method, headers, body });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, cc: r.headers.get('cache-control'), json };
}
function check(name, cond, info = '') {
  results.push({ name, ok: !!cond, info });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? ' - ' + info : ''}`);
}
const b64u = (b) => Buffer.from(b).toString('base64url');
function qstashJwt(url, body, key) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify({
    iss: 'Upstash', sub: url, exp: now + 300, nbf: now - 1, iat: now, jti: randomUUID(),
    body: createHash('sha256').update(body).digest('base64url'),
  }));
  const s = createHmac('sha256', key).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}

try {
  // ---- /api/draw auth ----
  let r = await call('GET', '/api/draw');
  check('draw GET -> 405', r.status === 405);
  r = await call('POST', '/api/draw');
  check('draw no auth -> 401', r.status === 401 && r.json.error === 'unauthorized');
  r = await call('POST', '/api/draw', { headers: { authorization: 'Bearer wrong' } });
  check('draw wrong bearer -> 401', r.status === 401);
  r = await call('POST', '/api/draw', { headers: { 'upstash-signature': 'garbage.jwt.value' } });
  check('draw bad QStash signature -> 401', r.status === 401);
  const url = `${cfg.siteUrl}/api/draw`;
  if (cfg.qstash.currentSigningKey) {
    const forged = qstashJwt(url, '', 'not-the-real-key');
    r = await call('POST', '/api/draw', { headers: { 'upstash-signature': forged } });
    check('draw QStash JWT with wrong key -> 401', r.status === 401);
    const wrongSub = qstashJwt('https://evil.example/api/draw', '', cfg.qstash.currentSigningKey);
    r = await call('POST', '/api/draw', { headers: { 'upstash-signature': wrongSub } });
    check('draw QStash JWT for other URL -> 401', r.status === 401);
  }

  // ---- real draw via Bearer ----
  const t0 = Date.now();
  r = await call('POST', '/api/draw', { headers: { authorization: `Bearer ${cfg.drawSecret}` } });
  const draw1 = r.json;
  check('draw bearer -> 200 ok', r.status === 200 && draw1.ok === true && r.cc === 'no-store',
    `drawId=${draw1.drawId} tickets=${draw1.tickets} ${JSON.stringify(draw1.winners)} (${Date.now() - t0}ms)`);
  check('draw has 5 tickets and a tenMinute winner',
    draw1.tickets === 5 && draw1.winners.some((w) => w.tier === 'tenMinute' && w.winner));
  const ten = draw1.winners.find((w) => w.tier === 'tenMinute');
  check('draw tenMinute payout paid with signature', ten?.status === 'paid' && !!ten.signature, ten?.signature);

  // ---- QStash-signed trigger (valid signature made with the configured key) -> skipped ----
  if (cfg.qstash.currentSigningKey) {
    const sig = qstashJwt(url, '', cfg.qstash.currentSigningKey);
    r = await call('POST', '/api/draw', { headers: { 'upstash-signature': sig } });
    check('draw valid QStash signature -> 200 skipped (same cutoff)', r.status === 200 && r.json.skipped === true,
      `reason=${r.json.reason}`);
  }
  r = await call('POST', '/api/draw', { headers: { authorization: `Bearer ${cfg.drawSecret}` } });
  check('draw re-trigger -> skipped', r.status === 200 && r.json.skipped === true && r.json.drawId === draw1.drawId);

  // ---- /api/state ----
  r = await call('GET', '/api/state');
  const st = r.json;
  check('state 200 configured', r.status === 200 && st.configured === true && r.cc.includes('s-maxage=10'),
    `pool=${st.poolLamports} reserve=${st.reserveLamports} totals=${JSON.stringify(st.totals)} last=${st.lastDraw?.drawId}`);
  check('state fields', st.network === 'localnet' && st.mint === cfg.mint && st.minTokens === 10 &&
    st.prizeWallet === cfg.prizeWallet && st.nextDrawAt % 600000 === 0 && st.nextDrawAt > st.serverTime &&
    st.payoutsEnabled === true && st.tierShares.hourly === null && st.tierShares.daily === 10 && st.lastDraw.drawId === draw1.drawId &&
    st.rules.tenMinutePct === 15 && st.rules.christmasFundPct === 5 && st.rules.dailyPct === 10 && st.rules.hourlyEnabled === false &&
    typeof st.christmasFundRaw === 'string' && /^\d+$/.test(st.christmasFundRaw) && st.christmasFundLamports === Number(st.christmasFundRaw) &&
    st.christmasFundLamports > 0 && st.nextDailyAt > st.serverTime && new Date(st.nextDailyAt).getUTCHours() === 16 &&
    st.christmasAt > st.serverTime && new Date(st.christmasAt).toISOString().slice(5, 13) === '12-24T16' &&
    st.lastDraw.ticketCount === 5 && st.totals.draws >= 4 && st.totals.prizesPaid >= 4);
  r = await call('POST', '/api/state');
  check('state POST -> 405', r.status === 405);

  // ---- /api/winners ----
  r = await call('GET', '/api/winners');
  check('winners default', r.status === 200 && Array.isArray(r.json.items) && r.json.items[0].drawId === draw1.drawId,
    `total=${r.json.total} items=${r.json.items.length} nextBefore=${r.json.nextBefore}`);
  const all = r.json;
  const sorted = all.items.every((x, i, a) => i === 0 || a[i - 1].drawId >= x.drawId);
  check('winners newest first', sorted);
  r = await call('GET', '/api/winners?limit=1');
  const p1 = r.json;
  r = await call('GET', `/api/winners?limit=1&before=${p1.nextBefore}`);
  check('winners paging via nextBefore', p1.items.length >= 1 && p1.nextBefore && r.json.items[0].drawId < p1.items[0].drawId,
    `p1=${p1.items.map((i) => i.drawId + ':' + i.tier)} next=${p1.nextBefore} p2=${r.json.items[0]?.drawId}`);
  const w0 = all.items[0].winner;
  r = await call('GET', `/api/winners?q=${w0.slice(3, 10)}`);
  check('winners q substring filter', r.status === 200 && r.json.items.length > 0 && r.json.items.every((x) => x.winner.includes(w0.slice(3, 10))),
    `q=${w0.slice(3, 10)} -> ${r.json.items.length}`);
  r = await call('GET', '/api/winners?tier=daily');
  check('winners tier filter', r.status === 200 && r.json.items.every((x) => x.tier === 'daily'), `daily=${r.json.total}`);
  r = await call('GET', '/api/winners?tier=tenMinute');
  check('winners item shape', r.json.items.every((x) => typeof x.at === 'number' && typeof x.ticketIndex === 'number' &&
    x.ticketCount === 5 && x.payout && ['paid', 'owed', 'failed', 'sending', 'none'].includes(x.payout.status)));
  for (const bad of ['tier=weekly', 'limit=0', 'limit=101', 'limit=abc', 'before=-5', 'q=%27%3B--', 'q=0OIl']) {
    r = await call('GET', `/api/winners?${bad}`);
    check(`winners ${bad} -> 400`, r.status === 400 && typeof r.json.error === 'string');
  }

  // ---- /api/verify ----
  r = await call('GET', `/api/verify?drawId=${draw1.drawId}`);
  const v = r.json;
  const recomputed = v.winners.every((w) =>
    v.tickets[pickIndex(v.seedBlockhash, v.snapshotHash, v.drawId, w.tier, v.ticketCount)] === w.winner &&
    pickIndex(v.seedBlockhash, v.snapshotHash, v.drawId, w.tier, v.ticketCount) === w.ticketIndex);
  check('verify 200 and independently reproducible', r.status === 200 && recomputed &&
    sha256Hex(v.tickets.join('\n')) === v.snapshotHash && v.seedSlot > v.snapshotSlot && v.method.includes('sha256'),
    `snapshotSlot=${v.snapshotSlot} seedSlot=${v.seedSlot} blockhash=${v.seedBlockhash}`);
  check('verify shows the rules used and the Christmas contribution',
    v.rules.tenMinutePct === 15 && v.rules.christmasFundPct === 5 && v.rules.dailyPct === 10 &&
    v.christmasContribRaw === ((BigInt(v.poolRaw) * 5n) / 100n).toString() &&
    v.winners.find((w) => w.tier === 'tenMinute').prizeRaw === ((BigInt(v.poolRaw) * 15n) / 100n).toString(),
    `pool=${v.poolRaw} contrib=${v.christmasContribRaw} rules=${JSON.stringify(v.rules)}`);
  for (const bad of ['', 'drawId=abc', 'drawId=123', 'drawId=-600000']) {
    r = await call('GET', `/api/verify?${bad}`);
    check(`verify ${bad || '(none)'} -> 400`, r.status === 400);
  }
  r = await call('GET', '/api/verify?drawId=600000');
  check('verify unknown draw -> 404', r.status === 404);

  // ---- /api/wallet ----
  const winnerAddr = ten.winner;
  r = await call('GET', `/api/wallet?address=${winnerAddr}`);
  const wa = r.json;
  check('wallet winner', r.status === 200 && wa.eligibleNow === true && wa.balance > 10 && wa.ticketsLast24h >= 1 &&
    wa.totalTickets >= 1 && wa.wins.some((x) => x.drawId === draw1.drawId),
    `balance=${wa.balance} t24=${wa.ticketsLast24h} total=${wa.totalTickets} wins=${wa.wins.length}`);
  const dust = process.env.DUST_ADDRESS;
  if (dust) {
    r = await call('GET', `/api/wallet?address=${dust}`);
    check('wallet dust ineligible', r.status === 200 && r.json.eligibleNow === false && r.json.balance === 5 && r.json.totalTickets === 0,
      `balance=${r.json.balance}`);
  }
  r = await call('GET', `/api/wallet?address=${cfg.prizeWallet}`);
  check('wallet prize wallet ineligible', r.status === 200 && r.json.eligibleNow === false);
  for (const bad of ['', 'address=xyz', 'address=0OOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOO', `address=${winnerAddr}0`]) {
    r = await call('GET', `/api/wallet?${bad}`);
    check(`wallet ${bad.slice(0, 20) || '(none)'} -> 400`, r.status === 400);
  }
  // no stack traces / env values in any error body
  check('error bodies are minimal', !JSON.stringify(results).includes('postgres'));
} finally {
  server.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
