import type { SupabaseClient } from '@supabase/supabase-js';
import { DEPOSIT_COLUMNS, supersededDeposits, type DepositRow } from '@/lib/deposit-invoices';
import {
  onlineGuests, orderTextGuests, resolveBills, roundHalf, shiftKey, unpaidMains,
  LIEFERANDO_GROSS_PER_GUEST, WOLT_GROSS_PER_GUEST,
  type CustomerBill, type ProductLine, type Shift,
} from '@/lib/customers';

/**
 * Customers per restaurant, day, shift and channel, read fresh.
 *
 * The daily sheet and the charts both read from here, so a shift shows the same
 * number in either place. lib/customers holds the rules for each channel.
 */

export type CustomerChannel = 'orderbird' | 'webshop' | 'wolt' | 'lieferando' | 'bills';

export interface CustomerRecord {
  locationId: string; date: string; shift: Shift;
  channel: CustomerChannel; guests: number;
  /** Derived from the order value rather than counted. */
  estimated: boolean;
}

export interface CustomerData {
  records: CustomerRecord[];
  /** The till's products, for the per-guest rows of the Orderbird sheet. */
  lines: ProductLine[];
  /** shiftKey → main courses on the till that belong to tables paid by bill. */
  offTill: Record<string, number>;
  /** "location|shift" → net sales per customer over the last 28 days with sales. */
  perCustomer: Record<string, number>;
}

/** Net sales per customer where a restaurant has none to measure. Q4 2026. */
const TYPICAL: Record<Shift, number> = { lunch: 15, dinner: 32 };

/** A shift's sales forecast as customers. */
export const forecastCustomers = (
  net: number, locationId: string, shift: Shift, perCustomer: Record<string, number>,
) => Math.round(net / (perCustomer[`${locationId}|${shift}`] ?? TYPICAL[shift]));

