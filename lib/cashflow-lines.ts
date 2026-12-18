/**
 * Which P&L cost line a payment out of the bank belongs to.
 *
 * The cash flow statement shows the same cost lines as the P&L, but a bank
 * booking carries only a coarse category of its own ("C - Other" holds meat,
 * repairs and the VAT alike). So the line is decided by the best evidence at
 * hand, strongest first:
 *
 *   1. the tax office's own wording, which names every tax and its amount;
 *   2. the bill(s) the payment is linked to — the category the P&L books by;
 *   3. wording or a payee that can only be payroll, or a card provider's fee;
 *   4. what this payee's bills are otherwise booked as;
 *   5. the booking's own category.
 *
 * Every payment lands somewhere and its parts always add up to it, so the lines
 * sum to what left the account.
 */

export const CASH_LINES: { key: string; label: string }[] = [
  { key: 'cogs',         label: 'COGS' },
  { key: 'staff',        label: 'Staff costs' },
  { key: 'rent',         label: 'Rent' },
  { key: 'utilities',    label: 'Utilities & energy' },
  { key: 'software',     label: 'Software & technology' },
  { key: 'payment_fees', label: 'Payment provider fees' },
  { key: 'cleaning',     label: 'Cleaning & hygiene' },
  { key: 'marketing',    label: 'Marketing' },
  { key: 'repairs',      label: 'Repairs & maintenance' },
  { key: 'other',        label: 'Other operating costs' },
];

/**
 * VAT settled with the tax office, in either direction.
 *
 * Not a cost line: the sales in the bank are gross, and this is the part of
 * them that was never ours, so the statement adjusts sales by it.
 */
export const VAT_LINE = 'vat';

const LINE_OF_BILL_CATEGORY: Record<string, string> = {
  'Food Cost': 'cogs', 'Drinks Cost': 'cogs', 'Packaging': 'cogs',
  'Labour': 'staff', 'Rent': 'rent',
  'Utilities': 'utilities', 'Fuel & Energy': 'utilities', 'Fuel Cost': 'utilities',
  'Software & Technology': 'software', 
  /* No row of its own: Wolt, Lieferando and TGTG keep their fees out of the
     payout, so next to nothing is ever paid for them. */
  'Delivery Platform Fees': 'other',
  'Cleaning Services': 'cleaning', 'Marketing': 'marketing',
  'Repairs & Maintenance': 'repairs', 'Other': 'other',
};

const LINE_OF_BANK_CATEGORY: Record<string, string> = {
  'C - Suppliers': 'cogs', 'C - Personnel': 'staff', 'C - Rent': 'rent',
  'C - Energy': 'utilities', 'C - Software': 'software', 'C - Marketing': 'marketing',
};

const PAYROLL_PAYEE = /krankenkasse|gesundheitskasse|\baok\b|\bdak\b|barmer|\bbkk\b|\bikk\b|\bhek\b|\bhkk\b|knappsc|rentenversicherung|berufsgenossenschaft|landeswohlfahrtsverband|edenred/i;
const PAYROLL_WORDING = /\blohn|gehalt|abschlag f(ue|ü)r|vorschuss|finale zahlung|ausgleichsabgabe/i;
/** Payees with one fixed line, whatever their single bills were filed as. */
const FIXED_PAYEE: [RegExp, string][] = [[/fleetcor/i, 'other'], [/opentable/i, 'software']];
/** One of our own invoice numbers ("254-25", "136-26"): a customer paying, not a refund. */
const OWN_INVOICE = /(^|[^\d-])\d{1,3}\s?-\s?2\d(?![\d-])/;
const PLATFORM = /wolt|lieferando|takeaway|too good to go|uber|simply|sides/i;
const CARD_PROVIDER = /\bnexi\b|american\s+express|\bstripe\b/i;
const REPAIR_PAYEE = /w(ae|ä)rmetechnik|haustechnik|lufttechnik|autohaus|auto handwerk|auto-service/i;
const TAX_OFFICE = /\bFA\b|finanzamt/i;
/** Payees that only carry other people's sales: their name says nothing about the cost. */
const GO_BETWEEN = /paypal|amazon|otto payments|klarna|sparkasse/i;

/**
 * The staff line in four groups, as the user set them on 18.12.2026: pay to the
 * people who work here (payroll, advances, expense refunds, freelancers who
 * invoice their hours, a wage subsidy), the Krankenkassen's contributions less
 * their U1/U2 refunds, the Lohnsteuer, and everything else — Minijob-Zentrale,
 * Berufsgenossenschaft, Ausgleichsabgabe, Edenred, BVS, bank fees.
 */
