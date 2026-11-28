// Santa Claude on X: pure unit tests (no database, no network, no keys).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import adminHandler, { adminSecret, clientAddress, createFailureLimiter, failures } from '../api/x-admin.js';
import tickHandler from '../api/x-tick.js';
import { BANNED, checkPost, weightedLength } from '../lib/xbot-guard.js';
import { buildRequest, clientOptions, createWriter, DEFAULT_MODEL, PERSONA, transientStatus, WriterError } from '../lib/xbot-writer.js';
import { createXClient, hmacSha1, oauthHeader, percentEncode, signatureBaseString, signingKey, TWEETS_URL } from '../lib/xbot-x.js';
import { daysUntilChristmas, expiryReason, formatUnits, manilaDay, manilaDayStart, shortWallet, xbotSettings } from '../lib/xbot.js';
import { createAppServer } from '../server.mjs';

const URL = 'https://claudemasraffle.fun/#winners';
const FACTS = {
  drawCount: 24,
  totalPrizes: '1,250.50 ANT',
  biggestWin: { wallet: '7eZp…fhyz', prize: '300 ANT' },
  rules: ['a draw runs every 10 minutes', 'each 10-minute winner gets 15% of the pool', '5% of the pool goes into the Christmas fund at every draw'],
  christmasFundSoFar: '6.09878 ANT',
  url: URL,
};
const reasons = (text, facts = FACTS) => checkPost(text, facts).reasons.join(' | ');

// ---------- weighted length ----------

test('weighted length: plain text counts 1 per character', () => {
  assert.equal(weightedLength('Ho ho ho!'), 9);
});

test('weighted length: every link counts 23, with a scheme or bare', () => {
  assert.equal(weightedLength(`See ${URL}`), 4 + 23);
  assert.equal(weightedLength('See https://claudemasraffle.fun/a/very/long/path/that/goes/on/and/on/and/on'), 4 + 23);
  assert.equal(weightedLength('See claudemasraffle.fun'), 4 + 23);
  assert.equal(weightedLength(`${URL} and ${URL}`), 23 + 5 + 23);
});

test('weighted length: emoji, CJK and the ellipsis count 2', () => {
  assert.equal(weightedLength('🎅'), 2);
  assert.equal(weightedLength('日本'), 4);
  assert.equal(weightedLength('a…b'), 4);
  assert.equal(weightedLength('café'), 4);
});

test('guard: 280 passes and 281 fails by the weighted count', () => {
  const tail = ` ${URL}`; // 1 + 23
  assert.equal(checkPost('a'.repeat(256) + tail, FACTS).length, 280);
  assert.equal(checkPost('a'.repeat(256) + tail, FACTS).ok, true);
  const over = checkPost('a'.repeat(257) + tail, FACTS);
  assert.equal(over.ok, false);
  assert.match(over.reasons[0], /too long: 281/);
});

// ---------- facts ----------

test('guard: a post that uses only the facts passes', () => {
  const r = checkPost(`Ho ho ho! 24 draws since my last note, 1,250.50 ANT in prizes. Biggest: 7eZp…fhyz with 300 ANT 🎁 ${URL}`, FACTS);
  assert.deepEqual(r.reasons, []);
  assert.equal(r.ok, true);
});

test('guard: numbers are compared by value (separators, trailing zeros)', () => {
  assert.equal(reasons('1250.5 ANT across 24 draws'), '');
  assert.equal(reasons('1,250.5 ANT'), '');
});

test('guard: a number that is not in the facts fails', () => {
  assert.match(reasons('25 draws today!'), /number not in the facts: 25/);
  assert.match(reasons('7eZp…fhyz won 301 ANT'), /number not in the facts: 301/);
  assert.match(reasons('24 draws, 2 winners twice'), /number not in the facts: 2/);
});

test('guard: rule facts allow "10", "15%" and "5%", and a percent is not a plain number', () => {
  assert.equal(reasons('A draw every 10 minutes, and 15% of the pool each time.'), '');
  assert.equal(reasons('And 5% of the pool goes into the Christmas fund at every draw.'), '');
  assert.match(reasons('20% of the pool each time'), /number not in the facts: 20%/, 'the old rule is no longer a fact');
  assert.match(reasons('15 lucky elves'), /number not in the facts: 15/);
  assert.equal(reasons('The Christmas fund holds 6.09878 ANT so far.'), '', 'the fund total is an exact amount fact');
  assert.match(reasons('The Christmas fund holds 7 ANT so far.'), /7/);
  assert.match(reasons('50% of the pool'), /number not in the facts: 50%/);
  assert.match(reasons('every 10 minutes', { topic: 'snow' }), /number not in the facts: 10/);
});

