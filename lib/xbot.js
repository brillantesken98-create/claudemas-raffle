// Santa Claude on X: decides which posts are due, drafts them with the writer, runs the guard,
// stores them in x_posts and posts the approved ones. Approve-first unless X_AUTOPOST === 'true'.
// The writer and the X client are passed in, so tests run with fakes and nothing here needs keys.
import { ensureSchema, num, q, tx } from './db.js';
import { checkPost, SITE_URLS } from './xbot-guard.js';
import { anthropicConfigured, WriterError } from './xbot-writer.js';
import { xMissingKeys } from './xbot-x.js';

const HOUR = 3_600_000;
const MANILA_OFFSET = 8 * HOUR; // UTC+8, no daylight saving
const MAX_DRAFTS_PER_TICK = 4;
const MAX_POSTS_PER_TICK = 2;
const TIER_FRESH_MS = 48 * HOUR;
const TRANSIENT = 'writer-transient: ';
export const WINNERS_URL = SITE_URLS[1];
export const CHANGED = 'the post changed, read it again';

export const CHATTER_TOPICS = Object.freeze([
  'wrapping presents badly but with love',
  'the reindeer and their opinions',
  'cookies and milk left out by the fire',
  'checking the list twice',
  'snow on the cottage roof',
  'the elves in the workshop',
  'untangling the fairy lights',
  'the smell of a Christmas tree',
  'writing letters to Santa',
  'a quiet evening by the fireplace',
  'Christmas songs stuck in the head',
  'being kind to someone today',
]);

function intSetting(v, fallback, min, max) {
  if (typeof v !== 'string' || !/^\d{1,4}$/.test(v.trim())) return fallback;
  const n = Number(v.trim());
  return n >= min && n <= max ? n : fallback;
}

export function xbotSettings(env = process.env) {
  const missing = [...(anthropicConfigured(env) ? [] : ['ANTHROPIC_API_KEY']), ...xMissingKeys(env)];
  const dailyCap = intSetting(env.X_DAILY_CAP, 8, 0, 50);
  const roundupHours = intSetting(env.X_ROUNDUP_HOURS, 4, 1, 48);
  const chatterRequested = intSetting(env.X_CHATTER_PER_DAY, 2, 0, 6);
  // A day's drafts must fit the cap: roundups and one big-draw winner come first, chatter gets what is left.
  const chatterPerDay = Math.max(0, Math.min(chatterRequested, dailyCap - Math.ceil(24 / roundupHours) - 1));
  const sym = typeof env.X_TOKEN_SYMBOL === 'string' ? env.X_TOKEN_SYMBOL.trim().replace(/^\$/, '') : '';
  return {
    enabled: env.X_ENABLED === 'true',
    autopost: env.X_AUTOPOST === 'true',
    dailyCap,
    roundupHours,
    chatterPerDay,
    chatterRequested,
    tokenSymbol: /^[A-Za-z0-9]{1,12}$/.test(sym) ? sym : null,
    writerConfigured: anthropicConfigured(env),
    xConfigured: xMissingKeys(env).length === 0,
    missing,
  };
}

/** Exact decimal string of a base-unit amount, thousands separated, trailing zeros dropped. */
export function formatUnits(raw, decimals) {
  const v = BigInt(raw);
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 30) throw new Error('invalid decimals');
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(d + 1, '0');
  const whole = s.slice(0, s.length - d).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = d ? s.slice(s.length - d).replace(/0+$/, '') : '';
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

export function shortWallet(w) {
  const s = String(w);
  return s.length > 9 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s;
}

export function manilaDay(now) {
  return new Date(now + MANILA_OFFSET).toISOString().slice(0, 10);
}

export function manilaDayStart(now) {
  return Math.floor((now + MANILA_OFFSET) / (24 * HOUR)) * 24 * HOUR - MANILA_OFFSET;
}

/** Whole days from today (Manila) to the next December 25; 0 on Christmas Day. */
export function daysUntilChristmas(now) {
  const [y, m, d] = manilaDay(now).split('-').map(Number);
  const today = Date.UTC(y, m - 1, d);
  let xmas = Date.UTC(y, 11, 25);
  if (today > xmas) xmas = Date.UTC(y + 1, 11, 25);
  return Math.round((xmas - today) / (24 * HOUR));
}

const symbolOf = (row) => (row.prize_mint ? row.prize_symbol || 'TOKEN' : 'SOL');

