/**
 * Taunus 2027 at +15 % on 2026 (537.3k → 617.8k), set by the owner on 20.12.2026:
 * the restaurant is still ramping up.
 *
 * Every open shift is lifted by a factor that grows through the year: ×1.05 in
 * January (level with January 2026), then the same step more each month, the step
 * being what reaches the target. Shifts, weekdays and fairs stay as they were.
 * The target includes the 800 € invoice already booked for 28.01.2027.
 *
 * Runs last, after forecast-barbacoa27.mjs; does nothing once its rows are tagged.
 *
 *   node scripts/forecast-taunus-ramp27.mjs [--apply] [--backup=file.json]
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const TAG = ' · Taunus ramp-up +15 % 20.12.2026';
const SALES26 = [48465, 51446, 56149, 46358, 38687, 45778, 35844, 34296, 44067, 48587, 45687, 41895];
const INVOICED = 800, START = 1.05;
const TARGET = SALES26.reduce((a, b) => a + b, 0) * 1.15 - INVOICED;

const { data: loc } = await db.from('locations').select('id').eq('name', 'Taunus').single();
const { data: rows, error } = await db.from('sales_forecasts').select('*').eq('location_id', loc.id)
  .gte('forecast_date', '2027-01-01').lte('forecast_date', '2027-12-31').order('forecast_date').limit(1000);
if (error) throw error;
if (rows.some(r => String(r.source).includes(TAG))) { console.log('already applied'); process.exit(0); }
const month = r => Number(r.forecast_date.slice(5, 7)) - 1, net = r => Number(r.net_total);
const free = rows.filter(r => r.source !== 'manual override');
const sum = (rs, f = net) => rs.reduce((t, r) => t + f(r), 0);
const step = (TARGET - sum(rows) - (START - 1) * sum(free)) / sum(free, r => net(r) * month(r));
const changes = free.map(r => ({ r, v: Math.round(net(r) * (START + step * month(r))) }));
const after = new Map(changes.map(c => [c.r.id, c.v]));
for (let m = 0; m < 12; m++) {
  const rs = rows.filter(r => month(r) === m), n = rs.filter(r => net(r) > 0).length, x = m ? 0 : INVOICED;
  const a = sum(rs) + x, b = sum(rs, r => after.get(r.id) ?? net(r)) + x;
  console.log(m + 1, '2026', SALES26[m], '| was', Math.round(a), '→', Math.round(b), `(×${(START + step * m).toFixed(3)})`, 'y/y', ((b / SALES26[m] - 1) * 100).toFixed(1) + '%', '·', n, 'shifts', Math.round(b / n));
}
const total = sum(rows, r => after.get(r.id) ?? net(r)) + INVOICED;
console.log('year', Math.round(sum(rows)) + INVOICED, '→', Math.round(total), 'y/y', ((total / SALES26.reduce((a, b) => a + b, 0) - 1) * 100).toFixed(2) + '%');
if (backup) writeFileSync(backup, JSON.stringify(rows, null, 1));
if (!apply) process.exit(0);
for (const { r, v } of changes) {
  const { error: e } = await db.from('sales_forecasts').update({ net_total: v, source: r.source + TAG }).eq('id', r.id);
  if (e) throw e;
}
console.log('written', changes.length);
