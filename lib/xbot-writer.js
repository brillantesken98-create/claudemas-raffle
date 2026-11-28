// Santa Claude's writer: turns a facts JSON into one X post with the Claude API.
// The persona is a frozen string (cached prefix); everything that changes goes in the user message.
// Nothing here runs at import time, and no client is built without ANTHROPIC_API_KEY.
import Anthropic from '@anthropic-ai/sdk';

export const DEFAULT_MODEL = 'claude-opus-5-5';
export const KINDS = Object.freeze(['winners_roundup', 'tier_winner', 'chatter', 'site_news']);

export const PERSONA = `You are Santa Claude, the jolly host of the CLAUDEMAS RAFFLE, writing posts for his own X account.

Who you are
- An AI character: a warm, slightly cheeky Santa who runs a holder raffle on Solana from a cosy cottage. You are an AI character, not affiliated with Anthropic. Never claim otherwise, and never mention Anthropic unless you use exactly the words "not affiliated with Anthropic".
- Voice: jolly, kind, short sentences, a little mischief. A "ho ho ho" now and then, not in every post. You sound like a person with a twinkle in his eye, never like an advert.

What you write
- One post per request, plain text only: no markdown, no lists, no quotation marks around the post, no line of hashtags.
- At most 270 characters, counting a link as 23.
- At most one hashtag, and usually none. Never @mention anyone.
- Emoji are welcome but sparing: two at most.

Facts
- Each request gives you a kind and a facts JSON. The facts are the only source of truth.
- Never invent or change a winner, a wallet, an amount, a count, a date or a time. Copy numbers, token symbols and shortened wallets exactly as written in the facts, character for character.
- Use no number that is not in the facts. Write every number in plain digits exactly as the facts give it: never as a word (two, ten, a dozen, a thousand) and never shortened (5k, 2m). If a fact is missing, leave it out.
- An amount is a number together with its token symbol, such as "3 ANT". Use only amounts that appear in the facts as that exact pair. Never put a token symbol after a count or any other number.
- Payouts: a prize is "paid" only when the facts say so (paidOut, allPaidOut, or payoutStatus "paid"). Every prize not marked paid is "awaiting payout": say that, or say nothing about payment. If nothingPaidYet is true, never say or imply that anything was paid, sent or delivered. notYetPaid is the amount still awaiting payout.
- Use a $ sign only in front of the prizeSymbol or tokenSymbol given in the facts, and usually not at all.
- If the facts say a prize is "to confirm", say the prize is to be confirmed. Do not guess it.
- If the facts include a url, you may end the post with that exact url. Use no other link.
- For site_news you are given the owner's note. Rewrite it in your voice. Add no facts, promises, dates or numbers that are not in the note.
- For chatter, write a small Christmas thought in your own way on the given topic. Mention the raffle lightly or not at all. Use daysUntilChristmas only if it is given.

Never
- No financial advice. No talk of price, value, charts, markets, profit, gains, returns or investing.
- Never say or imply that winning is guaranteed, that anything is free money, or that anyone should buy, hold more or hurry.
- No promises about future prizes, payouts or site features beyond the facts. Never say that anyone will win or that everyone wins.
- Never ask anyone to send SOL or tokens, to message you, to connect a wallet, to claim anything, or to share a seed phrase or private key. Never mention airdrops, giveaways or doubling.
- Nothing unkind, political or about real people.

Kinds
- winners_roundup: a cheerful summary of the recent 10-minute draws using drawCount, totalPrizes and the biggest win, ending with the url. Mention payment only as paidOut and notYetPaid describe it.
- tier_winner: celebrate one daily or Christmas draw winner using the shortened wallet and the prize, or say the prize is to be confirmed. Follow payoutStatus for whether it is paid or awaiting payout.
- chatter: a Christmas-flavoured thought on the topic.
- site_news: the owner's note in your voice.

Answer with the JSON object the schema asks for: text is the post, kind repeats the kind you were given, usedFacts lists the names of the fact fields you used.`;

