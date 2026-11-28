// Code-side guardrails for Santa Claude's X posts. Pure functions, no I/O.
// Every draft passes checkPost() before it can be approved, and again right before it is posted.

export const SITE_URLS = Object.freeze(['https://claudemasraffle.fun', 'https://claudemasraffle.fun/#winners']);
export const DISCLAIMER = 'not affiliated with Anthropic';
export const MAX_WEIGHTED = 280;
const URL_WEIGHT = 23;

// Case-insensitive. Each entry: [label shown in the reason, pattern].
export const BANNED = Object.freeze([
  ['guaranteed', /guarante/i],
  ['free money', /free\s+money/i],
  ['Nx multiples', /\b\d+\s?x\b/i],
  ['financial advice', /financial\s+advice/i],
  ['buy now', /\bbuy\s+(now|more|in|today|some|the)\b/i],
  ['to the moon', /\b(to\s+the\s+)?moon(ing|shot)?\b/i],
  ['profit', /profit/i],
  ['invest', /invest/i],
  ['price talk', /\bprice[sd]?\b|\bpump|\bdip\b|market\s*cap|\bchart/i],
  ['returns promises', /\broi\b|\byield|passive\s+income|return\s+on|\bgains?\b/i],
  ['get rich', /get\s+rich|risk[\s-]?free|easy\s+money|can'?t\s+lose/i],
  ['urgency to buy', /\bfomo\b|last\s+chance|don'?t\s+miss|ape\s+in|load\s+up|\bbuy\s+\$/i],
  ['promise', /promis/i],
  ['will win', /\b(will|gonna|going\s+to|sure\s+to|bound\s+to)\s+win\b/i],
  ['everyone wins', /\bevery(one|body)\s+(wins?|is\s+a\s+winner)\b/i],
  ['hold more', /\bhold\s+more\b/i],
  ['send SOL or tokens', /\bsend\s+(?:\w+\s+){0,2}?(sol|tokens?|coins?|crypto)\b/i],
  ['double', /\bdoubl/i],
  ['airdrop', /air\s?-?drop/i],
  ['giveaway', /give\s?-?away/i],
  ['DM me', /\bdm\s+(me|us|santa)\b|\bdms\b/i],
  ['seed phrase', /seed\s+phrase|recovery\s+phrase/i],
  ['private key', /private\s+key|secret\s+key/i],
  ['claim your', /\bclaim\s+your\b/i],
  ['connect your wallet', /\bconnect\s+(your\s+|a\s+|the\s+)?wallet\b/i],
]);

const URL_RE = /https?:\/\/[^\s]+/gi;
// Bare domains X would auto-link (label.tld with a letter-only TLD), e.g. "claudemasraffle.fun/#winners".
const BARE_DOMAIN_RE = /(?<![\w@.])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?/gi;
const B58 = '1-9A-HJ-NP-Za-km-z';
const WALLET_FULL_RE = new RegExp(`(?<![${B58}])[${B58}]{32,44}(?![${B58}])`, 'g');
// Shortened wallet "Abcd…wxyz". Ordinary words joined by an ellipsis ("wait...what") are not wallets:
// the token must look random (a digit, or a capital letter after a lowercase letter or digit).
const WALLET_SHORT_RE = new RegExp(
  `(?<![A-Za-z0-9])(?=[A-Za-z0-9.…]*(?:\\d|[a-z0-9][A-Z]))[${B58}]{3,8}(?:…|\\.{2,3})[${B58}]{3,8}(?![A-Za-z0-9])`,
  'g',
);
const NUMBER_RE = /\d[\d,]*(?:\.\d+)?%?/g;
// "5k", "2 m", "3bn": a number with a magnitude letter. "10 minutes" and "5 km" do not match.
const MAGNITUDE_RE = /\d\s?(?:k|m|b|bn|mm|mn|mil)\b/i;
// Numbers written as words. "one" is left out on purpose: it is mostly a pronoun ("no one", "the one").
const NUMBER_WORD_RE =
  /\b(?:zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|billions?|trillions?|dozens?)\b/i;
// "<number> <word>" pairs. In a post, the word counts as an asset symbol when it is a known symbol or written in capitals.
const AMOUNT_RE = /(\d[\d,]*(?:\.\d+)?)\s*\$?([A-Za-z][A-Za-z0-9]{1,11})\b/g;
const FACT_AMOUNT_RE = /(\d[\d,]*(?:\.\d+)?) ([A-Za-z][A-Za-z0-9]{1,11})\b/g;
const BASE_SYMBOLS = ['SOL', 'USD', 'USDC', 'USDT', 'BTC', 'ETH'];
const CASHTAG_RE = /\$([A-Za-z][A-Za-z0-9_]*)/g;
const SYMBOL_FIELD_RE = /^\$?[A-Za-z0-9]{1,12}$/;

function trimUrl(u) {
  return u.replace(/[.,!?;:)\]'"…]+$/u, '');
}

function normUrl(u) {
  let s = trimUrl(u).toLowerCase();
  if (!/^https?:\/\//.test(s)) s = `https://${s}`;
  return s.replace(/^http:/, 'https:').replace(/\/+$/, '').replace(/\/#/, '#');
}

/** Finds links (with a scheme, or bare domains) and returns the text with each one removed. */
export function extractUrls(text) {
  const urls = [];
  let rest = String(text).replace(URL_RE, (m) => {
    const u = trimUrl(m);
    urls.push(u);
    return ' ' + m.slice(u.length);
  });
  rest = rest.replace(BARE_DOMAIN_RE, (m) => {
    const u = trimUrl(m);
    urls.push(u);
    return ' ' + m.slice(u.length);
  });
  return { urls, rest };
}

function charWeight(cp) {
  // X's weighted counting: these ranges count 1, everything else (CJK, emoji, "…") counts 2.
  return (cp <= 4351) || (cp >= 8192 && cp <= 8205) || (cp >= 8208 && cp <= 8223) || (cp >= 8242 && cp <= 8247) ? 1 : 2;
}

/** Length the way X counts it: NFC text, every link 23, wide characters 2. Slightly conservative for emoji sequences. */
export function weightedLength(text) {
  const { urls, rest } = extractUrls(String(text).normalize('NFC'));
  let n = urls.length * URL_WEIGHT - urls.length; // each link was replaced by one space
  for (const ch of rest) n += charWeight(ch.codePointAt(0));
  return n;
}

function normNumber(tok) {
  const pct = tok.endsWith('%');
  let s = (pct ? tok.slice(0, -1) : tok).replace(/,/g, '');
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  s = s.replace(/^0+(?=\d)/, '');
  return pct ? `${s}%` : s;
}

function walk(v, strings) {
  if (v === null || v === undefined) return;
  if (typeof v === 'string') strings.push(v);
  else if (typeof v === 'number' || typeof v === 'bigint') strings.push(String(v));
  else if (Array.isArray(v)) for (const x of v) walk(x, strings);
  else if (typeof v === 'object') for (const x of Object.values(v)) walk(x, strings);
}

const normDots = (s) => s.replace(/\.{2,3}/g, '…');

const amountKey = (number, symbol) => `${normNumber(number)}|${symbol.toUpperCase()}`;

/** Numbers, wallets, "<number> <symbol>" amounts and cashtag symbols that the facts permit. */
export function allowedFromFacts(facts) {
  const strings = [];
  walk(facts, strings);
  const numbers = new Set();
  const wallets = new Set();
  const amounts = new Set();
  // Only the prize symbol and the raffle token symbol may appear as a $CASHTAG.
  const symbols = new Set();
  for (const k of ['prizeSymbol', 'tokenSymbol']) {
    const v = facts && typeof facts === 'object' ? facts[k] : null;
    if (typeof v === 'string' && SYMBOL_FIELD_RE.test(v.trim())) symbols.add(v.trim().replace(/^\$/, '').toUpperCase());
  }
  for (const original of strings) {
    const raw = original.normalize('NFKC');
    for (const m of raw.matchAll(FACT_AMOUNT_RE)) amounts.add(amountKey(m[1], m[2]));
    const { rest } = extractUrls(raw);
    let s = rest;
    for (const re of [WALLET_FULL_RE, WALLET_SHORT_RE]) {
      s = s.replace(re, (m) => {
        wallets.add(normDots(m));
        return ' ';
      });
    }
    for (const m of s.match(NUMBER_RE) || []) numbers.add(normNumber(m));
  }
  return { numbers, wallets, amounts, symbols };
}

/**
 * Checks one post against the facts it was written from.
 * Returns { ok, reasons: string[], length } and never throws.
 */
export function checkPost(text, facts = {}, opts = {}) {
  const reasons = [];
  const raw = typeof text === 'string' ? text.normalize('NFC').trim() : '';
  if (!raw) return { ok: false, reasons: ['empty text'], length: 0 };
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(raw)) reasons.push('contains control characters');
  // Invisible characters and look-alike letters could hide a banned word from the checks below.
  if (/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/.test(raw)) reasons.push('contains invisible characters');
  if (/[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(raw)) reasons.push('contains look-alike letters from another alphabet');
  // Full-width, superscript, circled and other-script digits would slip past the number check.
  if (/(?![0-9])\p{N}/u.test(raw)) reasons.push('contains digits that are not plain 0-9');

  const length = weightedLength(raw);
  // Everything below reads the compatibility-normalised text: full-width ＠ ＃ ＄ and letters become their plain forms.
  const t = raw.normalize('NFKC');
  if (length > MAX_WEIGHTED) reasons.push(`too long: ${length} of ${MAX_WEIGHTED} characters as X counts them`);

  const allowedUrls = new Set([...(opts.allowedUrls || SITE_URLS)].map(normUrl));
  const { urls, rest } = extractUrls(t);
  for (const u of urls) if (!allowedUrls.has(normUrl(u))) reasons.push(`link not allowed: ${u.slice(0, 60)}`);

  if (/[@＠][A-Za-z0-9_]/.test(rest)) reasons.push('contains an @mention');
  const hashtags = rest.match(/[#＃][\p{L}\p{N}_]+/gu) || [];
  if (hashtags.length > 1) reasons.push(`too many hashtags: ${hashtags.length} (at most 1)`);

  for (const [label, re] of BANNED) if (re.test(t)) reasons.push(`banned phrase: ${label}`);

  const withoutDisclaimer = t.replace(new RegExp(DISCLAIMER.replace(/ /g, '\\s+'), 'gi'), ' ');
  if (/anthropic/i.test(withoutDisclaimer)) reasons.push(`mentions Anthropic outside the phrase "${DISCLAIMER}"`);

  const allowed = allowedFromFacts(facts);
  let body = rest;
  for (const re of [WALLET_FULL_RE, WALLET_SHORT_RE]) {
    body = body.replace(re, (m) => {
      if (!allowed.wallets.has(normDots(m))) reasons.push(`wallet not in the facts: ${normDots(m).slice(0, 20)}`);
      return ' ';
    });
  }
  const seen = new Set();
  for (const m of body.match(NUMBER_RE) || []) {
    const n = normNumber(m);
    if (seen.has(n)) continue;
    seen.add(n);
    if (!allowed.numbers.has(n)) reasons.push(`number not in the facts: ${m}`);
  }
  if (MAGNITUDE_RE.test(body)) reasons.push('number shorthand (k, m, b) is not allowed');
  const word = body.match(NUMBER_WORD_RE);
  if (word) reasons.push(`number written as a word: ${word[0]}`);
  if (/\$\s?\d/.test(body)) reasons.push('dollar amount is not allowed');

  // An amount with an asset symbol must be one exact "<number> <symbol>" from the facts ("24 ANT" is not a fact
  // just because 24 and ANT both appear somewhere).
  const known = new Set([...BASE_SYMBOLS, ...allowed.symbols, ...[...allowed.amounts].map((k) => k.split('|')[1])]);
  const badAmounts = new Set();
  for (const m of body.matchAll(AMOUNT_RE)) {
    const isSymbol = known.has(m[2].toUpperCase()) || /^[A-Z][A-Z0-9]+$/.test(m[2]);
    if (isSymbol && !allowed.amounts.has(amountKey(m[1], m[2]))) badAmounts.add(`${m[1]} ${m[2]}`);
  }
  for (const a of badAmounts) reasons.push(`amount not in the facts: ${a}`);

  const badTags = new Set();
  for (const m of body.matchAll(CASHTAG_RE)) if (!allowed.symbols.has(m[1].toUpperCase())) badTags.add(m[1]);
  for (const c of badTags) reasons.push(`cashtag not allowed: $${c.slice(0, 20)}`);

  return { ok: reasons.length === 0, reasons, length };
}