test('guard: wallets must come from the facts, full or shortened', () => {
  assert.equal(reasons('Well done 7eZp…fhyz!'), '');
  assert.equal(reasons('Well done 7eZp...fhyz!'), '');
  assert.match(reasons('Well done 9xQe…Wd3K!'), /wallet not in the facts: 9xQe…Wd3K/);
  assert.match(reasons('Well done 7eZp7Q8hZLkihVuPYEQPGjKw6pQYNTWCoTkNCuMqfhyz!'), /wallet not in the facts/);
  const full = { winner: '7eZp7Q8hZLkihVuPYEQPGjKw6pQYNTWCoTkNCuMqfhyz' };
  assert.equal(reasons('Well done 7eZp7Q8hZLkihVuPYEQPGjKw6pQYNTWCoTkNCuMqfhyz!', full), '');
});

test('guard: ordinary words joined by an ellipsis are not wallets', () => {
  assert.equal(reasons('Wait...what a night. Well…then, cocoa!'), '');
});

// ---------- phrases, mentions, hashtags, links, Anthropic ----------

test('guard: banned phrases fail, in any case', () => {
  const samples = [
    'Winning is GUARANTEED', 'A guarantee from Santa', 'Free money for all', 'This is going 100x', 'Not financial advice',
    'Buy now, friends', 'We are going to the moon', 'Pure profit', 'Time to invest', 'A fine investment',
    'The price is up', 'Big gains ahead', 'Get rich with Santa', 'Last chance to join', "Don't miss out", 'Passive income by the fire',
  ];
  for (const s of samples) assert.match(reasons(s), /banned phrase/, s);
  assert.ok(BANNED.length >= 8);
});

test('guard: friendly Christmas words are not banned', () => {
  assert.equal(reasons('The prize sleigh is packed and the elves are proud. Cookies by the fire tonight!'), '');
});

test('guard: no @mentions, at most one hashtag', () => {
  assert.match(reasons('Thanks @elonmusk'), /@mention/);
  assert.equal(reasons('Merry days ahead #Claudemas'), '');
  assert.match(reasons('Merry #Claudemas #Christmas'), /too many hashtags: 2/);
  assert.equal(reasons(`One tag #Claudemas ${URL}`), ''); // the #winners in the link is not a hashtag
});

test('guard: only the site links are allowed', () => {
  assert.equal(reasons('Come by https://claudemasraffle.fun'), '');
  assert.equal(reasons('Come by claudemasraffle.fun/#winners.'), '');
  assert.match(reasons('Come by https://evil.example/claim'), /link not allowed/);
  assert.match(reasons('Come by bit.ly/santa'), /link not allowed/);
  assert.match(reasons('Come by https://claudemasraffle.fun.evil.example'), /link not allowed/);
});

test('guard: "Anthropic" only inside the exact disclaimer', () => {
  assert.equal(reasons('I am an AI character, not affiliated with Anthropic.'), '');
  assert.match(reasons('Made with love by Anthropic'), /mentions Anthropic/);
  assert.match(reasons('Not affiliated with Anthropic, but Anthropic says hi'), /mentions Anthropic/);
});

test('guard: empty or missing text fails', () => {
  assert.equal(checkPost('', FACTS).ok, false);
  assert.equal(checkPost(null, FACTS).ok, false);
  assert.equal(checkPost('   ', FACTS).ok, false);
});

// ---------- OAuth 1.0a (vector published in X's "Creating a signature" docs) ----------

const DOC = {
  url: 'https://api.x.com/1.1/statuses/update.json',
  params: {
    status: 'Hello Ladies + Gentlemen, a signed OAuth request!',
    include_entities: 'true',
    oauth_consumer_key: 'xvz1evFS4wEEPTGEFPHBog',
    oauth_nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: '1318622958',
    oauth_token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
    oauth_version: '1.0',
  },
  consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
  tokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
  base:
    'POST&https%3A%2F%2Fapi.x.com%2F1.1%2Fstatuses%2Fupdate.json&include_entities%3Dtrue%26oauth_consumer_key%3Dxvz1evFS4wEEPTGEFPHBog%26oauth_nonce%3DkYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg%26oauth_signature_method%3DHMAC-SHA1%26oauth_timestamp%3D1318622958%26oauth_token%3D370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb%26oauth_version%3D1.0%26status%3DHello%2520Ladies%2520%252B%2520Gentlemen%252C%2520a%2520signed%2520OAuth%2520request%2521',
  signingKey: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw&LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
  signatureHex: '2ECF778498996D0DDA905DC7177C75073F3FCD4E',
};

test('oauth: percent encoding follows RFC 3986', () => {
  assert.equal(percentEncode('Ladies + Gentlemen'), 'Ladies%20%2B%20Gentlemen');
  assert.equal(percentEncode('An encoded string!'), 'An%20encoded%20string%21');
  assert.equal(percentEncode('Dogs, Cats & Mice'), 'Dogs%2C%20Cats%20%26%20Mice');
  assert.equal(percentEncode('☃'), '%E2%98%83');
  assert.equal(percentEncode("-._~!*'()"), '-._~%21%2A%27%28%29');
});