export async function loadCustomers(
  db: SupabaseClient, locations: { id: string; name: string }[], from: string, to: string,
): Promise<CustomerData> {
  type R = Record<string, any>;
  const ids = locations.map(l => l.id);
  const all = async (table: string, cols: string, filter: (q: any) => any, size = 1000): Promise<R[]> => {
    const rows: R[] = [];
    for (let p = 0; ; p++) {
      const { data, error } = await filter(db.from(table).select(cols)).order('id').range(p * size, p * size + size - 1);
      if (error) throw new Error(`${table}: ${error.message}`);
      rows.push(...((data ?? []) as R[]));
      if ((data ?? []).length < size) return rows;
    }
  };
  const sales = (q: any) => q.in('location_id', ids).gte('sale_date', from).lte('sale_date', to);

  const [items, reports, webshop, wolt, woltItems, lieferando, billRows] = await Promise.all([
    all('items', 'id,name,menu_category,guest_multiplier', q => q.eq('product_type', 'finished').eq('is_active', true)),
    // Products nested in their report, so the row cap applies to reports only.
    all('shift_reports', 'id,location_id,report_date,shift_type,shift_report_products(product_name,quantity,gross_sales)',
      q => q.in('location_id', ids).gte('report_date', from).lte('report_date', to), 500),
    all('webshop_orders', 'id,location_id,sale_date,shift,net_cents,items', q => sales(q).eq('counts', true)),
    all('wolt_shift_sales', 'id,location_id,sale_date,shift,orders,gross,net_final', sales),
    all('wolt_order_items', 'id,location_id,sale_date,shift,order_number,product_name,quantity', q => sales(q).eq('counts', true)),
    all('lieferando_shift_sales', 'id,location_id,sale_date,shift,gross,net_final', sales),
    all('outgoing_bills', `shift_type,issuing_location,net_food,paid_in_store,status,guests:bill_data->guests,adHocLines:bill_data->adHocLines,introText:bill_data->>introText,${DEPOSIT_COLUMNS}`,
      q => q.or('invoice_number.is.null,invoice_number.not.ilike.BB%').gte('event_date', from).lte('event_date', to)),
  ]);

  const goods = new Map(items.map(i => [String(i.name).toLowerCase(), i]));
  const guestsOf = (name: string): number | undefined => {
    const i = goods.get(name.trim().toLowerCase());
    return i ? Number(i.guest_multiplier ?? 0) : undefined;
  };

  const records: CustomerRecord[] = [];
  const worth = new Map<string, { date: string; net: number; guests: number }[]>();
  /* Net sales beside customers: what a customer is worth turns a sales forecast
     into a customer forecast. Bills stay out of it. */
  const add = (channel: CustomerChannel, locationId: string, date: string, shift: Shift, guests: number, estimated: boolean, net?: number) => {
    if (guests) records.push({ locationId, date, shift, channel, guests, estimated });
    if (net === undefined) return;
    const k = `${locationId}|${shift}`;
    worth.set(k, [...(worth.get(k) ?? []), { date, net, guests }]);
  };

  // A shift without a type is a lunch, as untagged old shifts were.
  const lines: ProductLine[] = reports.flatMap(r => ((r.shift_report_products ?? []) as R[]).map(p => ({
    locationId: r.location_id, date: r.report_date, shift: (r.shift_type === 'dinner' ? 'dinner' : 'lunch') as Shift,
    name: p.product_name, quantity: Number(p.quantity), gross: Number(p.gross_sales),
  })));

  /* Bills: their own customers, and the mains to take off the till. */
  const unpaid = unpaidMains(lines, guestsOf);
  const counted = supersededDeposits(billRows as unknown as DepositRow[]);
  const byShift = new Map<string, CustomerBill[]>();
  for (const b of billRows) {
    const loc = locations.find(l => l.name === b.issuing_location); // catering has no restaurant
    if (!loc || !b.event_date || !b.shift_type || b.status === 'cancelled' || counted.has(b.id)) continue;
    const k = shiftKey(loc.id, b.event_date, b.shift_type);
    byShift.set(k, [...(byShift.get(k) ?? []), b as unknown as CustomerBill]);
  }
  const offTill: Record<string, number> = {};
  for (const [k, bills] of byShift) {
    const r = resolveBills(bills, unpaid.get(k) ?? 0, guestsOf);
    const [loc, date, shift] = k.split('|') as [string, string, Shift];
    if (r.offTill) offTill[k] = r.offTill;
    add('bills', loc, date, shift, r.guests, r.estimated);
  }

  const till = new Map<string, { net: number; guests: number }>();
  for (const l of lines) {
    const k = shiftKey(l.locationId, l.date, l.shift);
    const cur = till.get(k) ?? { net: 0, guests: 0 };
    cur.net    += l.gross / (goods.get(l.name.toLowerCase())?.menu_category === 'Drinks' ? 1.19 : 1.07);
    cur.guests += l.quantity * (guestsOf(l.name) ?? 0);
    till.set(k, cur);
  }
  for (const [k, t] of till) {
    const [loc, date, shift] = k.split('|') as [string, string, Shift];
    add('orderbird', loc, date, shift, roundHalf(Math.max(0, t.guests - (offTill[k] ?? 0))), false, t.net);
  }

  for (const o of webshop) {
    add('webshop', o.location_id, o.sale_date, o.shift, orderTextGuests(o.items, guestsOf), false, Number(o.net_cents) / 100);
  }

  const dishes = new Map<string, { orders: Set<string>; guests: number }>();
  for (const r of woltItems) {
    const k = shiftKey(r.location_id, r.sale_date, r.shift);
    const cur = dishes.get(k) ?? { orders: new Set<string>(), guests: 0 };
    cur.orders.add(r.order_number);
    cur.guests += Number(r.quantity) * onlineGuests(r.product_name, guestsOf);
    dishes.set(k, cur);
  }
  for (const r of wolt) {
    // The dishes count only when the export covers the shift, not a part of it.
    const d = dishes.get(shiftKey(r.location_id, r.sale_date, r.shift));
    const known = !!d && d.orders.size >= Number(r.orders ?? 0) * 0.9;
    const guests = known ? d!.guests : Math.round(Number(r.gross ?? 0) / WOLT_GROSS_PER_GUEST[r.shift as Shift]);
    add('wolt', r.location_id, r.sale_date, r.shift, guests, !known, Number(r.net_final ?? 0));
  }
  for (const r of lieferando) {
    add('lieferando', r.location_id, r.sale_date, r.shift,
      Math.round(Number(r.gross ?? 0) / LIEFERANDO_GROSS_PER_GUEST), true, Number(r.net_final ?? 0));
  }

  const perCustomer: Record<string, number> = {};
  for (const [k, list] of worth) {
    const last = list.reduce((m, r) => (r.date > m ? r.date : m), '');
    const since = new Date(new Date(`${last}T12:00:00Z`).getTime() - 27 * 86_400_000).toISOString().slice(0, 10);
    const recent = list.filter(r => r.date >= since);
    const guests = recent.reduce((t, r) => t + r.guests, 0);
    if (guests > 0) perCustomer[k] = recent.reduce((t, r) => t + r.net, 0) / guests;
  }
  return { records, lines, offTill, perCustomer };
}
