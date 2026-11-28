import { loadConfig, TIERS } from '../lib/config.js';
import { ensureSchema, q } from '../lib/db.js';
import { methodNotAllowed, query, send } from '../lib/http.js';
import { TIER_SORT, WINNER_SELECT, winnerItem } from '../lib/queries.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
  const sp = query(req);
  const tier = sp.get('tier') || 'all';
  if (tier !== 'all' && !TIERS.includes(tier)) return send(res, 400, { error: 'invalid tier' });
  const qs = (sp.get('q') || '').trim();
  if (qs.length > 64 || (qs && !/^[1-9A-HJ-NP-Za-km-z]+$/.test(qs))) return send(res, 400, { error: 'invalid q' });
  const limitRaw = sp.get('limit');
  const limit = limitRaw === null ? 20 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return send(res, 400, { error: 'invalid limit' });
  const beforeRaw = sp.get('before');
  if (beforeRaw !== null && !/^\d{1,16}$/.test(beforeRaw)) return send(res, 400, { error: 'invalid before' });

  let cfg;
  try {
    cfg = loadConfig();
    await ensureSchema(cfg);
  } catch {
    return send(res, 503, { error: 'not configured' });
  }

  const where = [];
  const params = [];
  if (tier !== 'all') {
    params.push(tier);
    where.push(`w.tier = $${params.length}`);
  }
  if (qs) {
    params.push(`%${qs}%`); // base58 alphabet has no LIKE wildcards
    where.push(`w.winner LIKE $${params.length}`);
  }
  const filterSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const pageWhere = [...where];
  const pageParams = [...params];
  if (beforeRaw !== null) {
    pageParams.push(beforeRaw);
    pageWhere.push(`w.draw_id < $${pageParams.length}`);
  }
  pageParams.push(limit + 4); // a draw has at most 4 tiers: enough to see whether the last draw continues
  try {
    const [rows, total] = await Promise.all([
      q(
        `${WINNER_SELECT} ${pageWhere.length ? `WHERE ${pageWhere.join(' AND ')}` : ''}
          ORDER BY w.draw_id DESC, ${TIER_SORT} LIMIT $${pageParams.length}`,
        pageParams,
        cfg,
      ),
      q(`SELECT count(*)::int AS n FROM $S.winners w ${filterSql}`, params, cfg),
    ]);
    let page = rows.slice(0, limit);
    const more = rows.length > limit;
    if (more && rows[limit].draw_id === page[page.length - 1].draw_id) {
      // never split a draw across pages: drop its rows, or include them all if the page is one draw
      const lastId = page[page.length - 1].draw_id;
      const trimmed = page.filter((r) => r.draw_id !== lastId);
      page = trimmed.length ? trimmed : rows.filter((r) => r.draw_id === lastId);
    }
    const lastId = page.length ? page[page.length - 1].draw_id : null;
    const hasMore = rows.some((r) => Number(r.draw_id) < Number(lastId));
    return send(res, 200, {
      items: page.map(winnerItem),
      nextBefore: hasMore ? Number(lastId) : null,
      total: total[0].n,
    });
  } catch (e) {
    console.error('[winners] error:', String(e?.message || e).slice(0, 200));
    return send(res, 500, { error: 'internal error' });
  }
}