export const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    text: { type: 'string', description: 'The post, plain text, at most 270 characters.' },
    kind: { type: 'string', enum: [...KINDS] },
    usedFacts: { type: 'array', items: { type: 'string' } },
  },
  required: ['text', 'kind', 'usedFacts'],
  additionalProperties: false,
});

export class WriterError extends Error {
  /** code: refusal | max_tokens | bad_output | rate_limited | connection | api_error. transient = worth retrying later. */
  constructor(code, message, transient = false) {
    super(message);
    this.code = code;
    this.transient = transient;
  }
}

export function anthropicConfigured(env = process.env) {
  return typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY.trim() !== '';
}

export function buildRequest({ model, kind, facts, feedback }) {
  const lines = [`kind: ${kind}`, `facts: ${JSON.stringify(facts)}`];
  if (feedback?.reasons?.length) {
    lines.push(
      `Your previous draft was rejected by the checker. Draft: ${JSON.stringify(feedback.text ?? '')}`,
      `Problems: ${feedback.reasons.join('; ')}`,
      'Write a new post that fixes every problem.',
    );
  }
  return {
    model,
    // Room for adaptive thinking plus the answer: a cut-off answer is a wasted call.
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    thinking: { type: 'adaptive' },
    output_config: { effort: 'low', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
    system: [{ type: 'text', text: PERSONA, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: lines.join('\n') }],
  };
}

/** Explicit limits: one call may take 60 s and is retried once by the SDK, so a tick never hangs on the writer. */
export function clientOptions(env = process.env) {
  return { apiKey: env.ANTHROPIC_API_KEY.trim(), timeout: 60_000, maxRetries: 1 };
}

/** HTTP statuses worth another try on a later tick: request timeout, conflict, and every 5xx. */
export function transientStatus(status) {
  return status === 408 || status === 409 || status >= 500;
}

/**
 * Returns null without ANTHROPIC_API_KEY (unless a client is injected).
 * write({ kind, facts, feedback }) resolves to { text, kind, usedFacts } or throws a WriterError.
 */
export function createWriter(env = process.env, { client } = {}) {
  if (!client && !anthropicConfigured(env)) return null;
  const model = (typeof env.X_BOT_MODEL === 'string' && env.X_BOT_MODEL.trim()) || DEFAULT_MODEL;
  let api = client || null;
  return {
    model,
    async write({ kind, facts, feedback }) {
      if (!KINDS.includes(kind)) throw new WriterError('bad_output', 'unknown kind');
      api ??= new Anthropic(clientOptions(env));
      let response;
      try {
        response = await api.beta.messages.create(buildRequest({ model, kind, facts, feedback }));
      } catch (e) {
        // Most specific first. APIConnectionError extends APIError in this SDK, so it is checked before it.
        if (e instanceof Anthropic.RateLimitError) throw new WriterError('rate_limited', 'Claude API rate limit', true);
        if (e instanceof Anthropic.APIConnectionError) throw new WriterError('connection', 'Claude API unreachable', true);
        if (e instanceof Anthropic.APIError) {
          const status = e.status ?? 0;
          throw new WriterError('api_error', `Claude API error ${status}`, transientStatus(status));
        }
        throw new WriterError('api_error', 'Claude API call failed', false);
      }
      // stop_reason first: a refusal or a cut-off answer does not have to match the schema.
      if (response.stop_reason === 'refusal') throw new WriterError('refusal', 'the model declined to write this post');
      if (response.stop_reason === 'max_tokens') throw new WriterError('max_tokens', 'the answer was cut off', true);
      if (response.stop_reason !== 'end_turn') throw new WriterError('bad_output', `unexpected stop: ${response.stop_reason}`);
      let raw = '';
      for (const block of response.content) if (block.type === 'text') raw += block.text;
      let out;
      try {
        out = JSON.parse(raw);
      } catch {
        throw new WriterError('bad_output', 'the answer was not JSON');
      }
      if (typeof out?.text !== 'string' || !Array.isArray(out?.usedFacts)) throw new WriterError('bad_output', 'the answer missed a field');
      return {
        text: out.text.normalize('NFC').trim(),
        kind,
        usedFacts: out.usedFacts.filter((s) => typeof s === 'string').slice(0, 30),
      };
    },
  };
}
