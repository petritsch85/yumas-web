'use client';

import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine } from 'recharts';

/**
 * Total net sales by weekday — every Monday side by side, every Tuesday, and so on.
 *
 * A week mixes a quiet Monday with a full Saturday, so a weekly total hides
 * which day moved. Seven small charts, each on its own scale, show how one weekday
 * runs over the months; the dashed line is that weekday's median over the
 * period, so a day above or below it reads at a glance.
 *
 * The forecast runs on from today in orange, the colour forecasts have
 * everywhere in the app. It never enters the median, the mean or the swing: those
 * say what has happened, and a forecast built from them would only be quoting itself.
 */

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const BAR = '#2E7D32';
export const FORECAST_BAR = '#F59E0B';

const eur = (v: number) => v.toLocaleString('de-DE', { maximumFractionDigits: 0 });
export const shortDate = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
export const longDate = (d: string) => new Date(d + 'T12:00:00Z')
  .toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });

const middle = (sorted: number[]) => {
  const mid = Math.floor(sorted.length / 2);
  return !sorted.length ? 0 : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** What an ordinary day of one weekday looks like, shared by every weekday chart. */
export function weekdayStats(values: number[]) {
  /* The median, not the mean, draws the line: one big event night (a Thursday
     at 6k) would otherwise pull it above every ordinary week. */
  const median = middle([...values].sort((a, b) => a - b));
  const mean = values.length ? values.reduce((t, v) => t + v, 0) / values.length : 0;
  /* Swing: the typical distance from the median, as a share of it (the median
     absolute deviation). Like the line, it holds still for an event night, so
     it says how much an ordinary day varies. */
  const mad = middle(values.map(v => Math.abs(v - median)).sort((a, b) => a - b));
  return { n: values.length, median, mean, swing: median > 0 ? (mad / median) * 100 : 0 };
}

/** A weekday worth a chart: open on a few days at least, or forecast to open. */
const MIN_OPEN_DAYS = 4;
const tradingDay = (openDays: number, forecast: boolean) => forecast || openDays >= MIN_OPEN_DAYS;

type Point = { date: string; value: number | null; forecast: number | null };

export function WeekdaySalesCharts({ days, forecast = {}, from, today, title }: {
  /** Total net sales per date, "2026-07-06" → 8.342. Today holds only the shifts already reported. */
  days: Record<string, number>;
  /** Forecast per date for what is not reported yet, from today on. */
  forecast?: Record<string, number>;
  /** First date shown, "2026-07-01". */
  from: string;
  today: string;
  title: string;
}) {
  /* Every date from `from` to the last forecast, so a closed day shows as an
     empty slot rather than vanishing. */
  const until = Object.keys(forecast).sort().at(-1) ?? today;
  const end = until > today ? until : today;
  const byWeekday: Point[][] = WEEKDAYS.map(() => []);
  for (const t = new Date(from + 'T12:00:00Z'); ; t.setUTCDate(t.getUTCDate() + 1)) {
    const d = t.toISOString().slice(0, 10);
    if (d > end) break;
    const value = days[d] ? Math.round(days[d]) : d < today ? 0 : null;
    const planned = forecast[d] ? Math.round(forecast[d]) : null;
    byWeekday[(t.getUTCDay() + 6) % 7].push({ date: d, value, forecast: planned });
  }

  return (
    <div className="mt-4 shrink-0">
      <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
        <div className="text-xs font-bold uppercase tracking-widest text-gray-500">{title}</div>
        <div className="flex items-center gap-3 text-[11px] text-gray-500">
          <span className="inline-flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: BAR }} /> Reported</span>
          <span className="inline-flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: FORECAST_BAR }} /> Forecast</span>
        </div>
      </div>
      <div className="grid gap-3 grid-cols-1 md:grid-cols-2 xl:grid-cols-3">
        {byWeekday.map((points, i) => {
          /* Completed days only: today's takings are still coming in. */
          const open = points.filter(p => p.date < today && (p.value ?? 0) > 0);
          /* A shift that doesn't run on this weekday — lunch at the weekend — gets
             no chart. A day or two it did open for an event (Westend's one
             Saturday lunch) does not make it a trading day. */
          if (!tradingDay(open.length, points.some(p => p.forecast))) return null;
          const { n, median: avg, mean, swing } = weekdayStats(open.map(p => p.value as number));
          return (
            <div key={WEEKDAYS[i]} className="border border-gray-200 rounded-xl bg-white shadow-sm px-3 pt-3 pb-1">
              <div className="flex items-baseline justify-between px-1">
                <span className="text-sm font-bold text-gray-800">{WEEKDAYS[i]}s</span>
                <span className="text-[11px] text-gray-500 tabular-nums">
                  {n
                    ? <>Median {eur(avg)} € · Mean {eur(mean)} € · <span title="How far a typical completed day lands from the median (median absolute deviation ÷ median)">Swing ±{Math.round(swing)}%</span></>
                    : 'Forecast only'}
                </span>
              </div>
              <div style={{ height: 170 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={points} margin={{ top: 10, right: 4, bottom: 0, left: 0 }} barCategoryGap={2}>
                    <CartesianGrid vertical={false} stroke="#f1f5f9" />
                    <XAxis dataKey="date" tickFormatter={shortDate} tick={{ fontSize: 10, fill: '#9ca3af' }}
                      tickLine={false} axisLine={{ stroke: '#e5e7eb' }} interval="preserveStartEnd" minTickGap={18} />
                    {/* Each chart on its own scale: one 4k event on a Sunday
                        must not flatten every other weekday's bars. */}
                    <YAxis domain={[0, 'auto']} width={44} tick={{ fontSize: 10, fill: '#9ca3af' }}
                      tickLine={false} axisLine={false} tickFormatter={v => v >= 1000 ? `${(v / 1000).toLocaleString('de-DE', { maximumFractionDigits: 1 })}k` : String(Math.round(v))} />
                    <Tooltip cursor={{ fill: 'rgba(15,23,42,0.05)' }}
                      formatter={(v, name) => [`${eur(Number(v))} €`, name === 'forecast' ? 'Forecast' : 'Total net sales']}
                      labelFormatter={l => longDate(String(l))}
                      contentStyle={{ fontSize: 12, borderRadius: 8, borderColor: '#e5e7eb' }} />
                    {avg > 0 && <ReferenceLine y={avg} stroke="#6b7280" strokeDasharray="4 3" />}
                    {/* Stacked, because today can be both: lunch reported, dinner still forecast. */}
                    <Bar dataKey="value" stackId="day" fill={BAR} maxBarSize={18} />
                    <Bar dataKey="forecast" stackId="day" fill={FORECAST_BAR} radius={[4, 4, 0, 0]} maxBarSize={18} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m: string) => `${MONTH_NAMES[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`;
type MonthPoint = { month: string; value: number | null; forecast: number | null; n: number };

/**
 * A typical day of each weekday, month by month: the median of that weekday's
 * open days in the month (closed days left out), reported months in green, the
 * forecast months in orange.
 *
 * The daily charts show every day since July; this one shows the level moving
 * over the seasons and what the forecast expects of the same weekday a year on,
 * so a forecast month can be set against the same month last year.
 * A month still running takes its reported days and the forecast for the rest,
 * and counts as forecast.
 */
export function WeekdayMonthlyCharts({ days, forecast = {}, from, until, today, title }: {
  days: Record<string, number>;
  forecast?: Record<string, number>;
  /** First month shown, "2026-01". */
  from: string;
  /** Last month shown, "2027-12". */
  until: string;
  today: string;
  title: string;
}) {
  const months: string[] = [];
  for (let [y, m] = from.split('-').map(Number); `${y}-${String(m).padStart(2, '0')}` <= until; m === 12 ? (y++, m = 1) : m++) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
  }
  /* weekday → month → the open days' takings, and whether any is a forecast. */
  const cells = WEEKDAYS.map(() => new Map<string, { values: number[]; planned: boolean }>());
  const reportedDays = WEEKDAYS.map(() => 0);
  const last = new Date(Date.UTC(Number(until.slice(0, 4)), Number(until.slice(5, 7)), 0)).toISOString().slice(0, 10);
  for (const t = new Date(`${from}-01T12:00:00Z`); ; t.setUTCDate(t.getUTCDate() + 1)) {
    const d = t.toISOString().slice(0, 10);
    if (d > last) break;
    const wd = (t.getUTCDay() + 6) % 7;
    const reported = d < today ? days[d] ?? 0 : 0;
    const planned = d >= today ? (days[d] ?? 0) + (forecast[d] ?? 0) : 0;
    const v = reported || planned;
    if (!(v > 0)) continue;
    if (reported) reportedDays[wd]++;
    const cell = cells[wd].get(d.slice(0, 7)) ?? { values: [], planned: false };
    cell.values.push(v);
    if (!reported) cell.planned = true;
    cells[wd].set(d.slice(0, 7), cell);
  }

  return (
    <div className="mt-6 shrink-0">
      <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
        <div className="text-xs font-bold uppercase tracking-widest text-gray-500">{title}</div>
        <div className="flex items-center gap-3 text-[11px] text-gray-500">
          <span className="inline-flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: BAR }} /> Reported</span>
          <span className="inline-flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: FORECAST_BAR }} /> Forecast</span>
        </div>
      </div>
      <div className="grid gap-3 grid-cols-1 md:grid-cols-2 xl:grid-cols-3">
        {cells.map((byMonth, i) => {
          const points: MonthPoint[] = months.map(m => {
            const c = byMonth.get(m);
            if (!c) return { month: m, value: null, forecast: null, n: 0 };
            const med = Math.round(middle([...c.values].sort((a, b) => a - b)));
            const isForecast = c.planned;
            return { month: m, value: isForecast ? null : med, forecast: isForecast ? med : null, n: c.values.length };
          });
          const hasForecast = points.some(p => p.forecast);
          if (!tradingDay(reportedDays[i], hasForecast)) return null;
          /* Full years side by side: the reported year's typical month against
             the forecast year's, median of the monthly medians each. */
          const year = (y: string, key: 'value' | 'forecast') =>
            middle(points.filter(p => p.month.startsWith(y) && p[key]).map(p => p[key] as number).sort((a, b) => a - b));
          const y1 = from.slice(0, 4), y2 = until.slice(0, 4);
          const a = year(y1, 'value'), b = year(y2, 'forecast');
          return (
            <div key={WEEKDAYS[i]} className="border border-gray-200 rounded-xl bg-white shadow-sm px-3 pt-3 pb-1">
              <div className="flex items-baseline justify-between px-1 gap-2">
                <span className="text-sm font-bold text-gray-800">{WEEKDAYS[i]}s</span>
                <span className="text-[11px] text-gray-500 tabular-nums">
                  {y1} {a ? `${eur(a)} €` : '—'} · {y2} {b ? `${eur(b)} €` : '—'}
                  {a > 0 && b > 0 && <> · <span style={{ color: b >= a ? '#166534' : '#b91c1c' }}>{b >= a ? '+' : ''}{Math.round((b / a - 1) * 100)}%</span></>}
                </span>
              </div>
              <div style={{ height: 170 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={points} margin={{ top: 10, right: 4, bottom: 0, left: 0 }} barCategoryGap={2}>
                    <CartesianGrid vertical={false} stroke="#f1f5f9" />
                    <XAxis dataKey="month" tickFormatter={monthLabel} tick={{ fontSize: 10, fill: '#9ca3af' }}
                      tickLine={false} axisLine={{ stroke: '#e5e7eb' }} interval="preserveStartEnd" minTickGap={14} />
                    <YAxis domain={[0, 'auto']} width={44} tick={{ fontSize: 10, fill: '#9ca3af' }}
                      tickLine={false} axisLine={false} tickFormatter={v => v >= 1000 ? `${(v / 1000).toLocaleString('de-DE', { maximumFractionDigits: 1 })}k` : String(Math.round(v))} />
                    <Tooltip cursor={{ fill: 'rgba(15,23,42,0.05)' }}
                      formatter={(v, name, item) => [`${eur(Number(v))} € (median of ${(item?.payload as MonthPoint)?.n ?? 0} days)`, name === 'forecast' ? 'Forecast' : 'Reported']}
                      labelFormatter={l => monthLabel(String(l))}
                      contentStyle={{ fontSize: 12, borderRadius: 8, borderColor: '#e5e7eb' }} />
                    {a > 0 && <ReferenceLine y={a} stroke="#6b7280" strokeDasharray="4 3" />}
                    <Bar dataKey="value" stackId="m" fill={BAR} radius={[4, 4, 0, 0]} maxBarSize={18} />
                    <Bar dataKey="forecast" stackId="m" fill={FORECAST_BAR} radius={[4, 4, 0, 0]} maxBarSize={18} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