test('oauth: signature base string matches the published example', () => {
  assert.equal(signatureBaseString('post', DOC.url, DOC.params), DOC.base);
});

test('oauth: signing key and HMAC-SHA1 signature match the published example', () => {
  const key = signingKey(DOC.consumerSecret, DOC.tokenSecret);
  assert.equal(key, DOC.signingKey);
  const sig = hmacSha1(DOC.base, key);
  assert.equal(Buffer.from(sig, 'base64').toString('hex').toUpperCase(), DOC.signatureHex);
});

test('oauth: the header for a JSON post signs only the oauth parameters', () => {
  const creds = { apiKey: 'ck', apiSecret: 'cs', accessToken: 'at', accessSecret: 'as' };
  const h = oauthHeader({ method: 'POST', url: TWEETS_URL, creds, nonce: 'abc', timestamp: 1700000000 });
  assert.match(h, /^OAuth oauth_consumer_key="ck", oauth_nonce="abc", oauth_signature="[^"]+", oauth_signature_method="HMAC-SHA1", oauth_timestamp="1700000000", oauth_token="at", oauth_version="1\.0"$/);
  const expected = hmacSha1(
    signatureBaseString('POST', TWEETS_URL, {
      oauth_consumer_key: 'ck', oauth_nonce: 'abc', oauth_signature_method: 'HMAC-SHA1',
      oauth_timestamp: '1700000000', oauth_token: 'at', oauth_version: '1.0',
    }),
    'cs&as',
  );
  assert.ok(h.includes(`oauth_signature="${percentEncode(expected)}"`));
});

// ---------- X client (fake fetch) ----------

const X_ENV = { X_API_KEY: 'ck', X_API_SECRET: 'cs', X_ACCESS_TOKEN: 'at', X_ACCESS_SECRET: 'as' };
const jsonRes = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

test('x client: no client without all four keys', () => {
  assert.equal(createXClient({}), null);
  assert.equal(createXClient({ ...X_ENV, X_ACCESS_SECRET: ' ' }), null);
});

test('x client: 201 returns the post id and sends a signed JSON request', async () => {
  const calls = [];
  const x = createXClient(X_ENV, { fetchImpl: async (url, init) => (calls.push({ url, init }), jsonRes(201, { data: { id: '1234567890', text: 'hi' } })) });
  assert.deepEqual(await x.post('Ho ho ho'), { ok: true, id: '1234567890' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.x.com/2/tweets');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, '{"text":"Ho ho ho"}');
  assert.match(calls[0].init.headers.Authorization, /^OAuth oauth_consumer_key="ck".*oauth_signature="/);
  assert.ok(!calls[0].init.headers.Authorization.includes('cs'), 'secrets are never sent');
});

test('x client: 429 reports the reset time and nothing else', async () => {
  const x = createXClient(X_ENV, { fetchImpl: async () => jsonRes(429, { title: 'Too Many Requests' }, { 'x-rate-limit-reset': '1800000000' }) });
  assert.deepEqual(await x.post('a'), { ok: false, kind: 'rate_limited', resetAt: 1800000000000 });
});

test('x client: another 4xx is a clear rejection; network errors and 5xx are ambiguous', async () => {
  const rej = await createXClient(X_ENV, { fetchImpl: async () => jsonRes(403, { detail: 'You are not allowed to create a Tweet with duplicate content.' }) }).post('a');
  assert.equal(rej.kind, 'rejected');
  assert.equal(rej.status, 403);
  const net = await createXClient(X_ENV, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }).post('a');
  assert.equal(net.kind, 'ambiguous');
  const down = await createXClient(X_ENV, { fetchImpl: async () => new Response('bad gateway', { status: 502 }) }).post('a');
  assert.equal(down.kind, 'ambiguous');
  const odd = await createXClient(X_ENV, { fetchImpl: async () => jsonRes(200, {}) }).post('a');
  assert.equal(odd.kind, 'ambiguous');
});

// ---------- writer (fake Claude client) ----------

const fakeClaude = (impl) => {
  const calls = [];
  return { calls, beta: { messages: { create: async (params) => (calls.push(params), impl(params)) } } };
};
const answer = (obj, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(obj) }] });

test('writer: no writer without ANTHROPIC_API_KEY, and importing needs no key', () => {
  assert.equal(createWriter({}), null);
  assert.equal(createWriter({ ANTHROPIC_API_KEY: '  ' }), null);
});

