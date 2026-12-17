'use client';

import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine } from 'recharts';
import type { CustomerChannel } from '@/lib/customer-data';
import { WEEKDAYS, FORECAST_BAR, shortDate, longDate, weekdayStats } from '@/components/weekday-sales-charts';

/**
 * Customers by weekday, each bar split by sales channel — the counterpart of
 * the sales charts, with the same days, scales, median line and forecast.
 */

/* Orderbird light blue and Webshop red by choice; the other three were picked so
   that any two can touch and still be told apart, with colour-blind eyes too. */
export const CHANNELS: { key: CustomerChannel; label: string; color: string }[] = [
  { key: 'orderbird',  label: 'Orderbird',  color: '#6CB9F0' },
  { key: 'webshop',    label: 'Webshop',    color: '#D92626' },
  { key: 'wolt',       label: 'Wolt',       color: '#4A3AA7' },
  { key: 'lieferando', label: 'Lieferando', color: '#1A9E6A' },
  { key: 'bills',      label: 'Bills',      color: '#C026D3' },
];

export type ChannelDay = Partial<Record<CustomerChannel, number>>;
type Point = ChannelDay & { date: string; total: number; forecast: number | null; estimated: CustomerChannel[] };

const num = (v: number) => v.toLocaleString('de-DE', { maximumFractionDigits: 0 });

function DayTooltip({ active, payload }: { active?: boolean; payload?: readonly { payload?: Point }[] }) {
  const p = active ? payload?.[0]?.payload : undefined;
  if (!p) return null;
  const rows = CHANNELS.filter(c => p[c.key]);
  const line = (key: string, color: string, label: string, value: number) => (
    <div key={key} className="flex items-center justify-between gap-4">
      <span className="inline-flex items-center gap-1.5 text-gray-600">
        <span className="w-2.5 h-2.5 rounded-sm" style={{ background: color }} />{label}
      </span>
      <span className="tabular-nums font-semibold text-gray-800">{num(value)}</span>
    </div>
  );
  return (
    <div className="bg-white border border-gray-200 rounded-lg shadow-sm px-3 py-2 text-xs space-y-0.5">
      <div className="font-semibold text-gray-800 mb-1">{longDate(p.date)}</div>
      {rows.map(c => line(c.key, c.color, c.label + (p.estimated.includes(c.key) ? ' (estimate)' : ''), p[c.key]!))}
      {!!p.forecast && line('forecast', FORECAST_BAR, 'Forecast', p.forecast)}
      <div className="flex justify-between gap-4 border-t border-gray-100 pt-1 mt-1 font-bold text-gray-800">
        <span>Total customers</span><span className="tabular-nums">{num(p.total + (p.forecast ?? 0))}</span>
      </div>
    </div>
  );
}

export function WeekdayCustomerCharts({ days, estimated, forecast, from, today, title }: {
  /** Customers per date and channel. Today holds only the shifts already reported. */
  days: Record<string, ChannelDay>;
  /** "date|channel" where the figure comes from the order value. */
  estimated: Set<string>;
  forecast: Record<string, number>;
  from: string;
  today: string;
  title: string;
}) {
  const until = Object.keys(forecast).sort().at(-1) ?? today;
  const end = until > today ? until : today;
  const byWeekday: Point[][] = WEEKDAYS.map(() => []);
  for (const t = new Date(from + 'T12:00:00Z'); ; t.setUTCDate(t.getUTCDate() + 1)) {
    const date = t.toISOString().slice(0, 10);
    if (date > end) break;
    const day = days[date] ?? {};
    byWeekday[(t.getUTCDay() + 6) % 7].push({
      ...day, date,
      total: CHANNELS.reduce((s, c) => s + (day[c.key] ?? 0), 0),
      forecast: forecast[date] ? Math.round(forecast[date]) : null,
      estimated: CHANNELS.filter(c => estimated.has(`${date}|${c.key}`)).map(c => c.key),
    });
  }
  /* Only the channels this restaurant has: Lieferando runs in Eschborn alone. */
  const shown = CHANNELS.filter(c => Object.values(days).some(d => d[c.key]));

  return (
    <div className="mt-4 shrink-0">
      <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
        <div className="text-xs font-bold uppercase tracking-widest text-gray-500">{title}</div>
        <div className="flex items-center gap-3 text-[11px] text-gray-500 flex-wrap">
          {[...shown, { key: 'forecast', label: 'Forecast', color: FORECAST_BAR }].map(c => (
            <span key={c.key} className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-sm" style={{ background: c.color }} /> {c.label}
            </span>
          ))}
        </div>
      </div>
      <div className="grid gap-3 grid-cols-1 md:grid-cols-2 xl:grid-cols-3">
        {byWeekday.map((points, i) => {
          /* Completed days only: today's customers are still coming in. */
          const { n, median, mean, swing } = weekdayStats(points.filter(p => p.date < today && p.total > 0).map(p => p.total));
          if (!n && !points.some(p => p.forecast || p.total)) return null;
          return (
            <div key={WEEKDAYS[i]} className="border border-gray-200 rounded-xl bg-white shadow-sm px-3 pt-3 pb-1">
              <div className="flex items-baseline justify-between px-1">
                <span className="text-sm font-bold text-gray-800">{WEEKDAYS[i]}s</span>
                <span className="text-[11px] text-gray-500 tabular-nums">
                  {n
                    ? <>Median {num(median)} · Mean {num(mean)} · <span title="How far a typical completed day lands from the median (median absolute deviation ÷ median)">Swing ±{Math.round(swing)}%</span></>
                    : 'Forecast only'}
                </span>
              </div>
              <div style={{ height: 170 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={points} margin={{ top: 10, right: 4, bottom: 0, left: 0 }} barCategoryGap={2}>
                    <CartesianGrid vertical={false} stroke="#f1f5f9" />
                    <XAxis dataKey="date" tickFormatter={shortDate} tick={{ fontSize: 10, fill: '#9ca3af' }}
                      tickLine={false} axisLine={{ stroke: '#e5e7eb' }} interval="preserveStartEnd" minTickGap={18} />
                    <YAxis domain={[0, 'auto']} width={44} tick={{ fontSize: 10, fill: '#9ca3af' }}
                      tickLine={false} axisLine={false} allowDecimals={false} tickFormatter={num} />
                    <Tooltip cursor={{ fill: 'rgba(15,23,42,0.05)' }} content={<DayTooltip />} wrapperStyle={{ zIndex: 10 }} />
                    {/* The thin white edge keeps neighbouring channels apart. */}
                    {shown.map(c => (
                      <Bar key={c.key} dataKey={c.key} stackId="day" fill={c.color} stroke="#ffffff" strokeWidth={0.75} maxBarSize={18} />
                    ))}
                    <Bar dataKey="forecast" stackId="day" fill={FORECAST_BAR} radius={[4, 4, 0, 0]} maxBarSize={18} />
                    {/* Last, so the line stays visible across the coloured bars. */}
                    {median > 0 && <ReferenceLine y={median} stroke="#374151" strokeDasharray="4 3" />}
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
