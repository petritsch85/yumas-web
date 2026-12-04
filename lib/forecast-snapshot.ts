import type { SupabaseClient } from '@supabase/supabase-js';
import { dailySalesActuals } from '@/lib/daily-sales-actuals';

/**
 * The month's forecast as it stood on the 1st — frozen, never touched again.
 *
 * The live forecast in sales_forecasts moves through the month: bookings lift
 * nights, someone raises a shift to October's level. That is the forecast to
 * plan with, but it can no longer say how good the forecast was when the month
 * began. So on the 1st the whole month is copied once, as a file next to the
 * month's other documents, and kept.
 */

export type SnapshotRow = {
  location_id: string; forecast_date: string;
  /** 'booked' (older snapshots) or 'day': a sale on the books with no shift set. */
  shift_type: 'lunch' | 'dinner' | 'booked' | 'day'; net_total: number;
  /** Sales already on the books for a day still to come, rather than forecast. */
  booked?: boolean;
};
export type Snapshot = { month: string; frozenAt: string; rows: SnapshotRow[] };

const BUCKET = 'cashflow-files';
const pathOf = (month: string) => `forecast-snapshots/${month}.json`;

export async function readSnapshot(admin: SupabaseClient, month: string): Promise<Snapshot | null> {
  const { data } = await admin.storage.from(BUCKET).download(pathOf(month));
  if (!data) return null;
  try { return JSON.parse(await data.text()) as Snapshot; } catch { return null; }
}

/** Freezes the month unless it already is. Returns what is frozen, or null when there is no forecast to freeze. */
export async function freezeMonth(admin: SupabaseClient, month: string, force = false): Promise<Snapshot | null> {
  if (!force) {
    const existing = await readSnapshot(admin, month);
    if (existing) return existing;
  }
  const [y, m] = month.split('-').map(Number);
  const end = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
  const { data, error } = await admin.from('sales_forecasts')
    .select('location_id,forecast_date,shift_type,net_total').gte('forecast_date', `${month}-01`).lte('forecast_date', end);
  if (error) throw new Error(error.message);
  if (!data?.length) return null;

  /* Sales already on the books for the days still to come — an event
     invoiced in advance — belong to the month's figure as the P&L shows it,
     so they are frozen with it. */
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const rest = today > `${month}-01` ? today : `${month}-01`;
  const booked: SnapshotRow[] = [];
  if (rest <= end) {
    const { data: locs } = await admin.from('locations').select('id,name').eq('type', 'restaurant');
    const known = await dailySalesActuals(admin, (locs ?? []) as { id: string; name: string }[], rest, end);
    for (const [k, v] of Object.entries(known)) {
      const [location_id, forecast_date, shift] = k.split('|');
      booked.push({ location_id, forecast_date, shift_type: shift as SnapshotRow['shift_type'], net_total: Math.round(v * 100) / 100, booked: true });
    }
  }
  const snap: Snapshot = { month, frozenAt: new Date().toISOString(), rows: [...(data as SnapshotRow[]), ...booked] };
  const { error: upErr } = await admin.storage.from(BUCKET)
    .upload(pathOf(month), JSON.stringify(snap), { contentType: 'application/json', upsert: true });
  if (upErr) throw new Error(upErr.message);
  return snap;
}

/**
 * Each day's forecast as it stood at 08:00 on that day.
 *
 * By eight the staffing and the stock for the day are set, so that is the
 * forecast the day is run on and the one its actual should be judged against.
 * Until then forecasts, rotas and orders can still move together; after it,
 * a change no longer changes what the day was prepared for. One file per
 * month, keyed by date, written once per day and never touched again.
 */
export type DaySnapshots = Record<string, { frozenAt: string; rows: SnapshotRow[] }>;
const dayPath = (month: string) => `forecast-snapshots/days-${month}.json`;

export async function readDaySnapshots(admin: SupabaseClient, month: string): Promise<DaySnapshots> {
  const { data } = await admin.storage.from(BUCKET).download(dayPath(month));
  if (!data) return {};
  try { return JSON.parse(await data.text()) as DaySnapshots; } catch { return {}; }
}

/** Freezes `date` (2026-12-04) unless it already is. Returns the frozen rows. */
export async function freezeDay(admin: SupabaseClient, date: string, force = false) {
  const month = date.slice(0, 7);
  const all = await readDaySnapshots(admin, month);
  if (all[date] && !force) return all[date];
  const { data, error } = await admin.from('sales_forecasts')
    .select('location_id,forecast_date,shift_type,net_total').eq('forecast_date', date);
  if (error) throw new Error(error.message);
  /* What is already on the books for the day — a webshop pre-order, an event
     invoiced ahead — is part of what the day was prepared for, as in the live
     forecast the page shows until eight. */
  const { data: locs } = await admin.from('locations').select('id,name').eq('type', 'restaurant');
  const known = await dailySalesActuals(admin, (locs ?? []) as { id: string; name: string }[], date, date);
  const booked: SnapshotRow[] = Object.entries(known).map(([k, v]) => {
    const [location_id, forecast_date, shift] = k.split('|');
    return { location_id, forecast_date, shift_type: shift as SnapshotRow['shift_type'], net_total: Math.round(v * 100) / 100, booked: true };
  });
  all[date] = { frozenAt: new Date().toISOString(), rows: [...((data ?? []) as SnapshotRow[]), ...booked] };
  const { error: upErr } = await admin.storage.from(BUCKET)
    .upload(dayPath(month), JSON.stringify(all), { contentType: 'application/json', upsert: true });
  if (upErr) throw new Error(upErr.message);
  return all[date];
}
