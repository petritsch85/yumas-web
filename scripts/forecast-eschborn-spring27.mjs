/**
 * Eschborn's large spring events in the 2027 forecast, agreed 20.12.2026.
 *
 * forecast-events27.mjs left last year's events above 5,000 € out as one-offs.
 * Three fell in January to April (Kühnhausen 6.5k, Procter & Gamble 6.0k,
 * Clearstream 5.9k) and were the whole gap to 2026. The customers may change, but
 * events of that size do come every year: 17k.
 *
 * March and April are planned as one period. Both years have seven ordinary weeks and
 * two Easter holiday weeks in it, but 2026 had four of the seven in March and 2027
 * has three: the week that leaves March arrives in April. So 4k goes on the Monday
 * to Thursday dinners of 01.–18.03. and 13k on those of 05.–29.04.
 * STILL TO BE SOLD: if nothing is booked by mid-February 2027, take it out again.
 *
 * Runs last, after forecast-jan27-raise.mjs; does nothing once its rows are tagged.
 *
 *   node scripts/forecast-eschborn-spring27.mjs [--apply] [--backup=file.json]
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const TAG = ' · large spring events 20.12.2026 (to be sold)';
const PERIODS = [['2027-03-01', '2027-03-18', 4000], ['2027-04-05', '2027-04-29', 13000]];

const { data: loc } = await db.from('locations').select('id').eq('name', 'Eschborn').single();
const { data: rows, error } = await db.from('sales_forecasts').select('*').eq('location_id', loc.id).eq('shift_type', 'dinner')
  .gte('forecast_date', '2027-03-01').lte('forecast_date', '2027-04-30').order('forecast_date');
if (error) throw error;
if (rows.some(r => String(r.source).includes(TAG))) { console.log('already applied'); process.exit(0); }
const changes = [];
for (const [from, to, add] of PERIODS) {
  const nights = rows.filter(r => r.forecast_date >= from && r.forecast_date <= to && r.source !== 'manual override'
    && [1, 2, 3, 4].includes(new Date(r.forecast_date + 'T12:00:00Z').getUTCDay()));
  const each = Math.round(add / nights.length / 10) * 10;
  for (const r of nights) changes.push({ r, v: Number(r.net_total) + each });
  console.log(from, to, nights.length, 'nights, each +', each, '=', each * nights.length);
}
if (backup) writeFileSync(backup, JSON.stringify(changes.map(c => c.r), null, 1));
if (!apply) process.exit(0);
for (const { r, v } of changes) {
  const { error: e } = await db.from('sales_forecasts').update({ net_total: v, source: r.source + TAG }).eq('id', r.id);
  if (e) throw e;
}
console.log('written');
