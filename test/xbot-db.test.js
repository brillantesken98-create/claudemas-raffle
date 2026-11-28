// Santa Claude on X: scheduler and owner actions against a throwaway raffle_test_* schema,
// with a fake writer and a fake X client (no Claude call, no X post).
//   node --env-file=.env.local --test test/xbot-db.test.js     (skipped without DATABASE_URL)
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { loadConfig } from '../lib/config.js';
import { ensureSchema, q } from '../lib/db.js';
import { WriterError } from '../lib/xbot-writer.js';
import { adminAction as rawAdminAction, adminList, CHANGED, generateRow, runTick } from '../lib/xbot.js';

const HAS_DB = !!process.env.DATABASE_URL;
const schema = `raffle_test_x_${randomBytes(4).toString('hex')}`;
const cfg = HAS_DB ? loadConfig({ DATABASE_URL: process.env.DATABASE_URL, DB_SCHEMA: schema }) : null;

const MIN10 = 600_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 29, 4, 5, 0); // 12:05 in Manila: the first chatter slot (09:00) is due, the second (15:00) is not
const LAST = Math.floor(NOW / MIN10) * MIN10;
const W1 = '7eZp7Q8hZLkihVuPYEQPGjKw6pQYNTWCoTkNCuMqfhyz';
const W2 = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const W3 = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
const ANT = { mint: 'AntMint1111111111111111111111111111111111111', symbol: 'ANT', decimals: 9 };
const ON = { X_ENABLED: 'true' };

async function addDraw(drawId, winners, { status = 'done', asset = ANT } = {}) {
  await q(
    `INSERT INTO $S.draws (draw_id, status, prize_mint, prize_symbol, prize_decimals) VALUES ($1, $2, $3, $4, $5)`,
    [drawId, status, asset?.mint ?? null, asset?.symbol ?? null, asset?.decimals ?? null],
    cfg,
  );
  for (const [tier, winner, prize, payout] of winners) {
    await q(`INSERT INTO $S.winners (draw_id, tier, winner, ticket_index, prize_lamports) VALUES ($1, $2, $3, 0, $4)`, [drawId, tier, winner, prize], cfg);
    if (payout) await q(`INSERT INTO $S.payouts (draw_id, tier, winner, lamports, status) VALUES ($1, $2, $3, $4, $5)`, [drawId, tier, winner, prize, payout], cfg);
  }
}

/** Three finished 10-minute draws (1.5 + 3 + 0.25 ANT), one daily winner without a prize, one draw still running. */
async function seed() {
  await addDraw(LAST - 2 * MIN10, [['tenMinute', W1, '1500000000', 'paid']]);
  await addDraw(LAST - MIN10, [['tenMinute', W2, '3000000000', 'paid'], ['daily', W3, null, null]]);
  await addDraw(LAST, [['tenMinute', W3, '250000000', 'paid']]);
  await addDraw(LAST + MIN10, [['tenMinute', W1, '999000000000', null]], { status: 'running' });
}

function goodText(kind, f) {
  if (kind === 'winners_roundup') return `Ho ho ho! ${f.drawCount} draws, ${f.totalPrizes} in prizes. Biggest: ${f.biggestWin.wallet} with ${f.biggestWin.prize}. ${f.url}`;
  if (kind === 'tier_winner') return `${f.wallet} takes ${f.drawName}! Prize: ${f.prize}. ${f.url}`;
  if (kind === 'chatter') return `Thinking about ${f.topic} tonight. ${f.daysUntilChristmas} sleeps to go!`;
  return `Santa says: ${f.note}`;
}
function fakeWriter(textFor = goodText) {
  const calls = [];
  return {
    calls,
    async write({ kind, facts, feedback }) {
      calls.push({ kind, facts, feedback });
      const text = textFor(kind, facts, feedback, calls.length);
      if (text instanceof Error) throw text;
      return { text, kind, usedFacts: Object.keys(facts) };
    },
  };
}
function fakeX(answers = []) {
  const posts = [];
  return {
    posts,
    async post(text) {
      posts.push(text);
      return answers.length ? answers.shift() : { ok: true, id: `tw${posts.length}` };
    },
  };
}
const rows = () => q(`SELECT * FROM $S.x_posts ORDER BY id`, [], cfg);
const byKind = async (kind) => (await rows()).filter((r) => r.kind === kind);
const tick = (opts) => runTick({ cfg, now: NOW, state: { rateLimitedUntil: 0 }, env: ON, ...opts });
// Owner actions run at the test clock unless a test says otherwise.
const adminAction = (c, body, opts = {}) => rawAdminAction(c, body, { now: NOW, ...opts });
const rowById = async (id) => (await q(`SELECT * FROM $S.x_posts WHERE id = $1`, [id], cfg))[0];
/** approve or retry the way the page does it: with the updatedAt it just read. */
async function withVersion(action, id, opts = {}) {
  const row = await rowById(id);
  return adminAction(cfg, { action, id: Number(id), updatedAt: new Date(row.updated_at).toISOString() }, opts);
}
const approve = (id, opts) => withVersion('approve', id, opts);
/** Posts the owner already approved (site news: not time-bound, not part of the drafting budget). */
async function addApproved(n, by = 'owner') {
  for (let i = 0; i < n; i++) {
    await q(
      `INSERT INTO $S.x_posts (kind, source_key, facts, text, status, approved_by) VALUES ('site_news', $1, $2::jsonb, $3, 'approved', $4)`,
      [`news:test-${i}`, JSON.stringify({ note: 'cocoa by the fire' }), `Cocoa by the fire, batch ${'abcdefghij'[i]}.`, by],
      cfg,
    );
  }
}

