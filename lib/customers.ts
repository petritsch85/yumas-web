/**
 * How many customers a shift served, per sales channel.
 *
 * One main course is one customer, half a main course half a customer. That is
 * the guest figure of Finished Goods, so every channel is counted by one rule:
 *
 *   Orderbird   the products of the Z-report, less the tables settled by bill
 *   Webshop     the dishes named on each order
 *   Wolt        the dishes of the purchases export; where that has not been
 *               uploaded, an estimate from the order value — Wolt's five-day
 *               statements name no dishes
 *   Lieferando  an estimate from the order value; its statements name no dishes
 *   Bills       the persons or menus on the bill, else the mains rung for it
 *
 * Catering and Too Good To Go are left out on purpose.
 */

export type Shift = 'lunch' | 'dinner';
/** Guests per portion in Finished Goods; undefined when the name is unknown. */
export type GuestsOf = (name: string) => number | undefined;

/**
 * Order value (gross) per main course.
 *
 * Wolt: measured on 817 Westend orders, July to September 2026. Lieferando: the
 * webshop's own Eschborn deliveries, the closest comparison with dishes on it.
 */
export const WOLT_GROSS_PER_GUEST: Record<Shift, number> = { lunch: 16.4, dinner: 19.4 };
export const LIEFERANDO_GROSS_PER_GUEST = 17.9;
/** Food (net) per guest on a bill that says nothing about its guests. */
const BILL_FOOD_PER_GUEST = 30;

export const roundHalf = (n: number) => Math.round(n * 2) / 2;

/* ── Online channels ────────────────────────────────────────────────────── */

/**
 * Guests for one portion of a dish as the webshop and Wolt name it.
 *
 * Online a burrito is "Chicken Burrito", at the till "Burrito Chicken", so the
 * kind of dish decides first. "Guacamole Burrito" is a full burrito online but
 * an add-on at the till, which is why the name is not looked up first.
 */
export function onlineGuests(name: string, guestsOf: GuestsOf): number {
  const n = name.trim().toLowerCase();
  if (/\bmini\b|chiquita|vorspeise|sand[ií]a/.test(n)) return 0;
  if (/\bkids?\b/.test(n)) return guestsOf(name) ?? 0.5;
  if (/burrito|bowl|quesadilla|\bsalat|ensalada/.test(n)) return 1;
  return guestsOf(name) ?? 0;
}

/** "1x Chicken Quesadilla, 2x Nachos" → customers. */
export function orderTextGuests(items: string | null | undefined, guestsOf: GuestsOf): number {
  let total = 0;
  for (const part of String(items ?? '').split(/,\s*(?=\d+\s*[x×])/)) {
    const m = part.trim().match(/^(\d+)\s*[x×]\s*(.+)$/);
    if (m) total += Number(m[1]) * onlineGuests(m[2], guestsOf);
  }
  return total;
}

/* ── Orderbird ──────────────────────────────────────────────────────────── */

export interface ProductLine {
  locationId: string; date: string; shift: Shift;
  name: string; quantity: number; gross: number;
}

export const shiftKey = (locationId: string, date: string, shift: Shift) => `${locationId}|${date}|${shift}`;

/**
 * Main courses rung up but not paid at the till, per shift.
 *
 * A table that pays by bill is discounted by 100 % at the till: its dishes stay
 * in the Z-report's quantities, its money does not. A dish only that table
 * ordered shows 0 €; a dish others ordered too shows less than its usual price
 * times the quantity. The gap is the billed portions — checked against five
 * photographed receipts, it was exact on every one.
 */
export function unpaidMains(lines: ProductLine[], guestsOf: GuestsOf): Map<string, number> {
  const prices = new Map<string, number[]>();
  const mains = lines.filter(l => (guestsOf(l.name) ?? 0) > 0 && l.quantity > 0);
  // Priced per quarter, so a shift's figure does not depend on the range loaded.
  const quarter = (d: string) => `${d.slice(0, 4)}Q${Math.ceil(Number(d.slice(5, 7)) / 3)}`;
  const priceKey = (l: ProductLine) => `${l.locationId}|${quarter(l.date)}|${l.name.toLowerCase()}`;
  for (const l of mains) {
    if (l.gross <= 0) continue;
    const list = prices.get(priceKey(l)) ?? [];
    list.push(l.gross / l.quantity);
    prices.set(priceKey(l), list);
  }
  const usual = new Map<string, number>();
  for (const [k, list] of prices) {
    list.sort((a, b) => a - b);
    usual.set(k, list[Math.floor(list.length * 0.6)]);
  }
  const out = new Map<string, number>();
  for (const l of mains) {
    const price = usual.get(priceKey(l));
    const open = l.gross <= 0 ? l.quantity
      : price ? Math.max(0, Math.round(l.quantity - l.gross / price)) : 0;
    if (!open) continue;
    const k = shiftKey(l.locationId, l.date, l.shift);
    out.set(k, (out.get(k) ?? 0) + open * (guestsOf(l.name) ?? 0));
  }
  return out;
}

