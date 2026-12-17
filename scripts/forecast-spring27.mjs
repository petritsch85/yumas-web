/**
 * Eschborn's March and April 2027 and everyone's Easter weeks, reviewed on 17.12.2026.
 *
 * Two things the earlier scripts could not see:
 *  - The event bills of January to May 2026 were only imported on 17.12.2026. With
 *    them, and without the largest one-off events, Eschborn took about 23–24k € in
 *    an ordinary March week and 21–22k € in April, against 20k and 18k forecast.
 *  - Easter 2027 falls on 28 March, with Hesse's school holidays from 22.03. to
 *    02.04. The same two weeks of 2026 (30.03. and 06.04.) brought Eschborn
 *    8.3k / 7.1k, Westend 12.7k / 15.8k and Taunus 7.1k / 10.5k.
 *
 * WEEKS holds each week's target; the shifts of the week keep their proportions.
 * April's last week is scaled like the others, its days of May stay as they are.
 *
 * Runs after forecast-eschborn27.mjs; rows already reviewed here are skipped, so a
 * second run changes nothing.
 *
 *   node scripts/forecast-spring27.mjs [--apply] [--backup=file.json]
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const TAG = ' · spring and Easter 17.12.2026';

const WEEKS = {
  Eschborn: {
    '2027-03-01': 24000, '2027-03-08': 24000, '2027-03-15': 32000, // ISH
    '2027-03-22': 9500, '2027-03-29': 9000,
    '2027-04-05': 21000, '2027-04-12': 21000, '2027-04-19': 21000, '2027-04-26': 21000,
  },
  Westend: { '2027-03-22': 14000, '2027-03-29': 16000 },
  Taunus:  { '2027-03-22': 8000,  '2027-03-29': 10500 },
};
/* The whole week 26.04. before the Labour Day weekend, so its factor equals the weeks before. */
const FULL_WEEK = { '2027-04-26': '2027-04-19' };

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const { data: locs } = await db.from('locations').select('id,name');
const changes = [], months = {};
for (const [store, weeks] of Object.entries(WEEKS)) {
  const id = locs.find(l => l.name === store).id;
  const { data: rows, error } = await db.from('sales_forecasts').select('*').eq('location_id', id)
    .gte('forecast_date', '2027-03-01').lte('forecast_date', '2027-05-02').order('forecast_date');
  if (error) throw error;
  const inWeek = w => rows.filter(r => r.forecast_date >= w && r.forecast_date <= addDays(w, 6));
  const total = rs => rs.reduce((t, r) => t + Number(r.net_total), 0);
  for (const [w, target] of Object.entries(weeks)) {
    const wk = inWeek(w);
    if (wk.some(r => String(r.source).includes(TAG))) { console.log(store, w, 'already reviewed'); continue; }
    const fixed = wk.filter(r => r.source === 'manual override'), free = wk.filter(r => r.source !== 'manual override');
    const factor = FULL_WEEK[w] ? target / total(inWeek(FULL_WEEK[w])) : (target - total(fixed)) / total(free);
    let after = total(fixed);
    for (const r of free) {
      const v = r.forecast_date >= '2027-05-01' ? Number(r.net_total) : Math.round(Number(r.net_total) * factor / 10) * 10;
      after += v;
      const m = `${store} ${r.forecast_date.slice(0, 7)}`;
      (months[m] ??= 0); months[m] += v - Number(r.net_total);
      if (v !== Number(r.net_total)) changes.push({ r, v });
    }
    console.log(store.padEnd(9), w, Math.round(total(wk)), '→', after);
  }
}
console.log(Object.entries(months).map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${Math.round(v)}`).join(' · '));
console.log(changes.length, 'shifts change, total', Math.round(changes.reduce((t, c) => t + c.v - Number(c.r.net_total), 0)));
if (backup) writeFileSync(backup, JSON.stringify(changes.map(c => c.r), null, 1));
if (!apply) process.exit(0);
for (const { r, v } of changes) {
  const { error } = await db.from('sales_forecasts').update({ net_total: v, source: r.source + TAG }).eq('id', r.id);
  if (error) throw error;
}
console.log('written');
