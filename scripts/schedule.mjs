// Creates or updates the single QStash schedule that triggers /api/draw every 10 minutes.
// Run manually (never on deploy):  node --env-file=.env.local scripts/schedule.mjs
// Prints only the schedule id.
import { Client } from '@upstash/qstash';

const token = process.env.QSTASH_TOKEN;
if (!token) {
  console.error('QSTASH_TOKEN is not set');
  process.exit(1);
}
const siteUrl = (process.env.SITE_URL || 'https://claudemasraffle.fun').replace(/\/+$/, '');
const destination = `${siteUrl}/api/draw`;

const client = new Client({ token, ...(process.env.QSTASH_URL ? { baseUrl: process.env.QSTASH_URL } : {}) });

try {
  const existing = (await client.schedules.list()).filter((s) => s.destination === destination);
  const { scheduleId } = await client.schedules.create({
    destination,
    cron: '*/10 * * * *',
    method: 'POST',
    retries: 2,
    ...(existing[0] ? { scheduleId: existing[0].scheduleId } : {}),
  });
  if (existing.length > 1) console.error(`note: ${existing.length - 1} other schedule(s) target ${destination}; left untouched`);
  console.log(scheduleId);
} catch (e) {
  console.error(`schedule failed: ${String(e?.message || e).slice(0, 200)}`);
  process.exit(1);
}
