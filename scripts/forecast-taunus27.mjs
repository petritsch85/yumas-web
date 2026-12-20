/**
 * Taunus, May to December 2027, reviewed on 20.12.2026.
 *
 * The forecast stood 9 % above 2026 with only 1 % more shifts, while the average per
 * shift has been flat since October (the opening growth is over). New level for each
 * month, lunch and dinner apart: the 2026 average per shift (invoiced events
 * included) +2 %, times the shifts planned for 2027. The days of a month keep their
 * proportions, so fairs and weekdays stay as they were.
 *
 * AVG26 = net per open shift in 2026, all channels; December with the forecast for
 * 20.–31.12. Runs last, after forecast-eschborn-spring27.mjs; does nothing once its
 * rows are tagged.
 *
 *   node scripts/forecast-taunus27.mjs [--apply] [--backup=file.json]
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const TAG = ' · Taunus 2026 per shift +2 % 20.12.2026';
const GROWTH = 1.02;
const AVG26 = {
  '05': { lunch: 892, dinner: 1120 }, '06': { lunch: 1058, dinner: 1231 },
  '07': { lunch: 1010, dinner: 958 }, '08': { lunch: 1180, dinner: 629 },
  '09': { lunch: 954, dinner: 1003 }, '10': { lunch: 1028, dinner: 1129 },
  '11': { lunch: 1126, dinner: 1102 }, '12': { lunch: 829, dinner: 1333 },
};

const { data: loc } = await db.from('locations').select('id').eq('name', 'Taunus').single();
const { data: rows, error } = await db.from('sales_forecasts').select('*').eq('location_id', loc.id)
  .gte('forecast_date', '2027-05-01').lte('forecast_date', '2027-12-31').order('forecast_date').limit(1000);
if (error) throw error;
if (rows.some(r => String(r.source).includes(TAG))) { console.log('already applied'); process.exit(0); }
const sum = rs => rs.reduce((t, r) => t + Number(r.net_total), 0);
const changes = [], total = [0, 0], week = {};
for (const [m, avg] of Object.entries(AVG26)) {
  const line = [m], month = [0, 0];
  for (const shift of ['lunch', 'dinner']) {
    const all = rows.filter(r => r.forecast_date.slice(5, 7) === m && r.shift_type === shift && Number(r.net_total) > 0);
    const free = all.filter(r => r.source !== 'manual override'), fixed = sum(all) - sum(free);
    const factor = (avg[shift] * GROWTH * all.length - fixed) / sum(free);
    let after = fixed;
    for (const r of free) {
      const v = Math.round(Number(r.net_total) * factor / 10) * 10; after += v;
      if (v !== Number(r.net_total)) changes.push({ r, v });
      const w = ((week[`${m} ${shift}`] ??= {})[new Date(r.forecast_date + 'T12:00:00Z').getUTCDay()] ??= []); w.push(v);
    }
    line.push(shift, all.length, Math.round(sum(all)), '→', after, `(×${factor.toFixed(2)})`);
    month[0] += sum(all); month[1] += after;
  }
  total[0] += month[0]; total[1] += month[1];
  console.log(...line, '| month', Math.round(month[0]), '→', month[1]);
}
console.log('May–Dec', Math.round(total[0]), '→', total[1], '·', changes.length, 'shifts change · by hand', rows.filter(r => r.source === 'manual override').length);
for (const [k, d] of Object.entries(week)) console.log(k, Object.entries(d).map(([w, v]) => `${'So Mo Di Mi Do Fr Sa'.split(' ')[w]} ${Math.min(...v)}–${Math.max(...v)}`).join(' '));
if (backup) writeFileSync(backup, JSON.stringify(changes.map(c => c.r), null, 1));
if (!apply) process.exit(0);
for (const { r, v } of changes) {
  const { error: e } = await db.from('sales_forecasts').update({ net_total: v, source: r.source + TAG }).eq('id', r.id);
  if (e) throw e;
}
console.log('written');