export const STAFF_GROUPS: { key: string; label: string }[] = [
  { key: 'staff',        label: 'Staff' },
  { key: 'krankenkasse', label: 'Krankenkassen' },
  { key: 'lohnsteuer',   label: 'Lohnsteuer' },
  { key: 'other',        label: 'Other' },
];
/* Knappschaft-Bahn-See is the Minijob-Zentrale here, so it is tested first. */
const STAFF_OTHER = /knappsc|minijob|rentenversicherung|berufsgenossenschaft|landeswohlfahrtsverband|edenred|\bbvs\b|entgelt f(ue|ü)r die berechtigte|lohn-ag/i;
const HEALTH_INSURER = /krankenkasse|gesundheitskasse|\baok\b|\bdak\b|barmer|\bbkk\b|\bikk\b|\bhek\b|\bhkk\b|techniker|vivida|ersatzkasse/i;

/** Which of STAFF_GROUPS a booking's staff part belongs to. */
export function staffGroupOf(t: Pick<CashTx, 'counterparty' | 'description'>): string {
  const who = String(t.counterparty ?? '');
  if (TAX_OFFICE.test(who)) return 'lohnsteuer';
  if (STAFF_OTHER.test(who)) return 'other';
  if (HEALTH_INSURER.test(who)) return 'krankenkasse';
  return 'staff';
}

export type CashTx = {
  id: string; counterparty: string | null; description: string | null;
  category: string | null; amount_cents: number; direction: string; bill_id: string | null;
  outgoing_bill_id?: string | null;
};
export type CashBill = { id: string; category: string | null; supplier_name: string | null; gross_amount: number | null };
export type CashLink = { transaction_id: string; bill_id: string };
export type CashPart = { line: string; amount: number };

/** Who was really paid: PayPal names the seller in the text ("Ihr Einkauf bei deli-vinos.de"). */
const realPayee = (name: string, description: string) =>
  /paypal/i.test(name) ? (description.match(/Ihr Einkauf bei\s+(.+)/i)?.[1] ?? name) : name;

/** The first letters of a name: banks cut and space the rest at will. */
const payeeKey = (name: string | null) =>
  String(name ?? '').toLowerCase().replace(/[^a-z0-9äöüß]/g, '').slice(0, 12);

const euros = (s: string) => Number(s.replace(/\./g, '').replace(',', '.'));

/** "LOHNST FEB.26 4.745,15EUR UMS.ST JAN.26 12.110,60EUR" → one part per tax, or null if it does not add up. */
function taxParts(description: string, amount: number): CashPart[] | null {
  /* The bank's PDF breaks long lines anywhere, also inside an amount ("SEP.26 9 46,65"),
     so a second reading allows spaces there. Either counts only if it adds up. */
  for (const re of [
    /(LOHNST|UMS\.ST)\D.*?([\d.]+,\d{2})\s*EUR/g,
    /(LOHNST|UMS\.ST)\s*[A-ZÄ]+[.\s]*\d{2}\s+([\d.\s]+,\s?\d\s?\d)/g,
  ]) {
    const parts: CashPart[] = [];
    for (const m of description.matchAll(re)) {
      parts.push({ line: m[1] === 'LOHNST' ? 'staff' : VAT_LINE, amount: euros(m[2].replace(/\s/g, '')) });
    }
    const sum = parts.reduce((t, p) => t + p.amount, 0);
    if (parts.length && Math.abs(sum - amount) < 0.005) return parts;
  }
  return null;
}

/**
 * Money back on staff costs: the Krankenkassen's U1/U2 sick pay and returned
 * contributions, a Lohnsteuer refund, a public wage subsidy. It lowers what the
 * staff cost and is neither income nor sales, whatever the booking is filed as.
 * A Krankenkasse can also be a catering customer, so a payment of one of our
 * own invoices never counts.
 */
function isStaffRefund(t: CashTx): boolean {
  if (t.direction !== 'in' || t.outgoing_bill_id) return false;
  const category = String(t.category ?? '');
  if (category === 'C - Personnel') return true;
  return PAYROLL_PAYEE.test(String(t.counterparty ?? ''))
    && !/^S - (In House|Delivery|Catering)|^C - Financing/.test(category);
}

