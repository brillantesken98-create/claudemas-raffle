// Creates or updates the QStash schedules: /api/draw every 10 minutes, /api/x-tick every 30 minutes and
// /api/claim-fees every hour.
// Run manually (never on deploy):  node --env-file=.env.local scripts/schedule.mjs
// Prints only each path and its schedule id.
import { Client } from '@upstash/qstash';

const token = process.env.QSTASH_TOKEN;
if (!token) {
  console.error('QSTASH_TOKEN is not set');
  process.exit(1);
}
const siteUrl = (process.env.SITE_URL || 'https://claudemasraffle.fun').replace(/\/+$/, '');
const client = new Client({ token, ...(process.env.QSTASH_URL ? { baseUrl: process.env.QSTASH_URL } : {}) });

// Idempotent: a schedule that already targets the destination is updated in place, never duplicated.
const JOBS = [
  { path: '/api/draw', cron: '*/10 * * * *' },
  { path: '/api/x-tick', cron: '*/30 * * * *' }, // Santa Claude on X (does nothing until X_ENABLED=true)
  { path: '/api/claim-fees', cron: '5 * * * *' }, // hourly pump.fun creator-fee claim (skips when little is waiting)
];

try {
  const all = await client.schedules.list();
  for (const job of JOBS) {
    const destination = `${siteUrl}${job.path}`;
    const existing = all.filter((s) => s.destination === destination);
    const { scheduleId } = await client.schedules.create({
      destination,
      cron: job.cron,
      method: 'POST',
      retries: 2,
      ...(existing[0] ? { scheduleId: existing[0].scheduleId } : {}),
    });
    if (existing.length > 1) console.error(`note: ${existing.length - 1} other schedule(s) target ${destination}; left untouched`);
    console.log(`${job.path} ${scheduleId}`);
  }
} catch (e) {
  console.error(`schedule failed: ${String(e?.message || e).slice(0, 200)}`);
  process.exit(1);
}