describe('xbot scheduler', { skip: HAS_DB ? false : 'DATABASE_URL is not set' }, () => {
  before(async () => {
    assert.match(schema, /^raffle_test/);
    await ensureSchema(cfg);
  });
  after(async () => {
    await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`, [], cfg);
  });
  beforeEach(async () => {
    await q(`TRUNCATE $S.x_posts, $S.draws, $S.winners, $S.payouts RESTART IDENTITY`, [], cfg);
  });

  test('kill switch: without X_ENABLED=true the tick only reports "disabled"', async () => {
    await seed();
    const w = fakeWriter();
    const x = fakeX();
    for (const env of [{}, { X_ENABLED: 'false' }, { X_ENABLED: '1', X_AUTOPOST: 'true' }]) {
      assert.deepEqual(await tick({ env, writer: w, xClient: x }), { ok: true, status: 'disabled' });
    }
    assert.equal(w.calls.length, 0);
    assert.equal(x.posts.length, 0);
    assert.equal((await rows()).length, 0);
  });

  test('approve-first: drafts are written from database facts and nothing is posted', async () => {
    await seed();
    const w = fakeWriter();
    const x = fakeX();
    const out = await tick({ writer: w, xClient: x });
    assert.equal(out.mode, 'approve-first');
    assert.deepEqual(out.created.map((c) => [c.kind, c.status]), [['winners_roundup', 'draft'], ['tier_winner', 'draft'], ['chatter', 'draft']]);
    assert.equal(x.posts.length, 0, 'nothing is posted without an approval');
    assert.equal(out.autoApproved, 0);

    const [roundup] = await byKind('winners_roundup');
    assert.equal(roundup.source_key, `roundup:${LAST - 2 * MIN10}-${LAST}`);
    assert.equal(roundup.facts.drawCount, 3, 'the running draw is not counted');
    assert.equal(roundup.facts.totalPrizes, '4.75 ANT');
    assert.deepEqual(roundup.facts.biggestWin, { wallet: '9xQe…VFin', prize: '3 ANT' });
    assert.equal(roundup.facts.allPaidOut, true);
    assert.equal(roundup.facts.paidOut, '4.75 ANT');
    assert.equal(roundup.facts.notYetPaid, '0 ANT');
    assert.equal(roundup.facts.nothingPaidYet, undefined);
    assert.equal(roundup.facts.prizeSymbol, 'ANT');
    assert.equal(roundup.facts.url, 'https://claudemasraffle.fun/#winners');
    assert.equal(roundup.text, 'Ho ho ho! 3 draws, 4.75 ANT in prizes. Biggest: 9xQe…VFin with 3 ANT. https://claudemasraffle.fun/#winners');

    const [tier] = await byKind('tier_winner');
    assert.equal(tier.source_key, `tier:${LAST - MIN10}:daily`);
    assert.equal(tier.facts.prize, 'prize to confirm');
    assert.equal(tier.facts.payoutStatus, 'awaiting payout');
    assert.match(tier.text, /4Nd1…DB4T takes the daily draw! Prize: prize to confirm\./);

    const [chatter] = await byKind('chatter');
    assert.equal(chatter.source_key, 'chatter:2026-11-29:1');
    assert.equal(chatter.facts.daysUntilChristmas, 26);
    // the writer never sees the bookkeeping
    assert.ok(w.calls.every((c) => !('_meta' in c.facts)));
  });

  test('idempotent: a second tick writes nothing new and calls the writer no more', async () => {
    await seed();
    const w = fakeWriter();
    await tick({ writer: w });
    const first = (await rows()).map((r) => [r.source_key, r.text]);
    const calls = w.calls.length;
    const out2 = await tick({ writer: w });
    const out3 = await tick({ writer: w, now: NOW + 20 * 60_000 });
    assert.deepEqual(out2.created, []);
    assert.deepEqual(out3.created, []);
    assert.equal(w.calls.length, calls);
    assert.deepEqual((await rows()).map((r) => [r.source_key, r.text]), first);
  });

  test('two ticks at once still draft each post once', async () => {
    await seed();
    const w = fakeWriter();
    await Promise.all([tick({ writer: w }), tick({ writer: w })]);
    const keys = (await rows()).map((r) => r.source_key);
    assert.equal(keys.length, 3);
    assert.equal(new Set(keys).size, 3);
    assert.equal(w.calls.length, 3);
  });

  test('roundup: skipped with no finished draws, and not repeated before X_ROUNDUP_HOURS', async () => {
    const w = fakeWriter();
    const env = { ...ON, X_CHATTER_PER_DAY: '0' };
    assert.deepEqual((await tick({ writer: w, env })).created, [], 'no draws, no roundup');
    await seed();
    await tick({ writer: w, env });
    assert.equal((await byKind('winners_roundup')).length, 1);
    // new draws one hour later: too early for the next roundup
    await addDraw(LAST + 6 * MIN10, [['tenMinute', W1, '2000000000', 'owed']]);
    await tick({ writer: w, env, now: NOW + HOUR + MIN10 });
    assert.equal((await byKind('winners_roundup')).length, 1);
    // four hours later: only the draws after the last roundup are summarised
    await q(`UPDATE $S.draws SET status = 'done' WHERE draw_id = $1`, [LAST + MIN10], cfg);
    await tick({ writer: w, env, now: NOW + 4 * HOUR });
    const all = await byKind('winners_roundup');
    assert.equal(all.length, 2);
    assert.equal(all[1].source_key, `roundup:${LAST + MIN10}-${LAST + 6 * MIN10}`);
    assert.equal(all[1].facts.drawCount, 2);
    assert.equal(all[1].facts.totalPrizes, '1,001 ANT');
    assert.equal(all[1].facts.allPaidOut, undefined, 'unpaid prizes are never reported as paid');
    assert.equal(all[1].facts.paidOut, '0 ANT');
    assert.equal(all[1].facts.notYetPaid, '1,001 ANT');
    assert.equal(all[1].facts.nothingPaidYet, true);
  });

  test('rule facts say 15% and carry the Christmas fund as an exact amount (roundup and chatter)', async () => {
    await seed();
    // the fund ledger: three finished draws put in 0.5 + 1 + 0.25 ANT, a void draw and another asset do not count
    await q(`UPDATE $S.draws SET christmas_contrib = 500000000 WHERE draw_id = $1`, [LAST - 2 * MIN10], cfg);
    await q(`UPDATE $S.draws SET christmas_contrib = 1000000000 WHERE draw_id = $1`, [LAST - MIN10], cfg);
    await q(`UPDATE $S.draws SET christmas_contrib = 250000000 WHERE draw_id = $1`, [LAST], cfg);
    await q(`INSERT INTO $S.draws (draw_id, status, prize_mint, prize_symbol, prize_decimals, christmas_contrib) VALUES ($1, 'void', $2, 'ANT', 9, 9000000000)`, [LAST - 9 * MIN10, ANT.mint], cfg);
    await q(`INSERT INTO $S.draws (draw_id, status, christmas_contrib) VALUES ($1, 'done', 7000000000)`, [LAST - 8 * MIN10], cfg);
    const w = fakeWriter();
    await tick({ writer: w });
    const [roundup] = await byKind('winners_roundup');
    assert.deepEqual(roundup.facts.rules, [
      'a draw runs every 10 minutes',
      'each 10-minute winner gets 15% of the pool',
      '5% of the pool goes into the Christmas fund at every draw',
      'the Christmas Day winner gets the whole Christmas fund',
    ]);
    assert.equal(roundup.facts.christmasFundSoFar, '1.75 ANT');
    const [chatter] = await byKind('chatter');
    assert.equal(chatter.facts.christmasFundSoFar, '1.75 ANT');
    assert.ok(chatter.facts._meta.day, 'chatter bookkeeping kept');
    assert.ok(!JSON.stringify(await rows()).includes('20%'));
    // after the Christmas draw takes the fund out there is no fund fact
    await q(`UPDATE $S.draws SET christmas_award = 1750000000 WHERE draw_id = $1`, [LAST], cfg);
    await q(`TRUNCATE $S.x_posts RESTART IDENTITY`, [], cfg);
    await tick({ writer: w });
    assert.equal((await byKind('winners_roundup'))[0].facts.christmasFundSoFar, undefined);
    assert.equal((await byKind('chatter'))[0].facts.christmasFundSoFar, undefined);
  });

  test('tier winners: daily and christmas get a post each, hourly does not', async () => {
    await addDraw(LAST, [['tenMinute', W1, '1000000000', 'paid'], ['hourly', W2, '2000000000', 'paid'], ['daily', W2, '5000000000', 'paid'], ['christmas', W3, '7000000000', 'paid']]);
    const w = fakeWriter();
    await tick({ writer: w, env: { ...ON, X_CHATTER_PER_DAY: '0' } });
    const tiers = await byKind('tier_winner');
    assert.deepEqual(tiers.map((r) => r.source_key).sort(), [`tier:${LAST}:christmas`, `tier:${LAST}:daily`]);
    assert.equal(tiers.find((r) => r.facts.tier === 'christmas').facts.prize, '7 ANT');
  });

  test('chatter: at most X_CHATTER_PER_DAY per Manila day', async () => {
    const w = fakeWriter();
    const evening = Date.UTC(2026, 10, 29, 14, 0, 0); // 22:00 Manila: both slots are due
    const roomy = { ...ON, X_DAILY_CAP: '20' };
    await tick({ writer: w, now: evening, env: roomy });
    await tick({ writer: w, now: evening + 30 * 60_000, env: roomy });
    assert.deepEqual((await byKind('chatter')).map((r) => r.source_key), ['chatter:2026-11-29:1', 'chatter:2026-11-29:2']);
    await tick({ writer: w, now: evening, env: { ...roomy, X_CHATTER_PER_DAY: '6' } });
    assert.equal((await byKind('chatter')).length, 6);
  });

  test('approved posts are sent; drafts, blocked and rejected ones never are', async () => {
    await seed();
    const w = fakeWriter();
    const x = fakeX();
    await tick({ writer: w, xClient: x });
    const [roundup, tier, chatter] = await rows();
    assert.equal((await approve(roundup.id)).status, 200);
    assert.equal((await rowById(roundup.id)).approved_by, 'owner');
    assert.equal((await adminAction(cfg, { action: 'reject', id: Number(tier.id) })).status, 200);
    const out = await tick({ writer: w, xClient: x });
    assert.deepEqual(out.posted, [{ id: Number(roundup.id), tweetId: 'tw1' }]);
    assert.deepEqual(x.posts, [roundup.text]);
    const after1 = await rows();
    assert.deepEqual(after1.map((r) => r.status), ['posted', 'rejected', 'draft']);
    assert.equal(after1[0].tweet_id, 'tw1');
    assert.equal(after1[0].attempts, 1);
    assert.ok(after1[0].posted_at);
    // a posted row is never sent twice
    await tick({ writer: w, xClient: x });
    assert.equal(x.posts.length, 1);
    assert.equal((await approve(roundup.id)).status, 409);
    assert.equal((await adminAction(cfg, { action: 'edit', id: Number(roundup.id), text: 'changed' })).status, 409);
    assert.equal(Number(chatter.id), 3);
  });

  test('automatic mode: guard-passing drafts are approved and posted without the owner', async () => {
    await seed();
    const w = fakeWriter();
    const x = fakeX();
    const env = { ...ON, X_AUTOPOST: 'true' };
    const out = await tick({ writer: w, xClient: x, env });
    assert.equal(out.mode, 'automatic');
    assert.equal(out.posted.length, 2, 'at most two posts per tick');
    const out2 = await tick({ writer: w, xClient: x, env });
    assert.equal(out2.posted.length, 1);
    assert.deepEqual((await rows()).map((r) => r.status), ['posted', 'posted', 'posted']);
    assert.equal(x.posts.length, 3);
  });

  test('daily cap: no more than X_DAILY_CAP posts per Manila day', async () => {
    await addApproved(3);
    const x = fakeX();
    const env = { ...ON, X_DAILY_CAP: '1' };
    const out = await tick({ xClient: x, env });
    assert.equal(out.posted.length, 1);
    assert.equal(out.postedToday, 1);
    for (let i = 1; i <= 3; i++) await tick({ xClient: x, env, now: NOW + i * 30 * 60_000 });
    assert.equal(x.posts.length, 1, 'the cap holds for the rest of the day');
    assert.equal((await rows()).filter((r) => r.status === 'approved').length, 2);
    // 00:30 the next Manila day
    const tomorrow = Date.UTC(2026, 10, 29, 16, 30, 0);
    const next = await tick({ xClient: x, env, now: tomorrow });
    assert.equal(next.posted.length, 1);
    assert.equal(x.posts.length, 2);
    const zero = await tick({ xClient: fakeX(), env: { ...env, X_DAILY_CAP: '0' }, now: tomorrow + 24 * HOUR });
    assert.equal(zero.posted.length, 0);
  });

  test('guard: a failing draft is rewritten once with the reasons', async () => {
    const w = fakeWriter((kind, f, feedback) => (feedback ? goodText(kind, f) : 'Only 99 sleeps to go, buy now!'));
    await tick({ writer: w });
    const [row] = await rows();
    assert.equal(row.status, 'draft');
    assert.equal(w.calls.length, 2);
    assert.equal(w.calls[1].feedback.text, 'Only 99 sleeps to go, buy now!');
    assert.ok(w.calls[1].feedback.reasons.some((r) => /number not in the facts: 99/.test(r)));
    assert.ok(w.calls[1].feedback.reasons.some((r) => /banned phrase: buy now/.test(r)));
  });

  test('guard: a draft that fails twice is blocked with reasons and never posted, even in automatic mode', async () => {
    await seed();
    const w = fakeWriter((kind, f) => (kind === 'winners_roundup' ? `${f.drawCount} draws and 5,000 ANT paid! Guaranteed fun @santa` : goodText(kind, f)));
    const x = fakeX();
    const env = { ...ON, X_AUTOPOST: 'true' };
    await tick({ writer: w, xClient: x, env });
    await tick({ writer: w, xClient: x, env });
    const [roundup] = await byKind('winners_roundup');
    assert.equal(roundup.status, 'blocked');
    assert.match(roundup.reasons, /number not in the facts: 5,000/);
    assert.match(roundup.reasons, /banned phrase: guaranteed/);
    assert.match(roundup.reasons, /@mention/);
    assert.equal(w.calls.filter((c) => c.kind === 'winners_roundup').length, 2, 'one rewrite, then stop');
    assert.ok(x.posts.every((t) => !t.includes('5,000')));
    assert.equal(x.posts.length, 2);
    assert.equal((await approve(roundup.id)).status, 409, 'a blocked post cannot be approved');
  });

  test('guard runs again right before posting: a row changed behind its back is blocked, not posted', async () => {
    const w = fakeWriter();
    const x = fakeX();
    await tick({ writer: w });
    const [row] = await rows();
    await q(`UPDATE $S.x_posts SET status = 'approved', approved_by = 'owner', text = 'Free money for 1,000,000 elves' WHERE id = $1`, [row.id], cfg);
    const out = await tick({ writer: w, xClient: x });
    assert.equal(x.posts.length, 0);
    assert.equal(out.failed[0].reason, 'blocked by the guard');
    assert.equal((await rows())[0].status, 'blocked');
  });

  test('X failure without a clear answer: marked failed, never retried on its own, owner can retry', async () => {
    const w = fakeWriter();
    const x = fakeX([{ ok: false, kind: 'ambiguous', detail: 'network: TimeoutError' }]);
    const env = { ...ON, X_AUTOPOST: 'true', X_CHATTER_PER_DAY: '1' };
    await tick({ writer: w, xClient: x, env });
    let [row] = await rows();
    assert.equal(row.status, 'failed');
    assert.match(row.error, /check the X timeline before you retry/);
    assert.equal(row.attempts, 1);
    await tick({ writer: w, xClient: x, env });
    await tick({ writer: w, xClient: x, env, now: NOW + HOUR });
    assert.equal(x.posts.length, 1, 'no blind retry');
    const r = await withVersion('retry', row.id, { env: {} });
    assert.equal(r.status, 200);
    assert.equal(r.body.post.status, 'approved');
    assert.match(r.body.note, /not configured/);
    await tick({ writer: w, xClient: x, env });
    [row] = await rows();
    assert.equal(row.status, 'posted');
    assert.equal(row.attempts, 2);
    assert.equal(x.posts.length, 2);
  });

  test('X rejection (4xx): failed with the reason', async () => {
    const w = fakeWriter();
    const x = fakeX([{ ok: false, kind: 'rejected', status: 403, detail: 'duplicate content' }]);
    await tick({ writer: w, xClient: x, env: { ...ON, X_AUTOPOST: 'true', X_CHATTER_PER_DAY: '1' } });
    const [row] = await rows();
    assert.equal(row.status, 'failed');
    assert.equal(row.error, 'X rejected the post (403): duplicate content');
  });

  test('X rate limit (429): the post stays approved and waits for the reset time', async () => {
    const w = fakeWriter();
    const reset = NOW + 20 * 60_000;
    const x = fakeX([{ ok: false, kind: 'rate_limited', resetAt: reset }]);
    const state = { rateLimitedUntil: 0 };
    const env = { ...ON, X_AUTOPOST: 'true', X_CHATTER_PER_DAY: '1' };
    await tick({ writer: w, xClient: x, env, state });
    assert.equal((await rows())[0].status, 'approved');
    assert.equal(state.rateLimitedUntil, reset);
    await tick({ writer: w, xClient: x, env, state, now: NOW + 10 * 60_000 });
    assert.equal(x.posts.length, 1, 'no call before the reset time');
    const out = await tick({ writer: w, xClient: x, env, state, now: reset + 1000 });
    assert.equal(out.posted.length, 1);
    assert.equal((await rows())[0].status, 'posted');
  });

  test('writer trouble: a passing error is retried on a later tick, a refusal is blocked', async () => {
    let n = 0;
    const w = fakeWriter(() => (++n === 1 ? new WriterError('rate_limited', 'Claude API rate limit', true) : 'Cocoa by the fire.'));
    await tick({ writer: w, env: { ...ON, X_CHATTER_PER_DAY: '1' } });
    let [row] = await rows();
    assert.equal(row.status, 'failed');
    assert.equal(row.text, null);
    assert.match(row.error, /^writer-transient: /);
    const out = await tick({ writer: w, env: { ...ON, X_CHATTER_PER_DAY: '1' } });
    assert.deepEqual(out.retried.map((r) => r.status), ['draft']);
    [row] = await rows();
    assert.equal(row.text, 'Cocoa by the fire.');
    assert.equal(row.error, null);

    await q(`TRUNCATE $S.x_posts RESTART IDENTITY`, [], cfg);
    const refuser = fakeWriter(() => new WriterError('refusal', 'declined'));
    await tick({ writer: refuser, env: { ...ON, X_CHATTER_PER_DAY: '1' } });
    await tick({ writer: refuser, env: { ...ON, X_CHATTER_PER_DAY: '1' } });
    [row] = await rows();
    assert.equal(row.status, 'blocked');
    assert.equal(refuser.calls.length, 1, 'a refusal is not retried by the tick');
  });

  test('missing keys: the tick says "not configured" and neither drafts nor posts', async () => {
    await seed();
    const out = await tick({ writer: null, xClient: null, env: ON });
    assert.equal(out.status, 'ran');
    assert.equal(out.notes.length, 2);
    assert.ok(out.notes.every((n) => /^not configured: /.test(n)));
    assert.equal((await rows()).length, 0);
  });

  test('owner actions: edit re-runs the guard, add_news, regenerate, reject, errors', async () => {
    const w = fakeWriter();
    await tick({ writer: w, env: { ...ON, X_CHATTER_PER_DAY: '1' } });
    const id = Number((await rows())[0].id);

    let r = await adminAction(cfg, { action: 'edit', id, text: 'Only 3 sleeps left, to the moon!' });
    assert.equal(r.status, 200);
    assert.equal(r.body.post.status, 'blocked');
    assert.equal(r.body.post.guard.ok, false);
    assert.match(r.body.post.reasons, /number not in the facts: 3/);
    r = await adminAction(cfg, { action: 'edit', id, text: 'Just 26 sleeps left. Ho ho ho!' });
    assert.equal(r.body.post.status, 'draft');
    assert.deepEqual(r.body.post.guard, { ok: true, reasons: [], length: 30 });
    r = await approve(id);
    assert.equal(r.body.post.status, 'approved');
    assert.equal(r.body.post.approvedBy, 'owner');
    r = await adminAction(cfg, { action: 'edit', id, text: 'Just 26 sleeps left. Merry days!' });
    assert.equal(r.body.post.status, 'draft', 'an edited post needs a fresh approval');
    assert.equal(r.body.post.approvedBy, null);

    assert.equal((await adminAction(cfg, { action: 'regenerate', id })).status, 503, 'no writer: not configured');
    r = await adminAction(cfg, { action: 'regenerate', id }, { writer: w });
    assert.equal(r.body.post.text, goodText('chatter', r.body.post.facts));

    r = await adminAction(cfg, { action: 'add_news', note: 'The winners page now has a search box.' });
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { ok: false, error: 'not configured', missing: ['ANTHROPIC_API_KEY'] });
    r = await adminAction(cfg, { action: 'add_news', note: 'The winners page now has a search box.' }, { writer: w });
    assert.equal(r.status, 200);
    assert.equal(r.body.post.kind, 'site_news');
    assert.equal(r.body.post.sourceKey, `news:${r.body.post.id}`);
    assert.equal(r.body.post.status, 'draft');
    assert.equal(r.body.post.text, 'Santa says: The winners page now has a search box.');
    assert.equal((await adminAction(cfg, { action: 'add_news', note: 'x' }, { writer: w })).status, 400);

    assert.equal((await adminAction(cfg, { action: 'reject', id })).body.post.status, 'rejected');
    assert.equal((await approve(id)).status, 409);
    assert.equal((await withVersion('retry', id)).status, 409);
    assert.equal((await adminAction(cfg, { action: 'approve', id: 999999 })).status, 404);
    assert.equal((await adminAction(cfg, { action: 'approve', id: 'abc' })).status, 404);
    assert.equal((await adminAction(cfg, { action: 'drop_table' })).status, 400);
    assert.equal((await adminAction(cfg, { action: 'edit', id, text: '' })).status, 400);

    const list = await adminList(cfg, { ...ON }, NOW);
    assert.equal(list.status.mode, 'approve-first');
    assert.equal(list.status.configured, false);
    assert.equal(list.status.postedToday, 0);
    assert.equal(list.status.dailyCap, 8);
    assert.equal(list.posts.length, 2);
    assert.ok(list.posts.every((p) => !('_meta' in p.facts)));
  });

  // ---------- review fixes ----------

  test('expiry: chatter is never approved or posted on another Manila day', async () => {
    const w = fakeWriter();
    const x = fakeX();
    const env = { ...ON, X_DAILY_CAP: '9' }; // room for both chatter slots
    const evening = Date.UTC(2026, 10, 29, 14, 0, 0); // 22:00 Manila
    await tick({ writer: w, env, now: evening });
    const [a, b] = await byKind('chatter');
    assert.equal((await approve(a.id, { now: evening })).status, 200);
    // 00:10 the next Manila day: the approved one is not posted, the draft cannot be approved any more
    const nextDay = Date.UTC(2026, 10, 29, 16, 10, 0);
    const late = await approve(b.id, { now: nextDay });
    assert.equal(late.status, 409);
    assert.match(late.body.error, /^expired: written for another day/);
    const out = await tick({ writer: w, xClient: x, env, now: nextDay });
    assert.deepEqual(out.expired, [Number(a.id)]);
    assert.equal(x.posts.length, 0, '"26 sleeps" is not posted on the day it is 25');
    const after = await byKind('chatter');
    assert.deepEqual(after.slice(0, 2).map((r) => r.status), ['expired', 'expired']);
    assert.match(after[0].reasons, /another day/);
    assert.equal(after[0].approved_by, null);
    assert.equal((await withVersion('retry', a.id, { now: nextDay })).status, 409);
    assert.equal((await adminAction(cfg, { action: 'regenerate', id: Number(a.id) }, { writer: w, now: nextDay })).status, 409, 'an expired post is not rewritten');
  });

  test('expiry: roundups after X_ROUNDUP_HOURS x 2 and big-draw winners after 48 h are not posted', async () => {
    await seed();
    const w = fakeWriter();
    const x = fakeX();
    const env = { ...ON, X_CHATTER_PER_DAY: '0' };
    await tick({ writer: w, env });
    const [roundup] = await byKind('winners_roundup');
    const [tier] = await byKind('tier_winner');
    assert.equal((await approve(roundup.id)).status, 200);
    assert.equal((await approve(tier.id)).status, 200);
    // 8 hours later the roundup is still fine; one minute past that it expires. The big-draw winner is still fresh.
    const out = await tick({ writer: null, xClient: null, env, now: NOW + 8 * HOUR + 60_000 });
    assert.deepEqual(out.expired, [Number(roundup.id)]);
    assert.equal((await rowById(roundup.id)).status, 'expired');
    assert.equal((await rowById(tier.id)).status, 'approved');
    // 48 hours after the draw the winner post expires too, and nothing was posted
    const out2 = await tick({ writer: null, xClient: x, env, now: LAST - MIN10 + 48 * HOUR + 1 });
    assert.deepEqual(out2.expired, [Number(tier.id)]);
    assert.equal(x.posts.length, 0);
    assert.deepEqual((await rows()).map((r) => r.status), ['expired', 'expired']);
  });

  test('expiry: a stale unwritten row is dropped, not written', async () => {
    let fail = true;
    const w = fakeWriter((kind, f) => (fail ? new WriterError('rate_limited', 'Claude API rate limit', true) : goodText(kind, f)));
    await tick({ writer: w });
    let [row] = await rows();
    assert.equal(row.status, 'failed');
    assert.equal(row.text, null);
    fail = false;
    const nextDay = NOW + 24 * HOUR;
    const out = await tick({ writer: w, now: nextDay });
    assert.deepEqual(out.expired, [Number(row.id)]);
    assert.deepEqual(out.retried, [], 'yesterday\'s chatter is not written today');
    [row] = await rows();
    assert.equal(row.status, 'expired');
    assert.equal(row.text, null);
    assert.ok(w.calls.every((c) => c.facts.daysUntilChristmas !== 26 || w.calls.indexOf(c) === 0), 'the writer was not asked for the old day again');
    assert.deepEqual(out.created.map((c) => c.sourceKey), ['chatter:2026-11-30:1']);
  });

  test('drafting stays within the daily cap, and chatter is trimmed first', async () => {
    await seed();
    const w = fakeWriter();
    // cap 2: roundup and big-draw winner fit, chatter does not
    let out = await tick({ writer: w, env: { ...ON, X_DAILY_CAP: '2', X_CHATTER_PER_DAY: '6' } });
    assert.deepEqual(out.created.map((c) => c.kind), ['winners_roundup', 'tier_winner']);
    // later the same day there are new draws and a new winner, but the day's budget is used up
    await addDraw(LAST + 30 * MIN10, [['tenMinute', W1, '2000000000', 'paid'], ['daily', W2, '5000000000', 'paid']]);
    out = await tick({ writer: w, env: { ...ON, X_DAILY_CAP: '2', X_CHATTER_PER_DAY: '6' }, now: NOW + 11 * HOUR });
    assert.deepEqual(out.created, []);
    assert.equal((await rows()).length, 2);
    // the next Manila day has a fresh budget
    out = await tick({ writer: w, env: { ...ON, X_DAILY_CAP: '2', X_CHATTER_PER_DAY: '6' }, now: NOW + 13 * HOUR });
    assert.deepEqual(out.created.map((c) => c.kind), ['winners_roundup', 'tier_winner']);

    // defaults (cap 8, a roundup every 4 hours): only one of the two requested chatter posts is drafted
    await q(`TRUNCATE $S.x_posts RESTART IDENTITY`, [], cfg);
    await tick({ writer: w, now: Date.UTC(2026, 10, 29, 14, 0, 0) });
    assert.equal((await byKind('chatter')).length, 1);
    // cap 0: nothing is drafted at all
    await q(`TRUNCATE $S.x_posts RESTART IDENTITY`, [], cfg);
    assert.deepEqual((await tick({ writer: w, env: { ...ON, X_DAILY_CAP: '0' } })).created, []);
  });

  test('approved_by: automatically approved rows go back to draft when X_AUTOPOST is off, and are never posted', async () => {
    await seed();
    const w = fakeWriter();
    const auto = { ...ON, X_AUTOPOST: 'true' };
    await tick({ writer: w, xClient: null, env: auto }); // automatic mode, but X is not connected yet
    assert.deepEqual((await rows()).map((r) => [r.status, r.approved_by]), [['approved', 'auto'], ['approved', 'auto'], ['approved', 'auto']]);
    // a row approved before the column existed has no approved_by
    await q(`UPDATE $S.x_posts SET approved_by = NULL WHERE id = 2`, [], cfg);
    const x = fakeX();
    const out = await tick({ writer: w, xClient: x, env: ON }); // the owner switched back to approve-first
    assert.equal(x.posts.length, 0, 'nothing the owner did not approve is posted');
    assert.deepEqual(out.posted, []);
    assert.match(out.notes.join(' | '), /3 automatically approved post\(s\) went back to draft/);
    assert.deepEqual((await rows()).map((r) => [r.status, r.approved_by]), [['draft', null], ['draft', null], ['draft', null]]);
    // the owner approves one: only that one goes out
    const [first] = await rows();
    assert.equal((await approve(first.id)).status, 200);
    const out2 = await tick({ writer: w, xClient: x, env: ON });
    assert.deepEqual(out2.posted.map((p) => p.id), [Number(first.id)]);
    assert.equal(x.posts.length, 1);
    // defence in depth: even a row forced to 'approved' with approved_by 'auto' is not claimed in approve-first mode
    await q(`UPDATE $S.x_posts SET status = 'approved', approved_by = 'auto' WHERE id = 3`, [], cfg);
    await tick({ writer: w, xClient: x, env: ON });
    assert.equal(x.posts.length, 1);
    assert.equal((await rowById(3)).status, 'draft');
  });

  test('payout facts: awards with status none are left out, paid and unpaid amounts are explicit', async () => {
    await addDraw(LAST - 3 * MIN10, [['tenMinute', W1, '1500000000', 'paid']]);
    await addDraw(LAST - 2 * MIN10, [['tenMinute', W2, '3000000000', 'owed'], ['daily', W2, '5000000000', 'paid']]);
    await addDraw(LAST - MIN10, [['tenMinute', W3, '100000', 'none'], ['daily', W3, '200000', 'none']]);
    await addDraw(LAST, [['tenMinute', W3, '9000000000', 'none'], ['christmas', W1, '7000000000', 'sending']]);
    const w = fakeWriter();
    await tick({ writer: w, env: { ...ON, X_CHATTER_PER_DAY: '0', X_TOKEN_SYMBOL: 'CLMS' } });
    const [roundup] = await byKind('winners_roundup');
    const f = roundup.facts;
    assert.equal(f.drawCount, 2, 'the count covers the same rows as the totals');
    assert.equal(f.totalPrizes, '4.5 ANT');
    assert.equal(f.paidOut, '1.5 ANT');
    assert.equal(f.notYetPaid, '3 ANT');
    assert.equal(f.nothingPaidYet, undefined);
    assert.equal(f.allPaidOut, undefined);
    assert.deepEqual(f.biggestWin, { wallet: '9xQe…VFin', prize: '3 ANT' }, 'the 9 ANT award that is not paid out is not the biggest win');
    assert.equal(f.prizeSymbol, 'ANT');
    assert.equal(f.tokenSymbol, 'CLMS');
    assert.match(f.note, /without a payable prize are not counted/);
    assert.equal(roundup.source_key, `roundup:${LAST - 3 * MIN10}-${LAST}`, 'the window still covers every draw');

    const tiers = await byKind('tier_winner');
    assert.deepEqual(tiers.map((r) => [r.source_key, r.facts.payoutStatus]), [[`tier:${LAST - 2 * MIN10}:daily`, 'paid'], [`tier:${LAST}:christmas`, 'awaiting payout']]);
    assert.ok(tiers.every((r) => r.facts.prizeSymbol === 'ANT'));

    // nothing paid at all
    await q(`TRUNCATE $S.x_posts RESTART IDENTITY`, [], cfg);
    await q(`UPDATE $S.payouts SET status = 'owed' WHERE status = 'paid'`, [], cfg);
    await tick({ writer: w, env: { ...ON, X_CHATTER_PER_DAY: '0' } });
    const [unpaid] = await byKind('winners_roundup');
    assert.equal(unpaid.facts.paidOut, '0 ANT');
    assert.equal(unpaid.facts.notYetPaid, '4.5 ANT');
    assert.equal(unpaid.facts.nothingPaidYet, true);

    // only awards that are not paid out: no roundup at all
    await q(`TRUNCATE $S.x_posts RESTART IDENTITY`, [], cfg);
    await q(`UPDATE $S.payouts SET status = 'none' WHERE tier = 'tenMinute'`, [], cfg);
    await tick({ writer: w, env: { ...ON, X_CHATTER_PER_DAY: '0' } });
    assert.equal((await byKind('winners_roundup')).length, 0);
  });

  test('a rejected row is not revived by a write that started before the rejection', async () => {
    const w = fakeWriter();
    await tick({ writer: w, env: { ...ON, X_CHATTER_PER_DAY: '1' } });
    const [row] = await rows();
    const id = Number(row.id);
    // the owner rejects while the writer is still busy with a regenerate
    const slow = { async write({ kind, facts }) { await adminAction(cfg, { action: 'reject', id }); return { text: 'A brand new thought.', kind, usedFacts: Object.keys(facts) }; } };
    const r = await adminAction(cfg, { action: 'regenerate', id }, { writer: slow });
    assert.equal(r.body.post.status, 'rejected');
    assert.equal(r.body.post.text, row.text, 'the old text stays');
    // the same for the scheduler: a row edited mid-write keeps the owner's text
    const fresh = (await q(`INSERT INTO $S.x_posts (kind, source_key, facts, status) VALUES ('site_news', 'news:slow', '{"note":"hello there"}', 'draft') RETURNING *`, [], cfg))[0];
    const editor = { async write({ kind, facts }) { await adminAction(cfg, { action: 'edit', id: Number(fresh.id), text: 'The owner wrote this.' }); return { text: 'The writer wrote this.', kind, usedFacts: Object.keys(facts) }; } };
    assert.equal(await generateRow(cfg, editor, fresh, { autoApprove: true }), 'unchanged');
    const after = await rowById(fresh.id);
    assert.equal(after.text, 'The owner wrote this.');
    assert.equal(after.status, 'draft');
    // and an untouched row is saved as before
    assert.equal(await generateRow(cfg, fakeWriter(), after), 'draft');
    assert.equal((await rowById(fresh.id)).text, 'Santa says: hello there');
  });

  test('daily cap is enforced in the claim: ticks at the same moment cannot go over it', async () => {
    await addApproved(8);
    const xs = [fakeX(), fakeX(), fakeX(), fakeX(), fakeX()];
    const env = { ...ON, X_DAILY_CAP: '3' };
    const outs = await Promise.all(xs.map((x) => tick({ xClient: x, env })));
    const sent = xs.flatMap((x) => x.posts);
    assert.equal(sent.length, 3, 'five ticks at once post three in total');
    assert.equal(new Set(sent).size, 3, 'and never the same post twice');
    assert.equal(outs.reduce((n, o) => n + o.posted.length, 0), 3);
    assert.equal((await rows()).filter((r) => r.status === 'posted').length, 3);
    assert.equal((await rows()).filter((r) => r.status === 'approved').length, 5);
  });

  test('daily cap: a failure without a clear answer today counts toward the cap', async () => {
    await addApproved(3);
    const env = { ...ON, X_DAILY_CAP: '2' };
    const x = fakeX([{ ok: false, kind: 'ambiguous', detail: 'network: TimeoutError' }]);
    let out = await tick({ xClient: x, env });
    assert.equal(out.postedToday, 1, 'it may be on the timeline, so it counts');
    assert.equal((await rowById(1)).maybe_posted, true);
    out = await tick({ xClient: x, env });
    assert.equal(out.posted.length, 1);
    assert.equal(out.postedToday, 2);
    out = await tick({ xClient: x, env, now: NOW + HOUR });
    assert.equal(out.posted.length, 0, 'the cap of 2 is reached with one sure post and one unsure one');
    assert.equal(x.posts.length, 2);
    // a clear rejection does not count
    await q(`TRUNCATE $S.x_posts RESTART IDENTITY`, [], cfg);
    await addApproved(2);
    const x2 = fakeX([{ ok: false, kind: 'rejected', status: 403, detail: 'duplicate content' }]);
    out = await tick({ xClient: x2, env: { ...ON, X_DAILY_CAP: '1' } });
    assert.equal(out.postedToday, 1);
    assert.deepEqual((await rows()).map((r) => r.status), ['failed', 'posted']);
    // the next day the unsure one no longer counts
    assert.equal((await adminList(cfg, ON, NOW + 24 * HOUR)).status.postedToday, 0);
  });

  test('approve and retry are bound to the text the owner read', async () => {
    const w = fakeWriter();
    await tick({ writer: w, env: { ...ON, X_CHATTER_PER_DAY: '1' } });
    const [row] = await rows();
    const id = Number(row.id);
    const seen = new Date(row.updated_at).toISOString();
    // no version, or a made-up one
    for (const updatedAt of [undefined, '', 'yesterday', 12345, '2020-01-01T00:00:00.000Z']) {
      const r = await adminAction(cfg, { action: 'approve', id, updatedAt });
      assert.equal(r.status, 409);
      assert.equal(r.body.error, CHANGED);
    }
    assert.equal(CHANGED, 'the post changed, read it again');
    // another tab edits the post after this one loaded it
    await new Promise((resolve) => setTimeout(resolve, 5));
    await adminAction(cfg, { action: 'edit', id, text: 'Just 26 sleeps left. Ho ho ho!' });
    let r = await adminAction(cfg, { action: 'approve', id, updatedAt: seen });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, CHANGED);
    assert.equal((await rowById(id)).status, 'draft', 'the edited text was not approved unseen');
    // after reading it again the approval goes through
    r = await approve(id);
    assert.equal(r.status, 200);
    assert.equal(r.body.post.text, 'Just 26 sleeps left. Ho ho ho!');

    // retry: same rule
    const x = fakeX([{ ok: false, kind: 'rejected', status: 403, detail: 'duplicate content' }]);
    await tick({ writer: w, xClient: x, env: { ...ON, X_CHATTER_PER_DAY: '1' } });
    const failed = await rowById(id);
    assert.equal(failed.status, 'failed');
    r = await adminAction(cfg, { action: 'retry', id, updatedAt: seen });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, CHANGED);
    assert.equal((await rowById(id)).status, 'failed');
    r = await withVersion('retry', id);
    assert.equal(r.status, 200);
    assert.equal(r.body.post.status, 'approved');
    assert.equal(r.body.post.approvedBy, 'owner');
  });
});
