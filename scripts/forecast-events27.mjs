/**
 * Eschborn's invoiced events in the 2027 forecast, agreed on 17.12.2026.
 *
 * The season of forecast-dec26-2027.mjs reads the Z-reports only, so most of the
 * 139,500 € Eschborn invoiced for events in 2026 (87 bills) never reached 2027.
 * Target for the year: 2026 without its four events above 5,000 € (Zühlke,
 * Kühnhausen, Procter & Gamble, Clearstream in April; 29,200 €), plus the agreed
 * 5 % = 1,035,000 €. The missing 48,700 € goes to the months where 2027 stood below
 * 2026, most of it to January to March, on the Monday to Friday dinners, which is
 * when the events are. Left alone: the first week of January, Carnival, the ISH week
 * (has its own lift) and the Easter holidays.
 *
 * Runs after forecast-spring27.mjs; does nothing once its rows are tagged.
 *
 *   node scripts/forecast-events27.mjs [--apply] [--backup=file.json]
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const TAG = ' · events 17.12.2026';

const ADD = { '01': 7000, '02': 12000, '03': 9000, '07': 3700, '08': 4500, '09': 6000, '10': 3000, '12': 3500 };
const SKIP = [['2027-01-01', '2027-01-10'], ['2027-02-08', '2027-02-09'], ['2027-03-15', '2027-04-02']];

const { data: loc } = await db.from('locations').select('id').eq('name', 'Eschborn').single();
const { data: rows, error } = await db.from('sales_forecasts').select('*').eq('location_id', loc.id)
  .gte('forecast_date', '2027-01-01').lte('forecast_date', '2027-12-31').order('forecast_date').limit(1000);
if (error) throw error;
if (rows.some(r => String(r.source).includes(TAG))) { console.log('already applied'); process.exit(0); }

const eventNight = r => {
  const day = new Date(r.forecast_date + 'T12:00:00Z').getUTCDay();
  return r.shift_type === 'dinner' && day >= 1 && day <= 5 && r.source !== 'manual override' && Number(r.net_total) > 0
    && !SKIP.some(([a, b]) => r.forecast_date >= a && r.forecast_date <= b);
};
const total = rs => rs.reduce((t, r) => t + Number(r.net_total), 0);
const changes = [];
for (let m = 1; m <= 12; m++) {
  const k = String(m).padStart(2, '0'), month = rows.filter(r => r.forecast_date.slice(5, 7) === k);
  const nights = ADD[k] ? month.filter(eventNight) : [];
  const factor = nights.length ? 1 + ADD[k] / total(nights) : 1;
  let plus = 0;
  for (const r of nights) { const v = Math.round(Number(r.net_total) * factor / 10) * 10; plus += v - Number(r.net_total); changes.push({ r, v }); }
  console.log(k, Math.round(total(month)), '→', Math.round(total(month) + plus), nights.length ? `(${nights.length} nights ×${factor.toFixed(2)})` : '');
}
console.log('year', Math.round(total(rows)), '→', Math.round(total(rows) + changes.reduce((t, c) => t + c.v - Number(c.r.net_total), 0)));
if (backup) writeFileSync(backup, JSON.stringify(changes.map(c => c.r), null, 1));
if (!apply) process.exit(0);
for (const { r, v } of changes) {
  const { error: e } = await db.from('sales_forecasts').update({ net_total: v, source: r.source + TAG }).eq('id', r.id);
  if (e) throw e;
}
console.log('written');
