/**
 * January 2027, reviewed on 17.12.2026 against the Januaries on file.
 *
 * Replaces the January of forecast-dec26-2027.mjs, so run this after it. Levels
 * are net sales of all channels, read from January 2026 (Eschborn also 2025) and
 * the run-rate of Sep to mid-Dec 2026, rounded, leaning to the cautious side.
 *
 *  first week  04.–10.01.: dinners reached 60 % of an ordinary January week in
 *              Westend, about 75 % in Taunus and 40 % in Eschborn (2025 and 2026
 *              alike); lunches 82 %, 83 % and 72 %.
 *  holidays    Hessen's school holidays run to Tue 12.01.2027 (2026: to 10.01.),
 *              so that Monday and Tuesday stay below an ordinary week.
 *  Heimtextil  12.–15.01.: no +55 % in Eschborn. Its Heimtextil week came to no
 *              more than the two weeks after it in 2026 and to 79 % in 2025; the
 *              lift had been measured against the weak first week. Westend keeps
 *              a small lift.
 *  Ambiente    from Fri 29.01.: the eve and the first two days are the strong ones
 *              in Eschborn (2025 and 2026: Thu 4.6–5.7k, Fri 4.6–5.0k, Sat 4.1k).
 *
 *   node scripts/forecast-jan27.mjs            → shows
 *   node scripts/forecast-jan27.mjs --apply    → writes
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const SOURCE = 'January review 17.12.2026 · Jan 2025/2026 pattern · run-rate 09–12/2026 + TGTG est.';

/* Mon…Sun; null = no shift that day. */
const _ = null;
const WEEKS = {
  '2026-12-28': { Westend: { dinner: [_, _, _, _, _, 1400, 1150] }, Taunus: { dinner: [_, _, _, _, _, 800, _] } },
  '2027-01-04': {
    Westend:  { lunch: [1350, 1750, 1650, 1650, 1050], dinner: [_, 1050, 1000, 1350, 1500, 1500, 900] },
    Taunus:   { lunch: [800, 980, 1050, 1130, 640],    dinner: [_, 800, 850, 800, 1200, 1150, _] },
    Eschborn: { lunch: [480, 520, 660, 490],           dinner: [800, 1000, 1800, 1700, 900, 550, _] },
  },
  '2027-01-11': {
    Westend:  { lunch: [1600, 2000, 1980, 1950, 1270], dinner: [_, 2250, 2350, 2150, 2500, 2150, 1000] },
    Taunus:   { lunch: [1050, 1230, 1180, 1250, 800],  dinner: [_, 1050, 1150, 1200, 1450, 1400, _] },
    Eschborn: { lunch: [450, 620, 750, 630],           dinner: [2600, 4600, 3700, 2600, 1500, 1100, _] },
  },
  '2027-01-18': {
    Westend:  { lunch: [1800, 2100, 1980, 1950, 1270], dinner: [_, 2100, 1950, 1950, 2350, 2300, 1200] },
    Taunus:   { lunch: [1150, 1300, 1180, 1250, 800],  dinner: [_, 1150, 1150, 1250, 1500, 1400, _] },
    Eschborn: { lunch: [600, 820, 850, 680],           dinner: [2950, 5000, 3850, 2700, 1650, 1100, _] },
  },
};
WEEKS['2027-01-25'] = structuredClone(WEEKS['2027-01-18']);
WEEKS['2027-01-25'].Eschborn.dinner = [2950, 5000, 3850, 3800, 3800, 3000, _];

const { data: locs } = await db.from('locations').select('id,name');
const { data: now, error } = await db.from('sales_forecasts').select('*').gte('forecast_date', '2027-01-01').lte('forecast_date', '2027-01-31').limit(1000);
if (error) throw error;
if (backup) writeFileSync(backup, JSON.stringify(now, null, 1));

const want = new Map();
for (const [monday, stores] of Object.entries(WEEKS)) for (const [store, shifts] of Object.entries(stores))
  for (const [shift, values] of Object.entries(shifts)) values.forEach((v, i) => {
    const date = new Date(Date.parse(`${monday}T12:00:00Z`) + i * 864e5).toISOString().slice(0, 10);
    if (v !== null) want.set(`${locs.find(l => l.name === store).id}|${date}|${shift}`, v);
  });

const sum = {}, add = (k, i, v) => { (sum[k] ??= [0, 0])[i] += v; };
const changes = [], unmatched = [];
for (const r of now) {
  const k = `${r.location_id}|${r.forecast_date}|${r.shift_type}`, store = locs.find(l => l.id === r.location_id).name;
  const monday = new Date(Date.parse(r.forecast_date + 'T12:00:00Z') - ((new Date(r.forecast_date + 'T12:00:00Z').getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10);
  const manual = r.source === 'manual override';
  if (!want.has(k) && !manual) unmatched.push(k);
  const v = manual ? Number(r.net_total) : want.get(k) ?? Number(r.net_total);
  want.delete(k);
  for (const g of [`${store} ${monday}`, `${store} total`, `Group ${monday}`, 'Group total']) { add(g, 0, Number(r.net_total)); add(g, 1, v); }
  if (!manual) changes.push({ id: r.id, v });
}
for (const [k, [a, b]] of Object.entries(sum).sort()) console.log(k.padEnd(22), Math.round(a), '→', Math.round(b));
console.log('rows', now.length, '· changed', changes.length, '· forecast rows without a new figure', unmatched, '· figures without a row', [...want.keys()]);
if (!apply) process.exit(0);
for (const c of changes) {
  const { error: e } = await db.from('sales_forecasts').update({ net_total: c.v, source: SOURCE }).eq('id', c.id);
  if (e) throw e;
}
console.log('written');
