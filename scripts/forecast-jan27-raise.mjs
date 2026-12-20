/**
 * January 2027 raised to about 215k net (from 208.7k), agreed 20.12.2026.
 *
 * The review of 17.12.2026 had leaned to the cautious side: with three more open
 * shifts it still came out below January 2026. Like for like (same weeks, same
 * channels) the group was flat in November, so last January is the level.
 *
 *  Westend   as January 2026, plus the fifth Sunday.
 *  Taunus    slightly below 2026: December was weak, and the 3.7k of Fri
 *            30.01.2026 is not taken as repeating.
 *  Eschborn  first week nearer 2026; Ambiente's eve and first two days
 *            (28.–30.01.) at 13.0k, still under the 14.7k they made in Feb 2026.
 *
 * Runs last, after forecast-events27.mjs. The figures are final levels, so
 * running it twice changes nothing.
 *
 *   node scripts/forecast-jan27-raise.mjs [--backup=file]   → shows
 *   node scripts/forecast-jan27-raise.mjs --apply           → writes
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const SOURCE = 'January raised 20.12.2026 · level of Jan 2026 + Ambiente from 29.01. · incl. TGTG est.';

/* Mon…Sun; null = the figure stays as it is. */
const _ = null;
const WEEKS = {
  '2026-12-28': { Westend: { dinner: [_, _, _, _, _, 1500, 1150] } },
  '2027-01-04': {
    Westend:  { lunch: [1350, 1850, 1700, 1700, 1100], dinner: [_, 1050, 1000, 1400, 1650, 1500, 1000] },
    Taunus:   { dinner: [_, 800, 850, 850, 1300, 1200, _] },
    Eschborn: { dinner: [800, 1000, 1800, 2000, 1050, 550, _] },
  },
  '2027-01-11': {
    Westend:  { lunch: [1650, 2150, 2050, 1950, 1400], dinner: [_, 2250, 2450, 2200, 2500, 2350, 1050] },
    Taunus:   { dinner: [_, 1100, 1200, 1200, 1500, 1500, _] },
  },
  '2027-01-18': {
    Westend:  { lunch: [1850, 2150, 2050, 2050, 1400], dinner: [_, 2200, 2000, 2050, 2450, 2450, 1250] },
    Taunus:   { dinner: [_, 1200, 1200, 1250, 1550, 1500, _] },
  },
  '2027-01-25': {
    Westend:  { lunch: [1850, 2150, 2050, 2050, 1400], dinner: [_, 2200, 2000, 2050, 2500, 2600, 1300] },
    Taunus:   { dinner: [_, 1200, 1200, 1250, 1550, 1500, _] },
    Eschborn: { dinner: [_, _, _, 4900, 4650, 3450, _] },
  },
};

const { data: locs } = await db.from('locations').select('id,name');
const { data: now, error } = await db.from('sales_forecasts').select('*').gte('forecast_date', '2027-01-01').lte('forecast_date', '2027-01-31').limit(1000);
if (error) throw error;
if (backup) writeFileSync(backup, JSON.stringify(now, null, 1));
const want = new Map();
for (const [monday, stores] of Object.entries(WEEKS)) for (const [store, shifts] of Object.entries(stores))
  for (const [shift, values] of Object.entries(shifts)) values.forEach((v, i) => {
    const date = new Date(Date.parse(`${monday}T12:00:00Z`) + i * 864e5).toISOString().slice(0, 10);
    if (v !== null) want.set(`${store}|${date}|${shift}`, v);
  });

const changes = [], day = {}, tot = {};
for (const r of now) {
  const store = locs.find(l => l.id === r.location_id).name, k = `${store}|${r.forecast_date}|${r.shift_type}`;
  const old = Number(r.net_total), v = r.source === 'manual override' ? old : want.get(k) ?? old;
  want.delete(k);
  if (v !== old) changes.push({ id: r.id, v });
  const d = (day[r.forecast_date] ??= {});
  (d[`${store} ${r.shift_type}`] ??= [0, 0])[0] += old; d[`${store} ${r.shift_type}`][1] += v;
  for (const g of [`${store} ${r.shift_type}`, store, 'Stores']) { (tot[g] ??= [0, 0])[0] += old; tot[g][1] += v; }
}
for (const d of Object.keys(day).sort()) {
  const wd = 'So Mo Di Mi Do Fr Sa'.split(' ')[new Date(d + 'T12:00:00Z').getUTCDay()];
  const c = k => { const x = day[d][k]; return x ? (x[0] === x[1] ? `${x[1]}` : `${x[0]}>${x[1]}`) : '-'; };
  const s = Object.values(day[d]).reduce((t, x) => [t[0] + x[0], t[1] + x[1]], [0, 0]);
  console.log(wd, d.slice(8), ['Westend', 'Taunus', 'Eschborn'].flatMap(n => [c(`${n} lunch`), c(`${n} dinner`)]).join(' | '), '=', s.join(' > '));
}
for (const [k, [a, b]] of Object.entries(tot)) console.log(k.padEnd(18), a, '→', b);
console.log('rows', now.length, '· to change', changes.length, '· figures without a row', [...want.keys()], '· manual', now.filter(r => r.source === 'manual override').length);
if (!apply) process.exit(0);
for (const c of changes) { const { error: e } = await db.from('sales_forecasts').update({ net_total: c.v, source: SOURCE }).eq('id', c.id); if (e) throw e; }
console.log('written');