/* ── Bills ──────────────────────────────────────────────────────────────── */

export interface CustomerBill {
  invoice_number: string | null;
  net_food: number | null;
  net_total: number | null;
  paid_in_store: boolean | null;
  /** bill_data → guests, typed in on the bill. Wins over everything else. */
  guests: number | string | null;
  adHocLines: { description?: string; amountNetto?: number; vat?: number | string }[] | null;
  introText: string | null;
}

/**
 * Bills whose own text does not give the guests. Read off the till receipt or
 * told by the owner; bills from before the layout was stored cannot carry the
 * figure themselves.
 */
const KNOWN_GUESTS: Record<string, number> = {
  '113-26': 12, '114-26': 20,  // 340 € and 595 € of Taco Fiesta
  '128-26': 41,                // 41 × Eventpauschale, on the PDF
  '137-26': 60,                // Hornbach, flat fee — the owner's estimate
  '144-26': 20,                // receipt: 20 × menu, rung as "Divers. Food"
  '145-26': 13,                // receipt: 13 × Taco Fiesta
  '163-26': 25,                // 25 × Taco Fiesta = the bill's food exactly
  '170-26': 46,                // receipt: 46 × Taco Fiesta
};

const isDeposit = (b: CustomerBill) =>
  /anzahlungsrechnung/i.test(b.introText ?? '') ||
  (b.adHocLines ?? []).some(l => /^(\d+\s*[x×]\s*)?anzahlung/i.test(l.description ?? ''));

/** The guests a bill states, or null when it does not say. */
export function statedGuests(b: CustomerBill, guestsOf: GuestsOf): number | null {
  const typed = Number(b.guests ?? 0);
  if (typed > 0) return typed;
  const known = KNOWN_GUESTS[b.invoice_number ?? ''];
  if (known) return known;

  let menus = 0, dishes = 0;
  for (const l of b.adHocLines ?? []) {
    const text = (l.description ?? '').trim();
    const persons = text.match(/(\d+)\s*Pers/i);
    if (persons) menus = Math.max(menus, Number(persons[1]));
    if (String(l.vat) === '19') continue;
    const head = text.split('(')[0];
    const isMeal = /fiesta|men[uü]|speisen|essen|buffet|fr[uü]hst/i.test(head) && !/dessert|getr[aä]nk/i.test(head);
    const count = text.match(/^(\d+)\s*[x×]/) ?? text.match(/\((\d+)\s*[x×]\s*€/);
    if (isMeal && count) menus = Math.max(menus, Number(count[1]));
    const perHead = text.match(/€\s*(\d+(?:[.,]\d+)?)\s*pP/i);
    if (isMeal && !count && perHead && l.amountNetto) {
      menus = Math.max(menus, Math.round(l.amountNetto / Number(perHead[1].replace(',', '.'))));
    }
    const inner = text.match(/\((\d+\s*[x×].*)\)/)?.[1];
    if (!isMeal) dishes += orderTextGuests(/^\d+\s*[x×]/.test(text) ? text : inner, guestsOf);
  }
  return menus || dishes || null;
}

/**
 * One shift's bills: the customers on them, and how many of the till's main
 * courses were theirs and must not be counted a second time.
 */
export function resolveBills(
  bills: CustomerBill[], unpaid: number, guestsOf: GuestsOf,
): { guests: number; offTill: number; estimated: boolean } {
  const real = bills.filter(b => !isDeposit(b) && Number(b.net_food ?? 0) > 0 && Number(b.net_total ?? 0) > 0);
  if (real.length === 0) return { guests: 0, offTill: 0, estimated: false };

  // Paid at the till after all: these stay Orderbird customers.
  const inStore = real.filter(b => b.paid_in_store).reduce((t, b) => t + (statedGuests(b, guestsOf) ?? 0), 0);
  const billed  = real.filter(b => !b.paid_in_store);
  if (billed.length === 0) return { guests: 0, offTill: 0, estimated: false };
  const offTill = Math.max(0, unpaid - inStore);

  let guests = 0, openFood = 0;
  for (const b of billed) {
    const n = statedGuests(b, guestsOf);
    if (n != null) guests += n; else openFood += Number(b.net_food ?? 0);
  }
  if (openFood === 0) return { guests, offTill, estimated: false };

  const left = Math.max(0, offTill - guests);
  // Fewer mains than one per 80 € of food: the table was not rung up dish by dish.
  if (left >= openFood / 80) return { guests: guests + left, offTill, estimated: false };
  return { guests: guests + Math.round(openFood / BILL_FOOD_PER_GUEST), offTill, estimated: true };
}