test('writer: request shape follows the Claude API docs', () => {
  const r = buildRequest({ model: DEFAULT_MODEL, kind: 'chatter', facts: { topic: 'snow', daysUntilChristmas: 26 } });
  assert.equal(r.model, 'claude-opus-5-5');
  assert.equal(r.max_tokens, 16000);
  assert.deepEqual(r.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(r.fallbacks, 'default');
  assert.deepEqual(r.thinking, { type: 'adaptive' });
  assert.equal(r.output_config.effort, 'low');
  assert.equal(r.output_config.format.type, 'json_schema');
  assert.deepEqual(r.output_config.format.schema.required, ['text', 'kind', 'usedFacts']);
  assert.equal(r.output_config.format.schema.additionalProperties, false);
  assert.deepEqual(r.system, [{ type: 'text', text: PERSONA, cache_control: { type: 'ephemeral' } }]);
  assert.equal(r.messages.length, 1);
  assert.match(r.messages[0].content, /"daysUntilChristmas":26/);
  assert.ok(!PERSONA.includes('26'), 'volatile facts stay out of the cached persona');
});

test('writer: persona carries the hard rules', () => {
  for (const s of ['Santa Claude', 'CLAUDEMAS RAFFLE', 'not affiliated with Anthropic', '270 characters', 'Never invent', 'No financial advice', 'one hashtag', '@mention']) {
    assert.ok(PERSONA.includes(s), s);
  }
});

test('writer: returns the parsed post and passes guard feedback on a rewrite', async () => {
  const c = fakeClaude(() => answer({ text: '  Snow on the roof tonight.  ', kind: 'chatter', usedFacts: ['topic'] }));
  const w = createWriter({ X_BOT_MODEL: 'claude-sonnet-5-5' }, { client: c });
  assert.equal(w.model, 'claude-sonnet-5-5');
  const out = await w.write({ kind: 'chatter', facts: { topic: 'snow' }, feedback: { text: 'old', reasons: ['number not in the facts: 5'] } });
  assert.deepEqual(out, { text: 'Snow on the roof tonight.', kind: 'chatter', usedFacts: ['topic'] });
  assert.equal(c.calls[0].model, 'claude-sonnet-5-5');
  assert.match(c.calls[0].messages[0].content, /number not in the facts: 5/);
});

test('writer: stop_reason is checked before the content is read', async () => {
  const cases = [['refusal', 'refusal'], ['max_tokens', 'max_tokens'], ['pause_turn', 'bad_output']];
  for (const [stop, code] of cases) {
    const w = createWriter({}, { client: fakeClaude(() => ({ stop_reason: stop, content: [] })) });
    await assert.rejects(w.write({ kind: 'chatter', facts: {} }), (e) => e instanceof WriterError && e.code === code && e.transient === (stop === 'max_tokens'));
  }
  const w = createWriter({}, { client: fakeClaude(() => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] })) });
  await assert.rejects(w.write({ kind: 'chatter', facts: {} }), (e) => e.code === 'bad_output');
});

test('writer: typed SDK errors map to codes, most specific first', async () => {
  const thrower = (err) => createWriter({}, { client: fakeClaude(() => { throw err; }) });
  const h = new Headers();
  await assert.rejects(thrower(new Anthropic.RateLimitError(429, {}, 'slow down', h)).write({ kind: 'chatter', facts: {} }), (e) => e.code === 'rate_limited' && e.transient);
  await assert.rejects(thrower(new Anthropic.APIConnectionError({ message: 'down' })).write({ kind: 'chatter', facts: {} }), (e) => e.code === 'connection' && e.transient);
  await assert.rejects(thrower(new Anthropic.AuthenticationError(401, {}, 'bad key', h)).write({ kind: 'chatter', facts: {} }), (e) => e.code === 'api_error' && !e.transient && !/bad key/.test(e.message));
  await assert.rejects(thrower(new Anthropic.InternalServerError(500, {}, 'oops', h)).write({ kind: 'chatter', facts: {} }), (e) => e.code === 'api_error' && e.transient);
  await assert.rejects(thrower(new Anthropic.APIError(408, {}, 'request timeout', h)).write({ kind: 'chatter', facts: {} }), (e) => e.code === 'api_error' && e.transient);
  await assert.rejects(thrower(new Anthropic.ConflictError(409, {}, 'conflict', h)).write({ kind: 'chatter', facts: {} }), (e) => e.code === 'api_error' && e.transient);
  await assert.rejects(thrower(new Anthropic.BadRequestError(400, {}, 'bad', h)).write({ kind: 'chatter', facts: {} }), (e) => e.code === 'api_error' && !e.transient);
  await assert.rejects(thrower(new Anthropic.APIConnectionTimeoutError()).write({ kind: 'chatter', facts: {} }), (e) => e.code === 'connection' && e.transient);
});

test('writer: the client has an explicit 60 s timeout and one retry', () => {
  assert.deepEqual(clientOptions({ ANTHROPIC_API_KEY: ' test-key ' }), { apiKey: 'test-key', timeout: 60000, maxRetries: 1 });
  const client = new Anthropic(clientOptions({ ANTHROPIC_API_KEY: 'test-key' }));
  assert.equal(client.timeout, 60000);
  assert.equal(client.maxRetries, 1);
  assert.deepEqual([408, 409, 500, 529].map(transientStatus), [true, true, true, true]);
  assert.deepEqual([0, 400, 401, 403, 404, 413, 422].map(transientStatus), [false, false, false, false, false, false, false]);
});

