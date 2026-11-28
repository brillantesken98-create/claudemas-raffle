// Local runner: calls the draw logic directly (no HTTP, no auth).
//   node --env-file=.env.local scripts/run-draw.mjs [--draw-id <ms>] [--takeover]
//        [--simulate-crash-after-signature]
// --draw-id     draw a specific 10-minute cutoff (default: the current one)
// --takeover    expire the lease of a 'running' draw first (test resume after a crash)
// --simulate-crash-after-signature  throw right after the payout signature is stored (before broadcast)
import { loadConfig } from '../lib/config.js';
import { ensureSchema, q } from '../lib/db.js';
import { runDraw } from '../lib/draw.js';
import { SimulatedCrash } from '../lib/payouts.js';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};

const cfg = loadConfig();
const drawId = val('--draw-id') ? Number(val('--draw-id')) : undefined;
const hooks = {};
if (flag('--simulate-crash-after-signature')) {
  hooks.afterSignatureStored = async (p) => {
    console.error(`[run-draw] signature stored for payout ${p.id} (${p.signature}); simulating crash`);
    throw new SimulatedCrash();
  };
}

if (flag('--takeover')) {
  if (!drawId) throw new Error('--takeover needs --draw-id');
  await ensureSchema(cfg);
  const r = await q(
    `UPDATE $S.draws SET lease_until = now() - interval '1 second' WHERE draw_id = $1 AND status = 'running' RETURNING draw_id`,
    [drawId],
    cfg,
  );
  console.error(`[run-draw] lease expired for ${r.length} draw(s)`);
}

try {
  const result = await runDraw(cfg, { drawId, hooks, log: (m) => console.error(`[draw] ${m}`) });
  console.log(JSON.stringify(result, null, 2));
} catch (e) {
  if (e?.simulatedCrash) {
    console.error('[run-draw] crashed (simulated)');
    process.exit(3);
  }
  console.error(`[run-draw] failed: ${String(e?.message || e)}`);
  process.exit(1);
}
