// Minimal X (Twitter) client: create a post with OAuth 1.0a user-context signing (HMAC-SHA1).
// Algorithm per https://docs.x.com/resources/fundamentals/authentication/oauth-1-0a/creating-a-signature
// A JSON request body is not part of the signature; only the oauth_* (and query/form) parameters are.
import { createHmac, randomBytes } from 'node:crypto';

export const TWEETS_URL = 'https://api.x.com/2/tweets';
const KEYS = ['X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_SECRET'];

/** RFC 3986 percent encoding (only A-Z a-z 0-9 - . _ ~ stay as they are). */
export function percentEncode(v) {
  return encodeURIComponent(String(v)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** METHOD&encoded-url&encoded-sorted-parameter-string. `params` holds every oauth_*, query and form parameter. */
export function signatureBaseString(method, url, params) {
  const pairs = Object.entries(params)
    .map(([k, v]) => [percentEncode(k), percentEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const paramString = pairs.map(([k, v]) => `${k}=${v}`).join('&');
  return `${method.toUpperCase()}&${percentEncode(url.split('?')[0])}&${percentEncode(paramString)}`;
}

export function signingKey(consumerSecret, tokenSecret) {
  return `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret ?? '')}`;
}

export function hmacSha1(baseString, key) {
  return createHmac('sha1', key).update(baseString).digest('base64');
}

/** Authorization header value for one request. nonce/timestamp can be injected for tests. */
export function oauthHeader({ method, url, creds, extraParams = {}, nonce, timestamp }) {
  const oauth = {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: nonce ?? randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp ?? Math.floor(Date.now() / 1000)),
    oauth_token: creds.accessToken,
    oauth_version: '1.0',
  };
  const base = signatureBaseString(method, url, { ...extraParams, ...oauth });
  oauth.oauth_signature = hmacSha1(base, signingKey(creds.apiSecret, creds.accessSecret));
  return 'OAuth ' + Object.keys(oauth).sort().map((k) => `${percentEncode(k)}="${percentEncode(oauth[k])}"`).join(', ');
}

export function xMissingKeys(env = process.env) {
  return KEYS.filter((k) => typeof env[k] !== 'string' || env[k].trim() === '');
}

/**
 * Returns null when any key is missing. post(text) never throws and resolves to one of:
 *   { ok: true, id }
 *   { ok: false, kind: 'rate_limited', resetAt }   429: nothing was posted; resetAt is ms epoch or null
 *   { ok: false, kind: 'rejected', status, detail } X answered with another 4xx: nothing was posted
 *   { ok: false, kind: 'ambiguous', detail }        network error, timeout, 5xx or unreadable answer: unknown
 */
export function createXClient(env = process.env, { fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  if (xMissingKeys(env).length) return null;
  const creds = {
    apiKey: env.X_API_KEY.trim(),
    apiSecret: env.X_API_SECRET.trim(),
    accessToken: env.X_ACCESS_TOKEN.trim(),
    accessSecret: env.X_ACCESS_SECRET.trim(),
  };
  return {
    async post(text) {
      let res;
      try {
        res = await fetchImpl(TWEETS_URL, {
          method: 'POST',
          headers: {
            Authorization: oauthHeader({ method: 'POST', url: TWEETS_URL, creds }),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        return { ok: false, kind: 'ambiguous', detail: `network: ${String(e?.name || 'error')}` };
      }
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (res.status === 429) {
        const reset = Number(res.headers.get('x-rate-limit-reset'));
        return { ok: false, kind: 'rate_limited', resetAt: Number.isFinite(reset) && reset > 0 ? reset * 1000 : null };
      }
      if (res.status >= 200 && res.status < 300) {
        const id = body?.data?.id;
        if (typeof id === 'string' && id) return { ok: true, id };
        return { ok: false, kind: 'ambiguous', detail: `status ${res.status} without a post id` };
      }
      const detail = String(body?.detail || body?.title || body?.errors?.[0]?.message || '').slice(0, 200);
      if (res.status >= 400 && res.status < 500) return { ok: false, kind: 'rejected', status: res.status, detail };
      return { ok: false, kind: 'ambiguous', detail: `status ${res.status}` };
    },
  };
}
