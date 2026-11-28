import { neon } from '@neondatabase/serverless';
import { loadConfig } from './config.js';

let sqlFn = null;
let sqlUrl = null;
const schemaReady = new Map();

function getSql(cfg) {
  if (!cfg.databaseUrl) throw new Error('DATABASE_URL is not set');
  if (!sqlFn || sqlUrl !== cfg.databaseUrl) {
    sqlFn = neon(cfg.databaseUrl);
    sqlUrl = cfg.databaseUrl;
  }
  return sqlFn;
}

/**
 * Parameterised query. `$S.` in the text is replaced by the validated, quoted schema name
 * (the only interpolation; DB_SCHEMA is checked against /^[a-z_][a-z0-9_]*$/ in loadConfig).
 */
export async function q(text, params = [], cfg = loadConfig()) {
  const sql = getSql(cfg);
  return sql.query(text.replaceAll('$S.', `"${cfg.schema}".`), params);
}

/**
 * Several statements in one transaction (one HTTP round trip, not interactive). Each entry is [text, params].
 * Returns one row array per statement.
 */
export async function tx(statements, cfg = loadConfig()) {
  const sql = getSql(cfg);
  return sql.transaction(statements.map(([text, params = []]) => sql.query(text.replaceAll('$S.', `"${cfg.schema}".`), params)));
}

const X_STATUSES = `'draft','approved','posting','posted','rejected','blocked','failed','expired'`;

const DDL = [
  `CREATE SCHEMA IF NOT EXISTS "$SCHEMA"`,
  `CREATE TABLE IF NOT EXISTS $S.draws (
    draw_id BIGINT PRIMARY KEY,
    status TEXT NOT NULL,
    lease_until TIMESTAMPTZ,
    snapshot_slot BIGINT,
    snapshot_hash TEXT,
    ticket_count INT,
    tickets JSONB,
    seed_slot BIGINT,
    seed_blockhash TEXT,
    pool_lamports BIGINT,
    tiers TEXT[],
    network TEXT,
    mint TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS $S.winners (
    draw_id BIGINT NOT NULL,
    tier TEXT NOT NULL,
    winner TEXT NOT NULL,
    ticket_index INT NOT NULL,
    prize_lamports BIGINT,
    PRIMARY KEY (draw_id, tier)
  )`,
  `CREATE TABLE IF NOT EXISTS $S.payouts (
    id BIGSERIAL PRIMARY KEY,
    draw_id BIGINT NOT NULL,
    tier TEXT NOT NULL,
    winner TEXT NOT NULL,
    lamports BIGINT NOT NULL,
    status TEXT NOT NULL,
    signature TEXT,
    raw_tx TEXT,
    blockhash TEXT,
    last_valid_block_height BIGINT,
    attempts INT NOT NULL DEFAULT 0,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (draw_id, tier)
  )`,
  `CREATE INDEX IF NOT EXISTS winners_winner_idx ON $S.winners (winner)`,
  `CREATE INDEX IF NOT EXISTS payouts_status_idx ON $S.payouts (status)`,
  `CREATE INDEX IF NOT EXISTS draws_status_idx ON $S.draws (status)`,
  `ALTER TABLE $S.draws ADD COLUMN IF NOT EXISTS commit_slot BIGINT`,
  `CREATE INDEX IF NOT EXISTS draws_tickets_gin ON $S.draws USING GIN (tickets)`,
  // Prize asset per draw (NULL mint = SOL; rows from before this column existed are SOL).
  // *_lamports columns hold base units of that asset.
  `ALTER TABLE $S.draws ADD COLUMN IF NOT EXISTS prize_mint TEXT`,
  `ALTER TABLE $S.draws ADD COLUMN IF NOT EXISTS prize_symbol TEXT`,
  `ALTER TABLE $S.draws ADD COLUMN IF NOT EXISTS prize_decimals INT`,
  `ALTER TABLE $S.payouts ADD COLUMN IF NOT EXISTS mint TEXT`,
  // Christmas fund ledger and the rules each draw was settled with (all saved with the pool, base units of the
  // draw's prize asset). christmas_contrib: moved into the fund by this draw. christmas_award: taken out of the
  // fund by this (Christmas) draw. Fund = SUM(christmas_contrib) - SUM(christmas_award) per asset.
  // NULL percentages = a draw from before these columns (old rules: 20%, no fund).
  `ALTER TABLE $S.draws ADD COLUMN IF NOT EXISTS christmas_contrib BIGINT`,
  `ALTER TABLE $S.draws ADD COLUMN IF NOT EXISTS christmas_award BIGINT`,
  `ALTER TABLE $S.draws ADD COLUMN IF NOT EXISTS ten_minute_pct NUMERIC`,
  `ALTER TABLE $S.draws ADD COLUMN IF NOT EXISTS christmas_fund_pct NUMERIC`,
  `ALTER TABLE $S.draws ADD COLUMN IF NOT EXISTS daily_pct NUMERIC`,
  // Santa Claude's X posts (lib/xbot.js). source_key makes every scheduler tick idempotent.
  // 'posting' is the short claim state while the X call is in flight.
  `CREATE TABLE IF NOT EXISTS $S.x_posts (
    id BIGSERIAL PRIMARY KEY,
    kind TEXT NOT NULL,
    source_key TEXT NOT NULL UNIQUE,
    facts JSONB NOT NULL DEFAULT '{}'::jsonb,
    text TEXT,
    status TEXT NOT NULL CONSTRAINT x_posts_status_check CHECK (status IN (${X_STATUSES})),
    reasons TEXT,
    tweet_id TEXT,
    error TEXT,
    attempts INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    posted_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS x_posts_status_idx ON $S.x_posts (status)`,
  `ALTER TABLE $S.x_posts ADD COLUMN IF NOT EXISTS writer_attempts INT NOT NULL DEFAULT 0`,
  // 'expired' was added after the table shipped: swap the status check in one statement.
  `ALTER TABLE $S.x_posts DROP CONSTRAINT IF EXISTS x_posts_status_check,
     ADD CONSTRAINT x_posts_status_check CHECK (status IN (${X_STATUSES}))`,
  // Who approved the row: 'owner' (the /admin console) or 'auto' (X_AUTOPOST). Only 'owner' rows post in approve-first mode.
  `ALTER TABLE $S.x_posts ADD COLUMN IF NOT EXISTS approved_by TEXT`,
  // When the last X call for the row started, and whether that call may have reached X without a clear answer.
  `ALTER TABLE $S.x_posts ADD COLUMN IF NOT EXISTS attempted_at TIMESTAMPTZ`,
  `ALTER TABLE $S.x_posts ADD COLUMN IF NOT EXISTS maybe_posted BOOLEAN NOT NULL DEFAULT false`,
];

export async function ensureSchema(cfg = loadConfig()) {
  const key = `${cfg.databaseUrl}|${cfg.schema}`;
  if (!schemaReady.has(key)) {
    const p = (async () => {
      for (const stmt of DDL) {
        const text = stmt.replaceAll('$SCHEMA', cfg.schema);
        try {
          await q(text, [], cfg);
        } catch (e) {
          // concurrent CREATE ... IF NOT EXISTS can race on catalog uniqueness; retry once
          if (/duplicate key|already exists/i.test(String(e?.message))) await q(text, [], cfg);
          else throw e;
        }
      }
    })();
    schemaReady.set(key, p);
    p.catch(() => schemaReady.delete(key));
  }
  return schemaReady.get(key);
}

/** Converts BIGINT strings from Postgres to numbers (all values here are < 2^53). */
export function num(v) {
  return v === null || v === undefined ? null : Number(v);
}
