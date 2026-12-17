/**
 * Eschborn's ordinary weeks from 15.02.2027, reviewed on 17.12.2026.
 *
 * The old forecast let single strong weeks (the evening before a fair, events,
 * Carnival's neighbours) into the monthly season. Measured on clean days only,
 * Mon–Fri dinners per week, 2025 / 2026 → old forecast → target:
 *
 *   Feb 16.0k / 14.3k → 20.1k → 16.2k     Jul  9.5k / 10.6k → 12.7k → 11.8k
 *   Mar 13.3k / —     → 17.2k → 15.5k     Nov 15.6k / 15.1k → 19.6k → 16.3k
 *   Apr 11.4k / 11.0k → 14.6k → 13.5k     Dec 15.1k / 16.2k → 18.1k → 16.3k
 *   May 11.5k / 11.6k → 15.1k → 13.8k
 *
 * Targets stand above both years because the store has run some 17 % above the
 * year before since September. March 2026 is left out (dinners booked as
 * lunches). June, August, September and October fit and stay. Fair weeks keep
 * their lift on the lower base.
 *
 * Runs after forecast-fairs27.mjs; rows already reviewed here are skipped, so a
 * second run changes nothing.
 *
 *   node scripts/forecast-eschborn27.mjs [--apply] [--backup=file.json]
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const TAG = ' · Eschborn ordinary weeks 17.12.2026';

/* dinner Mon–Fri and lunch as a factor on the old figure, Saturday as a figure;
   February takes January's week, as its first half already does. */
const MONTHS = {
  '02': { dinnerWeek: [2950, 5000, 3850, 2700, 1650], lunchWeek: [620, 850, 880, 700], sat: 1100 },
  '03': { dinner: 0.90, lunch: 0.88, sat: 1200 },
  '04': { dinner: 0.92, sat: 1200 },
  '05': { dinner: 0.91, sat: 1200 },
  '07': { dinner: 0.93 },
  '11': { dinner: 0.83, lunch: 0.87, sat: 1100 },
  '12': { dinner: 0.90, lunch: 0.80, sat: 1200 },
};

const { data: loc } = await db.from('locations').select('id').eq('name', 'Eschborn').single();
const { data: rows, error } = await db.from('sales_forecasts').select('*').eq('location_id', loc.id)
  .gte('forecast_date', '2027-02-15').lte('forecast_date', '2027-12-31').order('forecast_date').limit(1000);
if (error) throw error;

const changes = [], sum = {};
for (const r of rows) {
  const m = r.forecast_date.slice(5, 7), rule = MONTHS[m], old = Number(r.net_total);
  const day = (new Date(r.forecast_date + 'T12:00:00Z').getUTCDay() + 6) % 7;
  let v = old;
  if (rule && r.source !== 'manual override' && !String(r.source).includes(TAG)) {
    if (r.shift_type === 'dinner' && day === 5) v = rule.sat ?? old;
    else v = rule[`${r.shift_type}Week`]?.[day] ?? Math.round(old * (rule[r.shift_type] ?? 1) / 10) * 10;
    if (Math.abs(v - old) < 5) v = old;
  }
  for (const k of [m, 'total']) { (sum[k] ??= [0, 0])[0] += old; sum[k][1] += v; }
  if (v !== old) changes.push({ r, v });
}
for (const [k, [a, b]] of Object.entries(sum).sort()) console.log(k.padEnd(6), Math.round(a), '→', Math.round(b));
console.log(rows.length, 'shifts ·', changes.length, 'change');
if (backup) writeFileSync(backup, JSON.stringify(changes.map(c => c.r), null, 1));
if (!apply) process.exit(0);
for (const { r, v } of changes) {
  const { error: e } = await db.from('sales_forecasts').update({ net_total: v, source: r.source + TAG }).eq('id', r.id);
  if (e) throw e;
}
console.log('written');