function prizeText(row) {
  if (row.prize_lamports === null || row.prize_lamports === undefined) return null;
  const decimals = row.prize_mint ? row.prize_decimals : 9;
  if (decimals === null || decimals === undefined) return null;
  return `${formatUnits(row.prize_lamports, decimals)} ${symbolOf(row)}`;
}

/** Facts without the bookkeeping under _meta: what the writer sees and what the guard checks against. */
export function publicFacts(facts) {
  const { _meta, ...rest } = facts || {};
  return rest;
}

/**
 * Why a time-bound row must no longer be written, approved or posted, or null while it is still fresh.
 * Chatter belongs to its own Manila day, a roundup lives for X_ROUNDUP_HOURS x 2, a big-draw winner for 48 h.
 */
export function expiryReason(row, now, s) {
  const facts = row.facts || {};
  const meta = facts._meta || {};
  if (row.kind === 'chatter') {
    const day = /^chatter:(\d{4}-\d{2}-\d{2}):/.exec(String(row.source_key || ''))?.[1] ?? meta.day;
    if (day !== manilaDay(now)) return 'expired: written for another day';
    const days = daysUntilChristmas(now);
    const same = days === 0 ? facts.isChristmasDay === true && facts.daysUntilChristmas === undefined : facts.daysUntilChristmas === days && !facts.isChristmasDay;
    return same ? null : 'expired: the days until Christmas changed';
  }
  if (row.kind === 'winners_roundup') {
    const end = num(meta.windowEnd);
    return end === null || !Number.isFinite(end) || now - end > s.roundupHours * 2 * HOUR ? 'expired: the roundup is out of date' : null;
  }
  if (row.kind === 'tier_winner') {
    const drawId = num(meta.drawId);
    return drawId === null || !Number.isFinite(drawId) || now - drawId > TIER_FRESH_MS ? 'expired: the draw was more than 48 hours ago' : null;
  }
  return null;
}

// ---------- which posts are due ----------

/** The prize rules as plain sentences (the numbers in them are the only rule numbers a post may use). */
function ruleFacts(cfg) {
  const r = cfg.rules || {};
  const ten = r.tenMinutePct ?? 15;
  const fundPct = r.christmasFundPct ?? 5;
  const out = ['a draw runs every 10 minutes', `each 10-minute winner gets ${ten}% of the pool`];
  if (fundPct > 0) out.push(`${fundPct}% of the pool goes into the Christmas fund at every draw`, 'the Christmas Day winner gets the whole Christmas fund');
  return out;
}

/**
 * The Christmas fund right now as an exact "<number> <symbol>" amount in the asset of `assetRow` (a draws row),
 * or null when it is empty or cannot be read. Same ledger as lib/draw.js: contributions minus awards taken out.
 */
async function christmasFundText(cfg, assetRow) {
  try {
    const r = await q(
      `SELECT (COALESCE(SUM(christmas_contrib), 0) - COALESCE(SUM(christmas_award), 0))::text AS fund FROM $S.draws
        WHERE status IN ('running', 'done') AND prize_mint IS NOT DISTINCT FROM $1`,
      [assetRow.prize_mint ?? null],
      cfg,
    );
    const fund = BigInt(r[0].fund);
    return fund > 0n ? prizeText({ ...assetRow, prize_lamports: fund.toString() }) : null;
  } catch {
    return null;
  }
}

/** The Christmas fund for chatter posts, in the asset of the latest finished draw. */
async function chatterFundFact(cfg) {
  try {
    const last = await q(`SELECT prize_mint, prize_symbol, prize_decimals FROM $S.draws WHERE status = 'done' ORDER BY draw_id DESC LIMIT 1`, [], cfg);
    if (!last.length) return {};
    const fund = await christmasFundText(cfg, last[0]);
    return fund ? { christmasFundSoFar: fund } : {};
  } catch {
    return {};
  }
}