/** Builds the classifier for one set of bookings, bills and links. Amounts come back positive. */
export function cashLineClassifier(txs: CashTx[], bills: CashBill[], links: CashLink[]) {
  const billById = new Map(bills.map(b => [b.id, b]));
  const linked = new Map<string, CashBill[]>();
  const attach = (txId: string, billId: string | null) => {
    const b = billId ? billById.get(billId) : undefined;
    if (!b || !LINE_OF_BILL_CATEGORY[String(b.category)]) return;
    const list = linked.get(txId) ?? [];
    if (!list.some(x => x.id === b.id)) linked.set(txId, [...list, b]);
  };
  for (const l of links) attach(l.transaction_id, l.bill_id);
  /* A direct link is the whole payment; the link table is only for shared ones. */
  for (const t of txs) if (t.bill_id && !linked.has(t.id)) attach(t.id, t.bill_id);

  /* What each payee's bills are usually booked as, by value. */
  const votes = new Map<string, Map<string, number>>();
  const vote = (name: string | null, b: CashBill) => {
    const key = payeeKey(name);
    const line = LINE_OF_BILL_CATEGORY[String(b.category)];
    if (key.length < 4 || !line || GO_BETWEEN.test(String(name))) return;
    const m = votes.get(key) ?? new Map<string, number>();
    m.set(line, (m.get(line) ?? 0) + Math.abs(Number(b.gross_amount ?? 0)));
    votes.set(key, m);
  };
  for (const b of bills) vote(b.supplier_name, b);
  for (const t of txs) for (const b of linked.get(t.id) ?? []) vote(realPayee(String(t.counterparty ?? ''), String(t.description ?? '')), b);
  const usual = (name: string | null) => {
    const m = votes.get(payeeKey(name));
    return m ? [...m.entries()].sort((a, z) => z[1] - a[1])[0][0] : null;
  };

  const parts = (t: CashTx): CashPart[] => {
    const amount = Math.abs(Number(t.amount_cents)) / 100;
    const whole = (line: string): CashPart[] => [{ line, amount }];
    const what = String(t.description ?? ''), who = realPayee(String(t.counterparty ?? ''), what);

    if (TAX_OFFICE.test(who)) {
      const parts = taxParts(what, amount);
      if (parts) return parts;
    }

    /* Before the bill: some Edenred invoices are filed as "Other", but the
       benefit cards are staff cost, as they are in the P&L. */
    if (isStaffRefund(t) || PAYROLL_PAYEE.test(who)) return whole('staff');

    const fixed = FIXED_PAYEE.find(([re]) => re.test(who));
    if (fixed) return whole(fixed[1]);

    const own = linked.get(t.id);
    if (own) {
      const by = new Map<string, number>();
      for (const b of own) {
        const line = LINE_OF_BILL_CATEGORY[String(b.category)];
        by.set(line, (by.get(line) ?? 0) + Number(b.gross_amount ?? 0));
      }
      const positive = [...by.entries()].filter(([, v]) => v > 0);
      if (by.size === 1 || !positive.length) {
        const line = [...by.keys()][0];
        /* A supplier's yearly Rückvergütung is filed as "Other"; it lowers what
           that supplier's goods cost. */
        return whole(t.direction === 'in' && line === 'other' ? usual(who) ?? line : line);
      }
      /* One payment for several bills: shared out by what each bill came to. */
      const sum = positive.reduce((s, [, v]) => s + v, 0);
      return positive.map(([line, v]) => ({ line, amount: amount * v / sum }));
    }

    if (PAYROLL_WORDING.test(what)) return whole('staff');
    if (CARD_PROVIDER.test(who)) return whole('payment_fees');
    const known = GO_BETWEEN.test(who) ? null : usual(who);
    return whole(known ?? (REPAIR_PAYEE.test(who) ? 'repairs' : undefined) ?? LINE_OF_BANK_CATEGORY[String(t.category)] ?? 'other');
  };

  /**
   * Money in that takes back a cost — a supplier's refund or Rückvergütung, sick
   * pay, the sub-tenant's share of the rent — and so belongs on that cost's line.
   * Either the booking is filed under a cost, or it is loosely filed as
   * "S - Other" but comes from one of our suppliers and pays no invoice of ours.
   */
  const isRefund = (t: CashTx): boolean => {
    if (t.direction !== 'in' || t.outgoing_bill_id) return false;
    if (isStaffRefund(t)) return true;
    const category = String(t.category ?? '');
    if (category.startsWith('C - ')) return category !== 'C - Financing';
    const who = String(t.counterparty ?? '');
    return category === 'S - Other' && !OWN_INVOICE.test(String(t.description ?? ''))
      && !GO_BETWEEN.test(who) && !CARD_PROVIDER.test(who) && !PLATFORM.test(who) && usual(who) !== null;
  };

  return { parts, isRefund };
}
