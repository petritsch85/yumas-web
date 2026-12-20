/**
 * Barbacoa lunch dishes +0.50 € from 01.01.2027 (burrito, bowl, quesadilla, salad,
 * with and without guacamole), agreed 20.12.2026. Volumes unchanged.
 *
 * Dishes sold at the till per lunch shift, 01.07.–18.12.2026 (343 shifts), times the
 * lunch shifts of 2027, times 0.50 € less 7 % VAT. Spread over each restaurant's
 * lunches in proportion to their sales. Not in it: the dinner menu's Beef Burrito,
 * gringas, extras, webshop, Wolt and Lieferando.
 *
 * Runs last, after forecast-taunus27.mjs; does nothing once its rows are tagged.
 *
 *   node scripts/forecast-barbacoa27.mjs [--apply] [--backup=file.json]
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const TAG = ' · Barbacoa +0.50 €';
const NET = 0.5 / 1.07;
const PER_SHIFT = { Westend: 3376 / 123, Taunus: 1227 / 123, Eschborn: 646 / 97 };

const changes = []; let total = 0;
for (const [store, dishes] of Object.entries(PER_SHIFT)) {
  const { data: loc } = await db.from('locations').select('id').eq('name', store).single();
  const { data: rows, error } = await db.from('sales_forecasts').select('*').eq('location_id', loc.id).eq('shift_type', 'lunch')
    .gte('forecast_date', '2027-01-01').lte('forecast_date', '2027-12-31').gt('net_total', 0).order('forecast_date').limit(1000);
  if (error) throw error;
  if (rows.some(r => String(r.source).includes(TAG))) { console.log(store, 'already applied'); continue; }
  const sales = rows.reduce((t, r) => t + Number(r.net_total), 0), add = dishes * rows.length * NET;
  let plus = 0;
  for (const r of rows.filter(x => x.source !== 'manual override')) {
    const v = Math.round(Number(r.net_total) * (1 + add / sales) * 100) / 100;
    plus += v - Number(r.net_total); changes.push({ r, v });
  }
  total += plus;
  console.log(store, rows.length, 'lunches ·', Math.round(dishes * rows.length), 'dishes ·', Math.round(sales), '+', Math.round(plus), `(${(add / sales * 100).toFixed(2)} %)`);
}
console.log('total +', Math.round(total));
if (backup) writeFileSync(backup, JSON.stringify(changes.map(c => c.r), null, 1));
if (!apply) process.exit(0);
for (const { r, v } of changes) {
  const { error: e } = await db.from('sales_forecasts').update({ net_total: v, source: r.source + TAG }).eq('id', r.id);
  if (e) throw e;
}
console.log('written', changes.length);