async function dueRoundup(cfg, s, now) {
  const last = await q(
    `SELECT (facts->'_meta'->>'toDrawId')::bigint AS to_id, (facts->'_meta'->>'windowEnd')::bigint AS window_end
       FROM $S.x_posts WHERE kind = 'winners_roundup' ORDER BY id DESC LIMIT 1`,
    [],
    cfg,
  );
  const lastTo = last[0] ? num(last[0].to_id) : null;
  const lastEnd = last[0] ? num(last[0].window_end) : null;
  if (lastEnd !== null && now - lastEnd < s.roundupHours * HOUR) return [];
  const from = lastTo === null ? now - s.roundupHours * HOUR : Math.max(lastTo, now - 24 * HOUR);
  const rows = await q(
    `SELECT w.draw_id, w.winner, w.prize_lamports, d.prize_mint, d.prize_symbol, d.prize_decimals, p.status AS payout_status
       FROM $S.winners w
       JOIN $S.draws d ON d.draw_id = w.draw_id
       LEFT JOIN $S.payouts p ON p.draw_id = w.draw_id AND p.tier = w.tier
      WHERE w.tier = 'tenMinute' AND d.status = 'done' AND w.draw_id > $1 AND w.draw_id <= $2
      ORDER BY w.draw_id`,
    [from, now],
    cfg,
  );
  if (!rows.length) return [];
  const groups = new Map();
  for (const r of rows) {
    const key = r.prize_mint || 'SOL';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const main = [...groups.values()].sort((a, b) => b.length - a.length)[0];
  // One set of rows for the count, the totals and the biggest win: awards with a known amount that are payable.
  // Payout status 'none' means the award was below the minimum and nothing is sent, so it is not a prize to report.
  const counted = main.filter((r) => prizeText(r) !== null && r.payout_status !== 'none');
  if (!counted.length) return [];
  const sample = counted[0];
  const unit = (raw) => prizeText({ ...sample, prize_lamports: raw });
  let total = 0n;
  let paid = 0n;
  let biggest = counted[0];
  for (const r of counted) {
    const v = BigInt(r.prize_lamports);
    total += v;
    if (r.payout_status === 'paid') paid += v;
    if (v > BigInt(biggest.prize_lamports)) biggest = r;
  }
  const notes = [];
  if (groups.size > 1) notes.push('some draws in this window paid in another asset and are not in the totals');
  if (counted.length < main.length) notes.push('draws without a payable prize are not counted');
  const fromId = num(rows[0].draw_id);
  const toId = num(rows[rows.length - 1].draw_id);
  const fund = await christmasFundText(cfg, sample);
  const facts = {
    drawCount: counted.length,
    totalPrizes: unit(total),
    paidOut: unit(paid),
    notYetPaid: unit(total - paid),
    ...(paid === 0n ? { nothingPaidYet: true } : {}),
    ...(paid === total && total > 0n ? { allPaidOut: true } : {}),
    biggestWin: BigInt(biggest.prize_lamports) > 0n ? { wallet: shortWallet(biggest.winner), prize: prizeText(biggest) } : null,
    prizeSymbol: symbolOf(sample),
    ...(s.tokenSymbol ? { tokenSymbol: s.tokenSymbol } : {}),
    ...(notes.length ? { note: notes.join('; ') } : {}),
    rules: ruleFacts(cfg),
    ...(fund ? { christmasFundSoFar: fund } : {}),
    url: WINNERS_URL,
    _meta: { fromDrawId: fromId, toDrawId: toId, windowEnd: now },
  };
  return [{ kind: 'winners_roundup', sourceKey: `roundup:${fromId}-${toId}`, facts }];
}

async function dueTierWinners(cfg, s, now) {
  const rows = await q(
    `SELECT w.draw_id, w.tier, w.winner, w.prize_lamports, d.prize_mint, d.prize_symbol, d.prize_decimals, p.status AS payout_status
       FROM $S.winners w
       JOIN $S.draws d ON d.draw_id = w.draw_id
       LEFT JOIN $S.payouts p ON p.draw_id = w.draw_id AND p.tier = w.tier
      WHERE w.tier IN ('daily', 'christmas') AND d.status = 'done' AND w.draw_id > $1 AND w.draw_id <= $2
        AND p.status IS DISTINCT FROM 'none'
        AND NOT EXISTS (SELECT 1 FROM $S.x_posts x WHERE x.source_key = 'tier:' || w.draw_id || ':' || w.tier)
      ORDER BY w.draw_id LIMIT 3`,
    [now - TIER_FRESH_MS, now],
    cfg,
  );
  return rows.map((r) => {
    const prize = prizeText(r);
    return {
      kind: 'tier_winner',
      sourceKey: `tier:${num(r.draw_id)}:${r.tier}`,
      facts: {
        tier: r.tier,
        drawName: r.tier === 'christmas' ? 'the Christmas draw' : 'the daily draw',
        wallet: shortWallet(r.winner),
        prize: prize ?? 'prize to confirm',
        ...(prize === null ? { prizeToConfirm: true } : {}),
        payoutStatus: r.payout_status === 'paid' ? 'paid' : 'awaiting payout',
        prizeSymbol: symbolOf(r),
        ...(s.tokenSymbol ? { tokenSymbol: s.tokenSymbol } : {}),
        url: WINNERS_URL,
        _meta: { drawId: num(r.draw_id) },
      },
    };
  });
}

function dueChatter(s, now) {
  const day = manilaDay(now);
  const hour = new Date(now + MANILA_OFFSET).getUTCHours();
  const dayNumber = Math.floor((now + MANILA_OFFSET) / (24 * HOUR));
  const out = [];
  for (let n = 1; n <= s.chatterPerDay; n++) {
    const dueHour = 9 + Math.floor(((n - 1) * 12) / s.chatterPerDay); // spread between 09:00 and 21:00 Manila
    if (hour < dueHour) continue;
    const days = daysUntilChristmas(now);
    out.push({
      kind: 'chatter',
      sourceKey: `chatter:${day}:${n}`,
      facts: {
        topic: CHATTER_TOPICS[(dayNumber * 5 + n) % CHATTER_TOPICS.length],
        ...(days === 0 ? { isChristmasDay: true } : { daysUntilChristmas: days }),
        _meta: { day },
      },
    });
  }
  return out;
}

// ---------- drafting ----------

const SCHEDULED = `kind <> 'site_news'`;
const ts = (n) => `to_timestamp($${n}::double precision / 1000)`;

async function reserve(cfg, c, now) {
  const r = await q(
    `INSERT INTO $S.x_posts (kind, source_key, facts, status, created_at, updated_at) VALUES ($1, $2, $3::jsonb, 'draft', ${ts(4)}, now())
     ON CONFLICT (source_key) DO NOTHING RETURNING *`,
    [c.kind, c.sourceKey, JSON.stringify(c.facts), now],
    cfg,
  );
  return r[0] || null;
}

const iso = (v) => new Date(v).toISOString();
// updated_at is compared at millisecond precision: that is what a row carries once it has been read into JavaScript.
const SAME_VERSION = (n) => `date_trunc('milliseconds', updated_at) = $${n}::timestamptz`;

/**
 * Writes the row's text with the writer and runs the guard. One rewrite with the failure reasons, then 'blocked'.
 * The result is saved only if the row is still exactly as it was read (same status, same updated_at): a row the
 * owner rejected, edited or approved while the writer was busy is left alone. Returns the new status or 'unchanged'.
 */
export async function generateRow(cfg, writer, row, { autoApprove = false } = {}) {
  const facts = publicFacts(row.facts);
  const save = (status, text, reasons, error) =>
    q(
      `UPDATE $S.x_posts SET status = $2, text = $3, reasons = $4, error = $5, tweet_id = NULL, approved_by = $6, updated_at = now(),
              writer_attempts = writer_attempts + 1
        WHERE id = $1 AND status = $7 AND status NOT IN ('posted', 'posting') AND ${SAME_VERSION(8)} RETURNING id`,
      [row.id, status, text, reasons, error, status === 'approved' ? 'auto' : null, row.status, iso(row.updated_at)],
      cfg,
    ).then((r) => (r.length ? status : 'unchanged'));
  let feedback;
  let draft;
  let check;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      draft = await writer.write({ kind: row.kind, facts, feedback });
    } catch (e) {
      const known = e instanceof WriterError;
      if (known && e.code === 'refusal') return save('blocked', null, 'writer: the model declined to write this post', null);
      const msg = known ? e.message : 'writer failed';
      return save('failed', null, null, `${known && e.transient ? TRANSIENT : 'writer: '}${msg}`.slice(0, 300));
    }
    check = checkPost(draft.text, facts);
    if (check.ok) return save(autoApprove ? 'approved' : 'draft', draft.text, null, null);
    feedback = { text: draft.text, reasons: check.reasons };
  }
  return save('blocked', draft.text, check.reasons.join('; ').slice(0, 1000), null);
}

