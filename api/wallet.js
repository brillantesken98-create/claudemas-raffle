import { PublicKey } from '@solana/web3.js';
import { loadConfig } from '../lib/config.js';
import { ensureSchema, q } from '../lib/db.js';
import { rawToUi, uiToRaw } from '../lib/fair.js';
import { methodNotAllowed, query, send } from '../lib/http.js';
import { walletWins } from '../lib/queries.js';
import { isOnCurve, walletTokenBalance } from '../lib/solana.js';

function parseAddress(s) {
  if (!s || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return null;
  try {
    const pk = new PublicKey(s);
    return pk.toBase58() === s ? s : null;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
  const address = parseAddress((query(req).get('address') || '').trim());
  if (!address) return send(res, 400, { error: 'invalid address' });
  let cfg;
  try {
    cfg = loadConfig();
    await ensureSchema(cfg);
  } catch {
    return send(res, 503, { error: 'not configured' });
  }
  const out = {
    address,
    eligibleNow: null,
    balance: null,
    minTokens: Number(cfg.minTokens),
    ticketsLast24h: 0,
    totalTickets: 0,
    wins: [],
  };
  try {
    const [t24, tAll, wins] = await Promise.all([
      q(
        `SELECT count(*)::int AS n FROM $S.draws
          WHERE status = 'done' AND draw_id >= $2 AND tickets ? $1`,
        [address, Date.now() - 86_400_000],
        cfg,
      ),
      q(`SELECT count(*)::int AS n FROM $S.draws WHERE status = 'done' AND tickets ? $1`, [address], cfg),
      walletWins(cfg, address),
    ]);
    out.ticketsLast24h = t24[0].n;
    out.totalTickets = tAll[0].n;
    out.wins = wins;
  } catch (e) {
    console.error('[wallet] db error:', String(e?.message || e).slice(0, 200));
    return send(res, 500, { error: 'internal error' });
  }
  if (cfg.mint) {
    try {
      const { raw, decimals } = await walletTokenBalance(cfg, address);
      const dec = decimals ?? 0;
      out.balance = rawToUi(raw, dec);
      out.eligibleNow =
        raw > 0n &&
        raw >= uiToRaw(cfg.minTokens, dec) &&
        !cfg.excluded.has(address) &&
        address !== cfg.prizeWallet &&
        isOnCurve(address);
    } catch (e) {
      console.error('[wallet] rpc error:', String(e?.message || e).slice(0, 200));
    }
  }
  return send(res, 200, out);
}
