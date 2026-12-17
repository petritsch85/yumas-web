/**
 * Early February and the fair weeks of 2027, reviewed on 17.12.2026.
 *
 * Follows forecast-dec26-2027.mjs, whose flat fair lift it replaces; run it after
 * that one. Every fair since Nov 2024 was measured night by night against the
 * median of the same weekday in the clean weeks around it (no holidays, no other
 * fair). Figures are whole nights, net, all channels.
 *
 *  Ambiente    Eschborn +23 % / +52 %, all of it on the eve, Friday and Saturday;
 *              the closing Tuesday came in below an ordinary one both years.
 *  Carnival    08.–09.02.: Eschborn's Monday and Tuesday and Westend's Tuesday to
 *              Thursday dinners were a third or more down in 2026.
 *  ISH         Eschborn +57 % in 2025: the +55 % stays.
 *  IMEX        not in the old forecast: the eve +52 % / +81 %, the days about +13 %.
 *  ACHEMA      no history of its own; the large industrial fairs average about +60 %,
 *              so the +55 % stays.
 *  Buchmesse   Eschborn: a strong eve (+40 % / +100 %), a weak opening Wednesday
 *              (−45 % / −67 %). Westend +40 % / +44 %: the +40 % stays.
 *  Formnext    Eschborn +4 % / +2 % / +60 %, so +20 % and not +55 %, with a strong eve;
 *              Westend −5 % / +29 %, so +15 % and not +40 %.
 *
 *   node scripts/forecast-fairs27.mjs [--apply] [--backup=file.json]
 */
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';
process.loadEnvFile(new URL('../.env.local', import.meta.url));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const apply = process.argv.includes('--apply');
const backup = process.argv.find(a => a.startsWith('--backup='))?.slice(9);
const SOURCE = 'Fair and February review 17.12.2026 · each fair as measured 2024–2026 + TGTG est.';
const _ = null; // left as it is

/* [store, shift, first day, values from that day on] */
const SETS = [
  ['Eschborn', 'lunch',  '2027-02-01', [620, 850, 880, 700]],
  ['Eschborn', 'dinner', '2027-02-01', [3700, 5000, 3850, 2700, 1650, 1100]],
  ['Taunus',   'dinner', '2027-02-06', [1500]],
  ['Eschborn', 'lunch',  '2027-02-08', [500, 700, 880, 700]],
  ['Eschborn', 'dinner', '2027-02-08', [2300, 2700, 3850, 2400, 1550, 1100]],
  ['Westend',  'lunch',  '2027-02-08', [1750, 2050, 2150, 1700, 1270]],
  ['Westend',  'dinner', '2027-02-09', [1150, 1250, 1350, 2350, 2300, 1100]],
  ['Taunus',   'lunch',  '2027-02-08', [950, 1050]],
  ['Taunus',   'dinner', '2027-02-13', [1500]],
  ['Eschborn', 'dinner', '2027-05-10', [4300, 4700, 4300, 2950]],      // IMEX
  ['Eschborn', 'dinner', '2027-10-05', [6200, 2450]],                  // Buchmesse
  ['Eschborn', 'dinner', '2027-10-25', [4100, 5320, 4850, 3300, 1630]], // Formnext
  ['Westend',  'dinner', '2027-10-26', [1910, 2035, 1765, 2240]],
];

const { data: locs } = await db.from('locations').select('id,name');
const old = [], changes = [], sum = {};
for (const [store, shift, first, values] of SETS) for (const [i, v] of values.entries()) {
  if (v === _) continue;
  const date = new Date(Date.parse(`${first}T12:00:00Z`) + i * 864e5).toISOString().slice(0, 10);
  const { data: r, error } = await db.from('sales_forecasts').select('*')
    .eq('location_id', locs.find(l => l.name === store).id).eq('forecast_date', date).eq('shift_type', shift).maybeSingle();
  if (error) throw error;
  if (!r) { console.log('no forecast row', store, date, shift); continue; }
  if (r.source === 'manual override') { console.log('typed by hand, kept', store, date, shift); continue; }
  old.push(r); changes.push({ id: r.id, v });
  const k = `${store} ${shift} ${first}`; (sum[k] ??= [0, 0])[0] += Number(r.net_total); sum[k][1] += v;
}
for (const [k, [a, b]] of Object.entries(sum)) console.log(k.padEnd(28), Math.round(a), '→', b);
console.log('total', Math.round(Object.values(sum).reduce((t, x) => t + x[0], 0)), '→', Object.values(sum).reduce((t, x) => t + x[1], 0), '·', changes.length, 'shifts');
if (backup) writeFileSync(backup, JSON.stringify(old, null, 1));
if (!apply) process.exit(0);
for (const c of changes) {
  const { error } = await db.from('sales_forecasts').update({ net_total: c.v, source: SOURCE }).eq('id', c.id);
  if (error) throw error;
}
console.log('written');