// ---------- helpers and settings ----------

test('helpers: exact amounts, short wallets, Manila days', () => {
  assert.equal(formatUnits('1250500000000', 9), '1,250.5');
  assert.equal(formatUnits(1n, 9), '0.000000001');
  assert.equal(formatUnits('9007199254740993000000000', 9), '9,007,199,254,740,993');
  assert.equal(formatUnits('42', 0), '42');
  assert.equal(shortWallet('7eZp7Q8hZLkihVuPYEQPGjKw6pQYNTWCoTkNCuMqfhyz'), '7eZp…fhyz');
  const lateUtc = Date.UTC(2026, 10, 29, 17, 0, 0); // 01:00 on Nov 30 in Manila
  assert.equal(manilaDay(lateUtc), '2026-11-30');
  assert.equal(manilaDayStart(lateUtc), Date.UTC(2026, 10, 29, 16, 0, 0));
  assert.equal(daysUntilChristmas(lateUtc), 25);
  assert.equal(daysUntilChristmas(Date.UTC(2026, 11, 24, 16, 0, 0)), 0);
  assert.equal(daysUntilChristmas(Date.UTC(2026, 11, 25, 16, 0, 0)), 364);
});

test('settings: safe defaults, everything off', () => {
  const s = xbotSettings({});
  assert.equal(s.enabled, false);
  assert.equal(s.autopost, false);
  assert.equal(s.dailyCap, 8);
  assert.equal(s.roundupHours, 4);
  assert.equal(s.chatterRequested, 2);
  assert.equal(s.chatterPerDay, 1, 'chatter is trimmed so a day of drafts fits the cap: 6 roundups + 1 big draw + 1 chatter = 8');
  assert.equal(xbotSettings({ X_DAILY_CAP: '9' }).chatterPerDay, 2);
  assert.equal(xbotSettings({ X_DAILY_CAP: '5' }).chatterPerDay, 0);
  assert.equal(xbotSettings({ X_DAILY_CAP: '20', X_CHATTER_PER_DAY: '6' }).chatterPerDay, 6);
  assert.equal(xbotSettings({ X_ROUNDUP_HOURS: '12' }).chatterPerDay, 2);
  assert.equal(xbotSettings({ X_TOKEN_SYMBOL: '$CLMS' }).tokenSymbol, 'CLMS');
  assert.equal(xbotSettings({ X_TOKEN_SYMBOL: 'not a symbol' }).tokenSymbol, null);
  assert.deepEqual(s.missing, ['ANTHROPIC_API_KEY', 'X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_SECRET']);
  assert.equal(xbotSettings({ X_ENABLED: 'TRUE', X_AUTOPOST: '1' }).enabled, false, 'only the exact string "true" switches on');
  assert.equal(xbotSettings({ X_AUTOPOST: '1' }).autopost, false);
  assert.equal(xbotSettings({ X_DAILY_CAP: '-3' }).dailyCap, 8);
  assert.equal(xbotSettings({ X_DAILY_CAP: '0' }).dailyCap, 0);
});

// ---------- endpoint auth (handlers called directly; none of these paths reach the database) ----------

function call(handler, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      end(text) { resolve({ status: this.statusCode, json: JSON.parse(text) }); },
    };
    Promise.resolve(handler({ method, headers, url: '/api/x', rawBody: body }, res)).catch(reject);
  });
}
async function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) {
    old[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  }
}
const SECRET = 'test-admin-secret-0123456789';

test('admin auth: 503 "not configured" while ADMIN_SECRET is unset or too short', async () => {
  await withEnv({ ADMIN_SECRET: undefined }, async () => {
    const r = await call(adminHandler, { headers: { authorization: 'Bearer anything' } });
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, { ok: false, error: 'not configured', missing: ['ADMIN_SECRET'] });
  });
  await withEnv({ ADMIN_SECRET: 'short' }, async () => {
    assert.equal(adminSecret(), null);
    assert.equal((await call(adminHandler, { headers: { authorization: 'Bearer short' } })).status, 503);
  });
});

test('admin auth: 401 without the right bearer secret', async () => {
  await withEnv({ ADMIN_SECRET: SECRET, DATABASE_URL: undefined }, async () => {
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: `Basic ${SECRET}` }, { authorization: `Bearer ${SECRET}x` }, { authorization: 'Bearer ' }]) {
      const r = await call(adminHandler, { headers });
      assert.equal(r.status, 401);
      assert.equal(r.json.error, 'unauthorized');
    }
    assert.equal((await call(adminHandler, { method: 'POST', headers: {}, body: '{"action":"approve","id":1}' })).status, 401);
    assert.equal((await call(adminHandler, { method: 'DELETE', headers: { authorization: `Bearer ${SECRET}` } })).status, 405);
    // the right secret gets past auth (and stops at the missing database in this test)
    const ok = await call(adminHandler, { headers: { authorization: `Bearer ${SECRET}` } });
    assert.equal(ok.status, 503);
    assert.deepEqual(ok.json.missing, ['DATABASE_URL']);
  });
});