// ---------- the tick ----------

const defaultState = { rateLimitedUntil: 0 };

// What counts toward the daily cap: posts made today, posts being made right now, and attempts made today that
// ended without a clear answer from X (they may be on the timeline).
const COUNTED_TODAY = (n) =>
  `((status = 'posted' AND posted_at >= ${ts(n)}) OR status = 'posting' OR (maybe_posted AND status <> 'posted' AND attempted_at >= ${ts(n)}))`;

export async function postedToday(cfg, now) {
  const r = await q(`SELECT count(*)::int AS n FROM $S.x_posts WHERE ${COUNTED_TODAY(1)}`, [manilaDayStart(now)], cfg);
  return r[0].n;
}

/** Marks stale time-bound rows 'expired' so they are never written, approved or posted. Returns their ids. */
async function expireStale(cfg, s, now) {
  const rows = await q(
    `SELECT id, kind, source_key, facts, status FROM $S.x_posts
      WHERE kind IN ('chatter', 'winners_roundup', 'tier_winner')
        AND (status IN ('draft', 'approved', 'blocked') OR (status = 'failed' AND text IS NULL))
      ORDER BY id LIMIT 200`,
    [],
    cfg,
  );
  const out = [];
  for (const row of rows) {
    const reason = expiryReason(row, now, s);
    if (!reason) continue;
    const r = await q(
      `UPDATE $S.x_posts SET status = 'expired', reasons = $2, approved_by = NULL, updated_at = now() WHERE id = $1 AND status = $3 RETURNING id`,
      [row.id, reason, row.status],
      cfg,
    );
    if (r.length) out.push(num(row.id));
  }
  return out;
}

