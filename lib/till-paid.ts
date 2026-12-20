/**
 * What a guest already paid at the till, taken off an invoice for the same evening.
 *
 * The invoice lists the whole evening and deducts the till receipt, so the
 * customer sees everything and pays the rest. The till has already reported the
 * receipt's sales and VAT, so the row in outgoing_bills carries only what is
 * left: every reader of it — sales, VAT, payments — then counts the evening
 * once, with no rule of its own. The full figures stay in bill_data.
 */

export type TillPaid = {
  /** The receipt's own number, e.g. "29-89444". */
  ref?: string;
  /** Day of the receipt, YYYY-MM-DD. */
  date?: string;
  /** Gross paid at 7 % (food) and at 19 % (drinks), without any tip. */
  brutto7: number;
  brutto19: number;
  /** The receipt itself in the bills bucket, appended to the PDF again when it is rebuilt. */
  file?: string;
};

export type TillPaidTotals = {
  brutto: number; netto: number;
  net7: number; net19: number; vat7: number; vat19: number;
};

const cents = (n: number) => Math.round(n * 100) / 100;

export function tillPaidTotals(list: TillPaid[] | undefined | null): TillPaidTotals {
  const t = { brutto: 0, netto: 0, net7: 0, net19: 0, vat7: 0, vat19: 0 };
  for (const r of list ?? []) {
    const n7 = cents(r.brutto7 / 1.07), n19 = cents(r.brutto19 / 1.19);
    t.net7 += n7;   t.vat7 += r.brutto7 - n7;
    t.net19 += n19; t.vat19 += r.brutto19 - n19;
  }
  t.net7 = cents(t.net7); t.net19 = cents(t.net19);
  t.vat7 = cents(t.vat7); t.vat19 = cents(t.vat19);
  t.netto = cents(t.net7 + t.net19);
  t.brutto = cents(t.netto + t.vat7 + t.vat19);
  return t;
}

/**
 * The gross a receipt was actually paid with, per rate.
 *
 * A receipt closed "auf Rechnung (-100 %)" ends in 0,00 €: nothing was paid and
 * nothing may be deducted. One closed with a smaller discount was paid in part,
 * and both rates shrink alike.
 */
export function paidPerRate(brutto7: number, brutto19: number, paidTotal: number | null | undefined) {
  const full = brutto7 + brutto19;
  if (paidTotal == null || full <= 0 || paidTotal >= full - 0.005) return { brutto7: cents(brutto7), brutto19: cents(brutto19) };
  const b19 = cents(brutto19 * paidTotal / full);
  return { brutto7: cents(paidTotal - b19), brutto19: b19 };
}