test('x-tick: needs the draw trigger auth, and only reports "disabled" while X_ENABLED is not "true"', async () => {
  await withEnv({ DRAW_SECRET: 'draw-secret-for-tests', X_ENABLED: undefined, DATABASE_URL: undefined, QSTASH_CURRENT_SIGNING_KEY: undefined, QSTASH_NEXT_SIGNING_KEY: undefined }, async () => {
    assert.equal((await call(tickHandler, { method: 'GET' })).status, 405);
    assert.equal((await call(tickHandler, { method: 'POST' })).status, 401);
    assert.equal((await call(tickHandler, { method: 'POST', headers: { authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await call(tickHandler, { method: 'POST', headers: { 'upstash-signature': 'a.b.c' } })).status, 401);
    const r = await call(tickHandler, { method: 'POST', headers: { authorization: 'Bearer draw-secret-for-tests' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, status: 'disabled' });
  });
});

// ---------- review fixes: guard ----------

const PAY = {
  drawCount: 3,
  totalPrizes: '4.75 ANT',
  paidOut: '3 ANT',
  notYetPaid: '1.75 ANT',
  biggestWin: { wallet: '9xQe…VFin', prize: '3 ANT' },
  prizeSymbol: 'ANT',
  tokenSymbol: 'CLMS',
  url: URL,
};

test('guard: digits that are not plain 0-9 are rejected, in every script and shape', () => {
  for (const s of ['２４ draws today', '٢٤ draws', '2⁴ draws', 'Top ① wallet', 'Ⅻ elves', '½ of the pool', '२४ draws']) {
    assert.match(reasons(s), /digits that are not plain 0-9/, s);
  }
  assert.equal(reasons('24 draws today'), '');
});

test('guard: magnitude shorthand and magnitude words are rejected', () => {
  const f = { totalPrizes: '5 ANT', drawCount: 2 };
  for (const s of ['5k ANT won', '5 K won', '2m in prizes', '2 M in prizes', '5b', '5 bn', '5 thousand ANT', '2 million reasons', '5 Billion']) {
    assert.match(reasons(s, f), /number shorthand|number written as a word/, s);
  }
  // full-width letters are normalised first, so "5ｋ" is "5k"
  assert.match(reasons('5ｋ ANT', f), /number shorthand/);
  assert.equal(reasons('A draw every 10 minutes'), '', '"10 minutes" is not "10 m"');
});

test('guard: numbers written as words are rejected', () => {
  for (const s of ['Three draws tonight', 'twenty-four draws', 'A dozen winners', 'Hundreds of elves', 'ten ANT for a lucky elf', 'thousands of tickets']) {
    assert.match(reasons(s), /number written as a word/, s);
  }
  assert.equal(reasons('No one sleeps tonight, and someone often listens. The one with the red nose leads.'), '');
});

test('guard: an amount with a symbol must be an exact "<number> <symbol>" from the facts', () => {
  assert.equal(reasons('3 draws, 4.75 ANT in prizes, 3 ANT paid, 1.75 ANT awaiting payout', PAY), '');
  assert.equal(reasons('4.750 ANT and 3ANT', PAY), '', 'same value, same symbol');
  assert.match(reasons('24 ANT in prizes'), /amount not in the facts: 24 ANT/, 'drawCount is not an amount');
  assert.match(reasons('1,250.50 SOL in prizes'), /amount not in the facts: 1,250\.50 SOL/, 'right number, wrong asset');
  assert.match(reasons('300 BONK for the winner'), /amount not in the facts: 300 BONK/);
  assert.match(reasons('300 ant and 300 sol'), /amount not in the facts: 300 sol/);
  assert.doesNotMatch(reasons('300 ant'), /amount not in the facts/);
  assert.match(reasons('Worth $300 tonight'), /dollar amount/);
  assert.match(reasons('Worth ＄300 tonight'), /dollar amount/);
  assert.match(reasons('3 USDC each', PAY), /amount not in the facts: 3 USDC/);
});

test('guard: the extra banned phrases', () => {
  const samples = [
    'I promise a white Christmas', 'A promising night', 'You will win tonight', 'You are going to win', 'Everyone wins at Christmas', 'Everybody wins',
    'Hold more for more tickets', 'Send SOL to enter', 'Send your tokens to Santa', 'send me some tokens', 'Double your tickets', 'Doubling the cheer',
    'Airdrop for all elves', 'A festive air-drop', 'Christmas giveaway!', 'A big give away', 'DM me for a gift', 'My DMs are open', 'Type your seed phrase',
    'Share the private key', 'Claim your prize here', 'Connect your wallet to join', 'connect wallet now',
  ];
  for (const s of samples) assert.match(reasons(s), /banned phrase/, s);
  for (const label of ['promise', 'will win', 'everyone wins', 'hold more', 'send SOL or tokens', 'double', 'airdrop', 'giveaway', 'DM me', 'seed phrase', 'private key', 'claim your', 'connect your wallet']) {
    assert.ok(BANNED.some(([l]) => l === label), label);
  }
  assert.equal(reasons('The winners are on the list, and Santa sends his love. Hold on to your mittens!'), '');
});

test('guard: full-width ＠ and ＃ count as a mention and as hashtags', () => {
  assert.match(reasons('Thanks ＠elonmusk'), /@mention/);
  assert.match(reasons('Merry ＃Claudemas ＃Christmas'), /too many hashtags: 2/);
  assert.match(reasons('Merry #Claudemas ＃Christmas'), /too many hashtags: 2/);
  assert.equal(reasons('Merry ＃Claudemas'), '');
});

test('guard: a $CASHTAG is blocked unless it is the prize symbol or the raffle token symbol in the facts', () => {
  assert.equal(reasons('3 ANT for the top elf, paid in $ANT to $CLMS holders', PAY), '');
  assert.equal(reasons('Paid in $ant', PAY), '');
  assert.match(reasons('Also watch $BONK', PAY), /cashtag not allowed: \$BONK/);
  assert.match(reasons('Also watch ＄SOL', PAY), /cashtag not allowed: \$SOL/);
  assert.match(reasons('Paid in $ANT'), /cashtag not allowed: \$ANT/, 'a symbol inside an amount string is not a cashtag permission');
  assert.match(reasons('Christmas cheer for $CLMS', { topic: 'snow' }), /cashtag not allowed/);
});

test('persona: unpaid prizes are "awaiting payout", and the new hard rules are stated', () => {
  for (const s of ['awaiting payout', 'nothingPaidYet', 'payoutStatus', 'paidOut', 'notYetPaid', 'never as a word', 'seed phrase', 'airdrops']) {
    assert.ok(PERSONA.includes(s), s);
  }
});

// ---------- review fixes: expiry ----------

test('expiry: chatter only on its own Manila day, roundups for X_ROUNDUP_HOURS x 2, big-draw winners for 48 h', () => {
  const H = 3_600_000;
  const noon = Date.UTC(2026, 10, 29, 4, 0, 0); // 12:00 on Nov 29 in Manila
  const s = xbotSettings({});
  const chatter = { kind: 'chatter', source_key: 'chatter:2026-11-29:1', facts: { topic: 'snow', daysUntilChristmas: 26, _meta: { day: '2026-11-29' } } };
  assert.equal(expiryReason(chatter, noon, s), null);
  assert.equal(expiryReason(chatter, Date.UTC(2026, 10, 29, 15, 59, 0), s), null, '23:59 the same Manila day');
  assert.match(expiryReason(chatter, Date.UTC(2026, 10, 29, 16, 1, 0), s), /another day/, '00:01 the next Manila day');
  assert.match(expiryReason({ ...chatter, facts: { topic: 'snow', daysUntilChristmas: 27 } }, noon, s), /days until Christmas/);
  const xmas = Date.UTC(2026, 11, 25, 4, 0, 0);
  assert.equal(expiryReason({ kind: 'chatter', source_key: 'chatter:2026-12-25:1', facts: { topic: 'snow', isChristmasDay: true } }, xmas, s), null);
  assert.match(expiryReason({ kind: 'chatter', source_key: 'chatter:2026-12-25:1', facts: { topic: 'snow', daysUntilChristmas: 1 } }, xmas, s), /days until Christmas/);

  const roundup = { kind: 'winners_roundup', facts: { _meta: { windowEnd: noon } } };
  assert.equal(expiryReason(roundup, noon + 8 * H, s), null);
  assert.match(expiryReason(roundup, noon + 8 * H + 1, s), /out of date/);
  assert.equal(expiryReason(roundup, noon + 20 * H, xbotSettings({ X_ROUNDUP_HOURS: '12' })), null);
  assert.match(expiryReason({ kind: 'winners_roundup', facts: {} }, noon, s), /out of date/, 'no window: closed, not open');

  const tier = { kind: 'tier_winner', facts: { _meta: { drawId: noon } } };
  assert.equal(expiryReason(tier, noon + 48 * H, s), null);
  assert.match(expiryReason(tier, noon + 48 * H + 1, s), /48 hours/);
  assert.equal(expiryReason({ kind: 'site_news', facts: { note: 'hello' } }, noon + 900 * H, s), null, 'owner news does not expire');
});

// ---------- review fixes: admin secret, failure limiter, server routing ----------

test('admin secret: a trivially weak secret counts as unset', async () => {
  assert.equal(adminSecret({ ADMIN_SECRET: 'a'.repeat(32) }), null);
  assert.equal(adminSecret({ ADMIN_SECRET: 'abababababababababab' }), null);
  assert.equal(adminSecret({ ADMIN_SECRET: '0000000000000000' }), null);
  assert.equal(adminSecret({ ADMIN_SECRET: SECRET }), SECRET);
  await withEnv({ ADMIN_SECRET: 'x'.repeat(40) }, async () => {
    const r = await call(adminHandler, { headers: { authorization: `Bearer ${'x'.repeat(40)}` } });
    assert.equal(r.status, 503);
    assert.deepEqual(r.json.missing, ['ADMIN_SECRET']);
  });
});

test('failure limiter: 10 per caller and 20 for everyone in 10 minutes, then the window slides', () => {
  const l = createFailureLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < 9; i++) l.fail('1.1.1.1', t0 + i);
  assert.equal(l.blocked('1.1.1.1', t0 + 10), false);
  assert.equal(l.fail('1.1.1.1', t0 + 10), 10);
  assert.equal(l.blocked('1.1.1.1', t0 + 11), true);
  assert.equal(l.blocked('2.2.2.2', t0 + 11), false, 'another caller is not blocked yet');
  assert.equal(l.blocked('1.1.1.1', t0 + 600_011), false, 'ten minutes later the count is gone');
  // many callers with one failure each: the shared count stops them all
  const g = createFailureLimiter();
  for (let i = 0; i < 20; i++) g.fail(`10.0.0.${i}`, t0 + i);
  assert.equal(g.blocked('10.9.9.9', t0 + 30), true);
  assert.equal(g.blocked('10.9.9.9', t0 + 600_030), false);
});

test('admin auth: 429 after 10 wrong secrets, the right secret is not tried while locked, and the secret is never logged', async () => {
  failures.reset();
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    await withEnv({ ADMIN_SECRET: SECRET, DATABASE_URL: undefined }, async () => {
      const from = (ip, token) => ({ headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': ip } });
      for (let i = 0; i < 10; i++) assert.equal((await call(adminHandler, from('203.0.113.7', `wrong-guess-number-${i}`))).status, 401);
      const locked = await call(adminHandler, from('203.0.113.7', 'wrong-guess-number-10'));
      assert.equal(locked.status, 429);
      assert.match(locked.json.error, /too many wrong attempts/);
      assert.equal((await call(adminHandler, from('203.0.113.7', SECRET))).status, 429, 'even the right secret waits');
      // a request with no secret at all is a plain 401 and is not counted
      for (let i = 0; i < 30; i++) assert.equal((await call(adminHandler, { headers: { 'x-forwarded-for': '198.51.100.1' } })).status, 401);
      // another caller still gets in (stops at the missing database in this test)
      assert.equal((await call(adminHandler, from('198.51.100.2', SECRET))).status, 503);
      // 10 more wrong secrets from changing addresses reach the shared limit of 20
      for (let i = 0; i < 10; i++) assert.equal((await call(adminHandler, from(`198.51.100.${10 + i}`, 'another-wrong-guess'))).status, 401);
      assert.equal((await call(adminHandler, from('198.51.100.2', SECRET))).status, 429);
    });
  } finally {
    console.warn = realWarn;
    failures.reset();
  }
  assert.equal(warned.length, 20);
  assert.match(warned[0], /^\[x-admin\] wrong secret from 203\.0\.113\.7 \(1 in the last 10 minutes\)$/);
  assert.ok(warned.every((w) => !/wrong-guess|another-wrong|test-admin-secret/.test(w)), 'the supplied value is never logged');
});

test('admin auth: the logged caller address keeps address characters only', () => {
  assert.equal(clientAddress({ headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' } }), '203.0.113.7');
  assert.match(clientAddress({ headers: { 'x-forwarded-for': 'evil\n[x-admin] ok <script>' } }), /^[0-9a-f]{1,45}$/, 'no line breaks, brackets or spaces reach the log');
  assert.equal(clientAddress({ headers: {}, socket: { remoteAddress: '::1' } }), '::1');
  assert.equal(clientAddress({ headers: {} }), 'unknown');
});

test('server: /api/<prototype key> is 404, known routes still answer', async () => {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const name of ['constructor', 'valueOf', 'hasOwnProperty', 'toString', 'nope']) {
      const res = await fetch(`${base}/api/${name.toLowerCase()}`, { signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 404, name);
      assert.deepEqual(await res.json(), { error: 'not found' });
    }
    const res = await fetch(`${base}/api/x-admin`, { method: 'DELETE', signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 405);
    const page = await fetch(`${base}/admin`, { signal: AbortSignal.timeout(5000) });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /action: 'approve', id: p\.id, updatedAt: p\.updatedAt/, 'the page sends the version it read with an approval');
    assert.match(html, /action: 'retry', id: p\.id, updatedAt: p\.updatedAt/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