/**
 * One scheduler run. Safe to call as often as you like: every draft has a unique source_key and
 * every post is claimed with an atomic status change before the X call.
 */
export async function runTick({ cfg, env = process.env, now = Date.now(), writer = null, xClient = null, state = defaultState, staleMs = 300_000 }) {
  const s = xbotSettings(env);
  if (!s.enabled) return { ok: true, status: 'disabled' };
  await ensureSchema(cfg);
  const out = {
    ok: true,
    status: 'ran',
    mode: s.autopost ? 'automatic' : 'approve-first',
    created: [],
    retried: [],
    expired: [],
    autoApproved: 0,
    posted: [],
    failed: [],
    notes: [],
  };

  // A post that was claimed but never resolved (crash mid-call) may or may not be on X: never retried automatically,
  // and it keeps counting toward the day's cap.
  await q(
    `UPDATE $S.x_posts SET status = 'failed', maybe_posted = true, updated_at = now(),
            error = 'interrupted while posting: check the X timeline before you retry'
      WHERE status = 'posting' AND updated_at < now() - interval '10 minutes'`,
    [],
    cfg,
  );

  // Approve-first: a row that only the bot approved (X_AUTOPOST was on earlier, or a row from before approved_by
  // existed) goes back to the owner's queue. Only rows the owner approved can be posted in this mode.
  if (!s.autopost) {
    const back = await q(
      `UPDATE $S.x_posts SET status = 'draft', approved_by = NULL, updated_at = now()
        WHERE status = 'approved' AND approved_by IS DISTINCT FROM 'owner' RETURNING id`,
      [],
      cfg,
    );
    if (back.length) out.notes.push(`${back.length} automatically approved post(s) went back to draft: approve-first is on`);
  }

  out.expired = await expireStale(cfg, s, now);

  if (!writer) {
    out.notes.push('not configured: ANTHROPIC_API_KEY is missing, no drafts were written');
  } else {
    let budget = MAX_DRAFTS_PER_TICK;
    // Unwritten rows from earlier ticks first (a crashed tick, or a passing Claude API error), at most two per tick.
    // Stale ones were expired just above, so nothing out of date is written here.
    {
      const stale = await q(
        `SELECT * FROM $S.x_posts
          WHERE text IS NULL AND ((status = 'draft' AND updated_at < now() - make_interval(secs => $1::double precision / 1000))
             OR (status = 'failed' AND error LIKE $2 AND writer_attempts < 5))
          ORDER BY writer_attempts, id LIMIT $3`,
        [staleMs, `${TRANSIENT}%`, 2],
        cfg,
      );
      for (const row of stale) {
        if (expiryReason(row, now, s)) continue;
        budget--;
        out.retried.push({ id: num(row.id), kind: row.kind, status: await generateRow(cfg, writer, row, { autoApprove: s.autopost }) });
      }
    }
    // Never draft more scheduled posts in a Manila day than can be posted that day. The order below is the priority.
    const made = await q(`SELECT count(*)::int AS n FROM $S.x_posts WHERE ${SCHEDULED} AND created_at >= ${ts(1)}`, [manilaDayStart(now)], cfg);
    let room = s.dailyCap - made[0].n;
    if (room > 0) {
      const chatter = dueChatter(s, now);
      if (chatter.length) {
        const fundFact = await chatterFundFact(cfg);
        for (const c of chatter) Object.assign(c.facts, { ...fundFact, _meta: c.facts._meta });
      }
      const candidates = [...(await dueRoundup(cfg, s, now)), ...(await dueTierWinners(cfg, s, now)), ...chatter];
      for (const c of candidates) {
        if (budget <= 0 || room <= 0) break;
        const row = await reserve(cfg, c, now);
        if (!row) continue; // already drafted by an earlier (or concurrent) tick
        budget--;
        room--;
        out.created.push({ id: num(row.id), kind: c.kind, sourceKey: c.sourceKey, status: await generateRow(cfg, writer, row, { autoApprove: s.autopost }) });
      }
    }
  }

  if (s.autopost) {
    const drafts = await q(`SELECT * FROM $S.x_posts WHERE status = 'draft' AND text IS NOT NULL ORDER BY id LIMIT 20`, [], cfg);
    for (const row of drafts) {
      if (expiryReason(row, now, s)) continue;
      const check = checkPost(row.text, publicFacts(row.facts));
      const r = await q(
        `UPDATE $S.x_posts SET status = $2, reasons = $3, approved_by = $4, updated_at = now()
          WHERE id = $1 AND status = 'draft' AND ${SAME_VERSION(5)} RETURNING id`,
        [row.id, check.ok ? 'approved' : 'blocked', check.ok ? null : check.reasons.join('; ').slice(0, 1000), check.ok ? 'auto' : null, iso(row.updated_at)],
        cfg,
      );
      if (r.length && check.ok) out.autoApproved++;
    }
  }

  if (!xClient) {
    out.notes.push(`not configured: ${xMissingKeys(env).join(', ') || 'X client'} missing, nothing was posted`);
    return out;
  }
  if (state.rateLimitedUntil > now) {
    out.notes.push('X rate limit: waiting for the reset time');
    return out;
  }
  out.postedToday = await postedToday(cfg, now);
  out.dailyCap = s.dailyCap;
  const dayStart = manilaDayStart(now);
  for (let i = 0; i < MAX_POSTS_PER_TICK && out.postedToday < s.dailyCap; i++) {
    // Claim and cap check in one transaction behind an advisory lock: two ticks can neither take the same row
    // nor both take "the last slot" of the day. The cap is counted after the lock is held.
    const [, claimed] = await tx(
      [
        [`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${cfg.schema}.x_posts.claim`]],
        [
          `UPDATE $S.x_posts SET status = 'posting', attempts = attempts + 1, updated_at = now(), attempted_at = ${ts(1)}
            WHERE id = (SELECT id FROM $S.x_posts WHERE status = 'approved' AND ($4::boolean OR approved_by = 'owner') ORDER BY id LIMIT 1)
              AND status = 'approved'
              AND (SELECT count(*) FROM $S.x_posts WHERE ${COUNTED_TODAY(2)}) < $3::int
            RETURNING *`,
          [now, dayStart, s.dailyCap, s.autopost],
        ],
      ],
      cfg,
    );
    const row = claimed[0];
    if (!row) break;
    const id = num(row.id);
    const stale = expiryReason(row, now, s);
    if (stale) {
      await q(`UPDATE $S.x_posts SET status = 'expired', reasons = $2, approved_by = NULL, updated_at = now() WHERE id = $1`, [row.id, stale], cfg);
      out.expired.push(id);
      continue;
    }
    const check = checkPost(row.text, publicFacts(row.facts));
    if (!check.ok) {
      await q(
        `UPDATE $S.x_posts SET status = 'blocked', reasons = $2, approved_by = NULL, updated_at = now() WHERE id = $1`,
        [row.id, check.reasons.join('; ').slice(0, 1000)],
        cfg,
      );
      out.failed.push({ id, reason: 'blocked by the guard' });
      continue;
    }
    const r = await xClient.post(row.text);
    if (r.ok) {
      await q(
        `UPDATE $S.x_posts SET status = 'posted', tweet_id = $2, error = NULL, updated_at = now(),
                posted_at = to_timestamp($3::double precision / 1000) WHERE id = $1`,
        [row.id, r.id, now],
        cfg,
      );
      out.posted.push({ id, tweetId: r.id });
    } else if (r.kind === 'rate_limited') {
      // Nothing was posted: back to 'approved', try again on a later tick after the reset time.
      await q(`UPDATE $S.x_posts SET status = 'approved', updated_at = now() WHERE id = $1`, [row.id], cfg);
      state.rateLimitedUntil = r.resetAt && r.resetAt > now ? r.resetAt : now + 15 * 60_000;
      out.notes.push('X rate limit: the post stays approved and is tried again later');
      break;
    } else {
      const ambiguous = r.kind !== 'rejected';
      const error = ambiguous
        ? `no clear answer from X (${r.detail || 'unknown'}): check the X timeline before you retry`
        : `X rejected the post (${r.status})${r.detail ? `: ${r.detail}` : ''}`;
      // Without a clear answer the post may be on X: it counts toward today's cap.
      await q(
        `UPDATE $S.x_posts SET status = 'failed', error = $2, maybe_posted = maybe_posted OR $3::boolean, updated_at = now() WHERE id = $1`,
        [row.id, error.slice(0, 300), ambiguous],
        cfg,
      );
      out.failed.push({ id, reason: r.kind });
      if (r.kind === 'ambiguous') break; // X may be down: stop for this tick
    }
  }
  out.postedToday = await postedToday(cfg, now);
  return out;
}

// ---------- owner console (api/x-admin.js) ----------

function publicRow(r) {
  const facts = publicFacts(r.facts);
  const guard = r.text ? checkPost(r.text, facts) : { ok: false, reasons: ['not written yet'], length: 0 };
  return {
    id: num(r.id),
    kind: r.kind,
    sourceKey: r.source_key,
    facts,
    text: r.text,
    status: r.status,
    approvedBy: r.approved_by ?? null,
    reasons: r.reasons,
    tweetId: r.tweet_id,
    error: r.error,
    attempts: num(r.attempts),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    postedAt: r.posted_at,
    guard,
  };
}

export async function adminList(cfg, env = process.env, now = Date.now()) {
  await ensureSchema(cfg);
  const s = xbotSettings(env);
  const rows = await q(`SELECT * FROM $S.x_posts ORDER BY id DESC LIMIT 60`, [], cfg);
  return {
    ok: true,
    status: {
      enabled: s.enabled,
      mode: s.autopost ? 'automatic' : 'approve-first',
      dailyCap: s.dailyCap,
      postedToday: await postedToday(cfg, now),
      roundupHours: s.roundupHours,
      chatterPerDay: s.chatterPerDay,
      chatterRequested: s.chatterRequested,
      configured: s.missing.length === 0,
      writerConfigured: s.writerConfigured,
      xConfigured: s.xConfigured,
      missing: s.missing,
    },
    posts: rows.map(publicRow),
  };
}

const reply = (status, body) => ({ status, body });
const notConfigured = (missing) => reply(503, { ok: false, error: 'not configured', missing });

async function loadRow(cfg, id) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const r = await q(`SELECT * FROM $S.x_posts WHERE id = $1`, [id], cfg);
  return r[0] || null;
}

/** True when the updatedAt the client read is the row's current updated_at (to the millisecond). */
function sameVersion(row, updatedAt) {
  if (typeof updatedAt !== 'string' || updatedAt.length > 40) return false;
  const t = Date.parse(updatedAt);
  return Number.isFinite(t) && t === new Date(row.updated_at).getTime();
}

/** Runs one owner action. Returns { status, body } for the HTTP layer. Nothing here posts to X. */
export async function adminAction(cfg, body, { env = process.env, writer = null, now = Date.now() } = {}) {
  await ensureSchema(cfg);
  const s = xbotSettings(env);
  const action = body?.action;
  const done = async (id, extra = {}) => reply(200, { ok: true, post: publicRow(await loadRow(cfg, id)), ...extra });

  if (action === 'add_news') {
    const note = typeof body.note === 'string' ? body.note.replace(/\s+/g, ' ').trim() : '';
    if (note.length < 3 || note.length > 500) return reply(400, { ok: false, error: 'note must be 3 to 500 characters' });
    if (!writer) return notConfigured(['ANTHROPIC_API_KEY']);
    const table = `"${cfg.schema}".x_posts`;
    const ins = await q(
      `WITH n AS (SELECT nextval(pg_get_serial_sequence($1, 'id')) AS id)
       INSERT INTO $S.x_posts (id, kind, source_key, facts, status)
       SELECT n.id, 'site_news', 'news:' || n.id, $2::jsonb, 'draft' FROM n RETURNING *`,
      [table, JSON.stringify({ note, url: SITE_URLS[0] })],
      cfg,
    );
    await generateRow(cfg, writer, ins[0]);
    return done(num(ins[0].id));
  }

  if (!['approve', 'reject', 'edit', 'regenerate', 'retry'].includes(action)) return reply(400, { ok: false, error: 'unknown action' });
  const id = Number(body.id);
  const row = await loadRow(cfg, id);
  if (!row) return reply(404, { ok: false, error: 'post not found' });
  const wrongState = () => reply(409, { ok: false, error: `not possible while the post is ${row.status}` });
  const changed = () => reply(409, { ok: false, error: CHANGED });
  const guard = () => checkPost(row.text, publicFacts(row.facts));
  const blockedReasons = (c) => c.reasons.join('; ').slice(0, 1000);
  const version = iso(row.updated_at);
  // A time-bound post that is out of date is closed for good instead of being approved, retried or rewritten.
  const expire = async () => {
    const reason = expiryReason(row, now, s);
    if (!reason) return null;
    await q(
      `UPDATE $S.x_posts SET status = 'expired', reasons = $2, approved_by = NULL, updated_at = now() WHERE id = $1 AND status = $3`,
      [id, reason, row.status],
      cfg,
    );
    return reply(409, { ok: false, error: reason });
  };

  if (action === 'approve') {
    if (row.status !== 'draft') return wrongState();
    // The approval is for the text the owner read: the row must not have changed since the page loaded it.
    if (!sameVersion(row, body.updatedAt)) return changed();
    const expired = await expire();
    if (expired) return expired;
    const c = guard();
    if (!c.ok) {
      await q(`UPDATE $S.x_posts SET status = 'blocked', reasons = $2, updated_at = now() WHERE id = $1 AND status = 'draft'`, [id, blockedReasons(c)], cfg);
      return reply(409, { ok: false, error: 'blocked by the guard', reasons: c.reasons });
    }
    const r = await q(
      `UPDATE $S.x_posts SET status = 'approved', approved_by = 'owner', reasons = NULL, updated_at = now()
        WHERE id = $1 AND status = 'draft' AND ${SAME_VERSION(2)} RETURNING id`,
      [id, version],
      cfg,
    );
    return r.length ? done(id) : changed();
  }

  if (action === 'reject') {
    const r = await q(
      `UPDATE $S.x_posts SET status = 'rejected', approved_by = NULL, updated_at = now()
        WHERE id = $1 AND status IN ('draft', 'approved', 'blocked', 'failed') RETURNING id`,
      [id],
      cfg,
    );
    return r.length ? done(id) : wrongState();
  }

  if (action === 'edit') {
    const text = typeof body.text === 'string' ? body.text.normalize('NFC').trim() : '';
    if (!text || text.length > 1000) return reply(400, { ok: false, error: 'text must be 1 to 1000 characters' });
    const c = checkPost(text, publicFacts(row.facts));
    // An edited post always goes back to 'draft' (or 'blocked'): it needs a fresh approval.
    const r = await q(
      `UPDATE $S.x_posts SET text = $2, status = $3, reasons = $4, error = NULL, approved_by = NULL, updated_at = now()
        WHERE id = $1 AND status IN ('draft', 'approved', 'blocked', 'failed') RETURNING id`,
      [id, text, c.ok ? 'draft' : 'blocked', c.ok ? null : blockedReasons(c)],
      cfg,
    );
    return r.length ? done(id) : wrongState();
  }

  if (action === 'regenerate') {
    if (!['draft', 'approved', 'blocked', 'failed', 'rejected'].includes(row.status)) return wrongState();
    const expired = await expire();
    if (expired) return expired;
    if (!writer) return notConfigured(['ANTHROPIC_API_KEY']);
    await generateRow(cfg, writer, row);
    return done(id);
  }

  // retry: a failed post goes back to 'approved' and is sent on the next tick.
  if (row.status !== 'failed') return wrongState();
  if (!sameVersion(row, body.updatedAt)) return changed();
  const expired = await expire();
  if (expired) return expired;
  if (!row.text) {
    if (!writer) return notConfigured(['ANTHROPIC_API_KEY']);
    await generateRow(cfg, writer, row);
    return done(id);
  }
  const c = guard();
  if (!c.ok) {
    await q(`UPDATE $S.x_posts SET status = 'blocked', reasons = $2, updated_at = now() WHERE id = $1 AND status = 'failed'`, [id, blockedReasons(c)], cfg);
    return reply(409, { ok: false, error: 'blocked by the guard', reasons: c.reasons });
  }
  const r = await q(
    `UPDATE $S.x_posts SET status = 'approved', approved_by = 'owner', error = NULL, updated_at = now()
      WHERE id = $1 AND status = 'failed' AND ${SAME_VERSION(2)} RETURNING id`,
    [id, version],
    cfg,
  );
  const missing = xMissingKeys(env);
  return r.length ? done(id, missing.length ? { note: `not configured: ${missing.join(', ')} missing, it will not be posted yet` } : {}) : changed();
}
