import { NextRequest, NextResponse } from 'next/server';
import { zipSync, strToU8 } from 'fflate';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { monthStatements, statementGap, type MonthStatement } from '@/lib/month-statements';
import {
  MANIFEST, monthRange, monthLabel, documentName, isSubstituteRecord,
  manifestSummary, type ItemStatus,
} from '@/lib/month-folder';
import { findGaps, type Gap } from '@/lib/missing-invoices';
import { readSequence } from '@/lib/month-sequence';
import { hasOrderLists, withoutOrderLists, firstPage } from '@/lib/folder-cuts';
import { woltDocType, woltForPrint, woltStore } from '@/lib/wolt-docs';
import { woltSummaries } from '@/lib/wolt-summary';
import { lieferandoFolder } from '@/lib/lieferando-folder';

export const maxDuration = 300;

/**
 * The month's folder for the Steuerberater.
 *
 * GET says what the month has and what it is still missing. POST builds the
 * zip: one numbered folder per manifest item, in the order they are meant to be
 * printed, with a checklist at the front saying what is inside and what is not.
 *
 * Nothing is sent anywhere — the zip is downloaded and handed over.
 */

type Admin = ReturnType<typeof getSupabaseAdmin>;
type Doc = { path: string; bucket: string; name: string; seq?: number; page?: number; pageOffset?: number };

/**
 * Where each booking sits in the printed statement.
 *
 * The folder is assembled by hand: the statement is printed and each invoice
 * filed behind the page that shows its payment. Sorted any other way that is a
 * search through 134 PDFs per page; sorted this way it is a single pass. So the
 * statement's own order is read back out of it and every invoice is numbered by
 * the booking that paid it.
 *
 * Keyed on date and signed amount, which is what reconciled the month exactly.
 */
type Booking = { seq: number; page: number };
function bookingOrder(statements: MonthStatement[]): Map<string, Booking> {
  const order = new Map<string, Booking>();
  /* Several statements in a month are numbered through, as they are printed. */
  let seq = 0;
  for (const s of statements) {
    for (const e of s.parsed?.entries ?? []) {
      seq++;
      const key = `${e.date}|${Math.round(e.amount * 100)}`;
      /* First occurrence wins: two identical bookings on a day are filed in the
         order they print, and the second invoice takes the later slot anyway. */
      if (!order.has(key)) order.set(key, { seq, page: s.pageOffset + e.page });
    }
  }
  return order;
}

/** The bookings that went through PayPal, as keys into the order map. */
async function paypalBookings(admin: Admin): Promise<Set<string>> {
  const tx = await page<Record<string, unknown>>((a, b) => admin.from('cashflow_transactions')
    .select('date,amount_cents,direction,counterparty').ilike('counterparty', '%paypal%')
    .order('id').range(a, b));
  return new Set(tx.map(t => {
    const signed = (t.direction === 'in' ? 1 : -1) * Math.abs(Number(t.amount_cents ?? 0));
    return `${String(t.date).slice(0, 10)}|${signed}`;
  }));
}

/** The bookings that settled a bill, as keys into the order map. */
async function paymentKeys(admin: Admin): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const add = (billId: string, key: string) =>
    out.set(billId, [...(out.get(billId) ?? []), key]);

  const tx = await page<Record<string, unknown>>((a, b) => admin.from('cashflow_transactions')
    .select('id,date,amount_cents,direction,bill_id,outgoing_bill_id').order('id').range(a, b));
  const links = await page<Record<string, unknown>>((a, b) => admin.from('transaction_bill_links')
    .select('transaction_id,bill_id').order('transaction_id').range(a, b));

  const keyOf = (t: Record<string, unknown>) => {
    const signed = (t.direction === 'in' ? 1 : -1) * Math.abs(Number(t.amount_cents ?? 0));
    return `${String(t.date).slice(0, 10)}|${signed}`;
  };
  const byId = new Map(tx.map(t => [String(t.id), t]));
  for (const t of tx) {
    if (t.bill_id) add(String(t.bill_id), keyOf(t));
    if (t.outgoing_bill_id) add(String(t.outgoing_bill_id), keyOf(t));
  }
  for (const l of links) {
    const t = byId.get(String(l.transaction_id));
    if (t) add(String(l.bill_id), keyOf(t));
  }
  return out;
}

/**
 * Name the files so a file browser sorts them into filing order.
 *
 * `S03_041_…` is page three of the statement, forty-first booking. Printed in
 * that order the pile goes behind the statement page by page without anybody
 * searching. What no booking paid for — invoices still open, or settled in
 * another month — is prefixed ZZ and lands at the end, together, rather than
 * being silently dropped or scattered through the sequence.
 */
function inStatementOrder(docs: Doc[]): Doc[] {
  const placed = docs.filter(d => d.seq !== undefined).sort((a, b) => a.seq! - b.seq!);
  const rest   = docs.filter(d => d.seq === undefined).sort((a, b) => a.name.localeCompare(b.name));
  return [
    ...placed.map(d => ({ ...d,
      name: `S${String(d.page).padStart(2, '0')}_${String(d.seq).padStart(3, '0')}_${d.name}` })),
    ...rest.map(d => ({ ...d, name: `ZZ_ohne_Zahlung_im_Monat_${d.name}` })),
  ];
}

/** The earliest booking that settled this bill, if any did. */
function placeOf(billId: string, keys: Map<string, string[]>, order: Map<string, Booking>): Booking | null {
  const found = (keys.get(billId) ?? [])
    .map(k => order.get(k)).filter((b): b is Booking => !!b)
    .sort((a, b) => a.seq - b.seq);
  return found[0] ?? null;
}

const page = async <T,>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>) => {
  const out: T[] = [];
  for (let p = 0; ; p++) {
    const { data, error } = await build(p * 1000, p * 1000 + 999);
    if (error) throw new Error(error.message);
    if (!data?.length) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
};

/** The documents behind one manifest item, and what is missing from it. */
async function gather(
  admin: Admin, key: string, month: string,
  order: Map<string, Booking>, keys: Map<string, string[]>, paypalKeys: Set<string>,
): Promise<{ docs: Doc[]; missingFiles: number; detail?: string; incomplete?: string }> {
  const { from, to } = monthRange(month);

  /**
   * Which bills were paid through PayPal.
   *
   * PayPal is a second account, so those invoices are filed together against
   * the PayPal statement rather than behind a page of the Sparkasse one. The
   * paying booking names the merchant — "Ihr Einkauf bei Walch Food GmbH" —
   * so the counterparty is what decides it.
   */
  const paidByPaypal = (billId: string) =>
    (keys.get(billId) ?? []).some(k => paypalKeys.has(k));

  if (key === 'paypal_einkaeufe' || key === 'eingangsrechnungen') {
    /**
     * The same accounting basis as the outgoing side, and for the same reason
     * twice over.
     *
     * An invoice dated in September with a fortnight's terms is paid in
     * October, and an August invoice is paid in September: 90 of those for
     * 09/2026. Taking invoice date alone leaves 90 bookings in the statement
     * with nothing to file behind them, which is exactly the search this is
     * meant to spare whoever assembles the folder.
     */
    const all = await page<Record<string, unknown>>((a, b) => admin.from('bills')
      .select('id,invoice_date,supplier_name,invoice_number,file_path,notes')
      .order('invoice_date').range(a, b));
    const inMonth = all.filter(x => {
      const dated = String(x.invoice_date ?? '').slice(0, 10);
      if (dated >= from && dated <= to) return true;
      return placeOf(String(x.id), keys, order) !== null;
    });
    /* The PayPal purchases go to their own position, so neither holds them twice. */
    const wantPaypal = key === 'paypal_einkaeufe';
    const bills = inMonth.filter(x => paidByPaypal(String(x.id)) === wantPaypal);
    const withFile = bills.filter(x => x.file_path);
    /* The rent Ersatzbelege never had an original — see isSubstituteRecord. */
    const substitutes = bills.filter(x => !x.file_path && isSubstituteRecord(x.notes as string));
    const reallyMissing = bills.length - withFile.length - substitutes.length;
    return {
      missingFiles: reallyMissing,
      detail: `${bills.length} Rechnungen`
        + (() => {
          const later = bills.filter(x => !(String(x.invoice_date ?? '') >= from && String(x.invoice_date ?? '') <= to));
          return later.length ? ` · davon ${later.length} aus Vormonaten, hier bezahlt` : '';
        })()
        + (substitutes.length ? ` · ${substitutes.length} Ersatzbelege (Mietverträge liegen vor)` : ''),
      docs: (() => {
        const docs = withFile.map(x => {
          const at = wantPaypal ? undefined : placeOf(String(x.id), keys, order);
          return {
            bucket: 'bills', path: String(x.file_path), seq: at?.seq, page: at?.page,
            name: documentName({ date: x.invoice_date as string, party: x.supplier_name as string,
              number: x.invoice_number as string, fallback: String(x.file_path) }) + '.pdf',
          };
        });
        /* PayPal's go by date, since they are not filed behind a statement page. */
        return wantPaypal ? docs.sort((a, b) => a.name.localeCompare(b.name)) : inStatementOrder(docs);
      })(),
    };
  }

  if (key === 'ausgangsrechnungen') {
    /**
     * The invoices issued in the month, paid or not.
     *
     * An older invoice the customer settled this month stays in the month it
     * was issued: it was printed there already.
     */
    const rows = await page<Record<string, unknown>>((a, b) => admin.from('outgoing_bills')
      .select('id,invoice_date,customer_name,invoice_number,file_path,docKind:bill_data->>docKind')
      /* Hidden entries were settled through the till — no invoice to file. */
      .or('bill_data->>hidden.is.null,bill_data->>hidden.neq.true')
      .gte('invoice_date', from).lte('invoice_date', to)
      .order('invoice_date').range(a, b));
    /* A Bewirtungsbeleg (BB series) restates a receipt already paid at the till. */
    const bills = rows.filter(x => x.docKind !== 'bewirtung');
    const withFile = bills.filter(x => x.file_path);
    return {
      missingFiles: bills.length - withFile.length,
      detail: `${bills.length} Rechnungen`,
      /* By issue date, not by the statement page that paid them: they are not
         filed behind the statement, so that order meant nothing on paper. The
         booking is kept only to count those with no payment this month. */
      docs: [...withFile]
        .sort((a, b) => String(a.invoice_date ?? '').localeCompare(String(b.invoice_date ?? ''))
          || String(a.invoice_number ?? '').localeCompare(String(b.invoice_number ?? ''), 'de', { numeric: true }))
        .map(x => {
          const at = placeOf(String(x.id), keys, order);
          return {
            bucket: 'bills', path: String(x.file_path), seq: at?.seq, page: at?.page,
            name: documentName({ date: x.invoice_date as string, party: x.customer_name as string,
              number: x.invoice_number as string, fallback: String(x.file_path) }) + '.pdf',
          };
        }),
    };
  }

  /* Everything else is uploaded against the month. */
  const { data } = await admin.from('month_documents')
    .select('filename,file_path,bucket').eq('kind', key).eq('month', from);
  const rows = (data ?? []) as { filename: string; file_path: string; bucket: string }[];

  /**
   * Amex is complete only with every merchant's statement.
   *
   * There are three merchant numbers, one statement each, and a single upload
   * turned the position green while two were still missing. The bank says
   * which merchants paid out this month — the narrative names the number,
   * "American Express/VU7041786070/…" — and a merchant is covered once one of
   * its payouts is tied to a filed statement.
   */
  /**
   * Wolt: only what carries VAT goes into the folder.
   *
   * The two invoices per period — and Eschborn's Auszahlungsbericht, its only
   * document with the sales VAT. The netting and sales reports stay stored
   * here; a one-page summary per restaurant (built with the zip) stands in for
   * them. Each restaurant gets its own subfolder so the pile prints in order.
   */
  if (key === 'wolt') {
    const isZip = (r: { filename: string }) => /\.zip$/i.test(r.filename);
    const zips = rows.filter(isZip);
    const pdfs = rows.filter(r => !isZip(r));
    const print = pdfs.filter(r => woltForPrint(woltDocType(r.filename)));
    const stores = new Set(print.map(r => woltStore(r.filename)));
    return {
      missingFiles: 0,
      incomplete: zips.length ? `${zips.length} ZIP-Datei(en) noch nicht entpackt` : undefined,
      detail: pdfs.length
        ? `${print.length} zum Drucken · ${pdfs.length - print.length} nur digital (Netting-/Umsatzberichte)`
          + (stores.size ? ` · + Zusammenfassung je Restaurant` : '')
        : undefined,
      docs: print
        .map(r => ({ bucket: r.bucket || 'cashflow-files', path: r.file_path,
          name: `${woltStore(r.filename)}/${r.filename}` }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /* Lieferando: page one of each weekly statement is the Rechnung; the order
     and tip lists behind it carry no tax figure. The pages are cut out when the
     zip is built (lib/lieferando-folder.ts). */
  if (key === 'lieferando') {
    return {
      missingFiles: 0,
      detail: rows.length ? `${rows.length} Wochenabrechnung(en) · je nur Seite 1 (Rechnung) · Bestell- und Trinkgeldlisten nur digital · + Zusammenfassung je Restaurant` : undefined,
      docs: rows.map(r => ({ bucket: r.bucket || 'cashflow-files', path: r.file_path, name: r.filename })),
    };
  }

  if (key === 'amex') {
    const tx = await page<Record<string, unknown>>((a, b) => admin.from('cashflow_transactions')
      .select('id,description,statement_document_id')
      .eq('direction', 'in').ilike('counterparty', '%american express%')
      .gte('date', from).lte('date', to).order('id').range(a, b));
    const paid = new Set<string>(), covered = new Set<string>();
    for (const t of tx) {
      const vu = String(t.description ?? '').match(/VU\s?(\d{10})/i)?.[1];
      if (!vu) continue;
      paid.add(vu);
      if (t.statement_document_id) covered.add(vu);
    }
    const open = [...paid].filter(v => !covered.has(v)).sort();
    return {
      missingFiles: 0,
      incomplete: open.length ? `${open.length} von ${paid.size} Abrechnungen fehlen: ${open.map(v => 'VU ' + v).join(', ')}` : undefined,
      detail: paid.size ? `${covered.size} von ${paid.size} Händlernummern belegt` : undefined,
      docs: rows.map(r => ({ bucket: r.bucket || 'cashflow-files', path: r.file_path, name: r.filename })),
    };
  }

  return {
    missingFiles: 0,
    docs: rows.map(r => ({ bucket: r.bucket || 'cashflow-files', path: r.file_path, name: r.filename })),
  };
}

/**
 * Payments in the month that no invoice explains.
 *
 * Counted once and hung on the Eingangsrechnungen position, because that is
 * what they are missing from: a booking on the statement with nothing to file
 * behind it.
 */
async function gapsFor(admin: Admin, month: string, order: Map<string, Booking>): Promise<Gap[]> {
  const { from, to } = monthRange(month);
  const tx = await page<Record<string, unknown>>((a, b) => admin.from('cashflow_transactions')
    .select('id,date,direction,counterparty,description,amount_cents,bill_id,notes')
    .gte('date', from).lte('date', to).order('id').range(a, b));
  const links = await page<Record<string, unknown>>((a, b) => admin.from('transaction_bill_links')
    .select('transaction_id').order('transaction_id').range(a, b));
  const linked = new Set<string>([
    ...links.map(l => String(l.transaction_id)),
    ...tx.filter(t => t.bill_id).map(t => String(t.id)),
  ]);
  return findGaps(
    tx as unknown as Parameters<typeof findGaps>[0], linked,
    (date, cents) => order.get(`${date}|${cents}`),
  );
}

/**
 * Bookings on the month's statements that the Cash Flow does not have.
 *
 * No payment in the ledger means no payment without an invoice either: November
 * showed every invoice position as complete because not one of its 444 bookings
 * had been imported.
 */
async function notInLedger(admin: Admin, month: string, statements: MonthStatement[]): Promise<number> {
  const { from, to } = monthRange(month);
  const tx = await page<Record<string, unknown>>((a, b) => admin.from('cashflow_transactions')
    .select('id,direction,amount_cents').gte('date', from).lte('date', to).order('id').range(a, b));
  const have = new Map<number, number>();
  for (const t of tx) {
    const c = (t.direction === 'in' ? 1 : -1) * Math.abs(Number(t.amount_cents ?? 0));
    have.set(c, (have.get(c) ?? 0) + 1);
  }
  let missing = 0;
  for (const e of statements.flatMap(s => s.parsed?.entries ?? [])) {
    if (e.date < from || e.date > to) continue;
    const c = Math.round(e.amount * 100), n = have.get(c) ?? 0;
    if (n > 0) have.set(c, n - 1); else missing++;
  }
  return missing;
}

async function statuses(admin: Admin, month: string): Promise<(ItemStatus & { docs: Doc[]; gaps?: Gap[] })[]> {
  const [statements, keys, paypalKeys] = await Promise.all([
    monthStatements(admin, month), paymentKeys(admin), paypalBookings(admin)]);
  const order = bookingOrder(statements);
  const statementMissing = await statementGap(admin, month, statements);
  const allGaps = await gapsFor(admin, month, order);
  const unbooked = statements.length ? await notInLedger(admin, month, statements) : 0;
  const unchecked = unbooked
    ? `${unbooked} Buchungen des Kontoauszugs fehlen im Cash Flow — so lange ist der Abgleich nicht möglich` : undefined;
  /* A PayPal purchase with no invoice belongs to the PayPal position, not the
     general one, so each is chased where it will be filed. */
  const isPaypalGap = (g: Gap) => /paypal/i.test(g.counterparty);
  const gaps = allGaps.filter(g => !isPaypalGap(g));
  const paypalGaps = allGaps.filter(isPaypalGap);
  const out: (ItemStatus & { docs: Doc[]; gaps?: Gap[] })[] = [];
  for (const item of MANIFEST) {
    const { docs, missingFiles, detail, incomplete } = item.key === 'kontoauszug'
      ? {
          missingFiles: 0, incomplete: statementMissing,
          detail: statements.length > 1 ? statements.map(s => s.parsed?.number ?? s.filename).join(' + ') : undefined,
          docs: statements.map((s): Doc => ({ bucket: s.bucket, path: s.path, name: s.filename, pageOffset: s.pageOffset })),
        }
      : await gather(admin, item.key, month, order, keys, paypalKeys);
    const unplaced = docs.filter(d => d.seq === undefined).length;
    out.push({
      item, count: docs.length, missingFiles, docs,
      incomplete: incomplete ?? (item.source === 'collected' ? unchecked : undefined),
      gaps: item.key === 'eingangsrechnungen' ? gaps
        : item.key === 'paypal_einkaeufe' ? paypalGaps : undefined,
      detail: detail && item.key === 'ausgangsrechnungen'
        ? detail + (unplaced ? ` · ${unplaced} ohne Zahlung in diesem Monat` : '') + ' · nach Rechnungsdatum sortiert'
        : detail && item.source === 'collected'
        ? detail + (order.size === 0
            ? ' · Reihenfolge erst nach Upload des Kontoauszugs'
            : unplaced ? ` · ${unplaced} ohne Zahlung in diesem Monat` : ' · nach Kontoauszug sortiert')
        : detail,
    });
  }
  return out;
}

export async function GET(req: NextRequest) {
  const month = req.nextUrl.searchParams.get('month');
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    return NextResponse.json({ error: 'month must look like 2026-09' }, { status: 400 });
  }
  const admin = getSupabaseAdmin();
  try {
    const st = await statuses(admin, month);
    if (req.nextUrl.searchParams.get('plan')) return NextResponse.json(printPlan(month, st, await readSequence(admin)));
    return NextResponse.json({
      month, label: monthLabel(month),
      items: st.map(({ item, count, missingFiles, detail, gaps, incomplete }) => ({
        key: item.key, label: item.label, folder: item.folder, source: item.source,
        required: item.required, note: item.note, multi: !!item.multi, count, missingFiles, detail, incomplete,
        gaps: gaps ?? [],
        gapTotal: (gaps ?? []).reduce((s, g) => s + g.amount, 0),
      })),
      summary: {
        ...manifestSummary(st),
        /* A month with every position filled is still not ready while payments
           sit unexplained, which is what the tick used to claim. */
        gaps: st.reduce((n, s) => n + (s.gaps?.length ?? 0), 0),
      },
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'failed' }, { status: 500 });
  }
}

/**
 * The order the month is printed in — "Check Out" builds one PDF from it.
 *
 * The sections run in the order set under "Sequencing". The Kontoauszug's is
 * special: page by page, each page followed by the incoming invoices whose
 * payment is on it, then the invoices paid in no booking of this month (unpaid
 * ones, on accrual). Everything else is one block of documents; Wolt and
 * Lieferando each open on their summary page per restaurant.
 *
 * The documents themselves are fetched and joined in the browser: a month is
 * tens of megabytes, far more than a server response may carry.
 */
type PlanPart = {
  section: string;
  label: string;
  bucket?: string; path?: string;
  /** Built on request rather than stored: a Wolt or Lieferando summary. */
  generated?: { kind: 'wolt-summary' | 'lieferando' | 'webshop' | 'toogoodtogo'; store?: string };
  /** Only the first page (Lieferando: the Rechnung, not the order lists). */
  firstPageOnly?: boolean;
  /** For an incoming invoice: the statement page it is filed behind. */
  behindPage?: number;
  /** For a statement: how many pages of the month's statements come before it. */
  pageOffset?: number;
};
function printPlan(month: string, st: (ItemStatus & { docs: Doc[]; gaps?: Gap[] })[], order: string[]) {
  const by = (k: string) => st.find(x => x.item.key === k);
  const parts: PlanPart[] = [];
  const sec1 = '1 Kontoauszug & Eingangsrechnungen';
  for (const key of order) {
    if (key === 'kontoauszug') {
      for (const s of by('kontoauszug')?.docs ?? []) {
        parts.push({ section: sec1, label: 'Kontoauszug', bucket: s.bucket, path: s.path, pageOffset: s.pageOffset ?? 0 });
      }
      for (const d of by('eingangsrechnungen')?.docs ?? []) {
        parts.push({ section: sec1, label: d.name, bucket: d.bucket, path: d.path, behindPage: d.page });
      }
      continue;
    }
    const x = by(key);
    if (!x?.docs.length) continue;
    const sec = x.item.label;
    if (x.item.key === 'lieferando') {
      parts.push({ section: sec, label: 'Lieferando — Zusammenfassung und Rechnungen', generated: { kind: 'lieferando' } });
      continue;
    }
    let store = '';
    for (const d of x.docs) {
      if (x.item.key === 'wolt') {
        const s = d.name.split('/')[0];
        if (s !== store) { store = s; parts.push({ section: sec, label: `Wolt — Zusammenfassung ${s}`, generated: { kind: 'wolt-summary', store: s } }); }
      }
      if (hasOrderLists(x.item.key) && /\.pdf$/i.test(d.name)) {
        parts.push({ section: sec, label: d.name, generated: { kind: x.item.key as 'webshop' | 'toogoodtogo' } });
        continue;
      }
      parts.push({
        section: sec, label: d.name, bucket: d.bucket, path: d.path,
        /* Amex: the first page is the Abrechnung, the rest only its transaction lists. */
        firstPageOnly: x.item.key === 'amex' || undefined,
      });
    }
  }
  /* The contents page follows the same order as what comes after it. */
  const place = (k: string) => order.indexOf(k === 'eingangsrechnungen' ? 'kontoauszug' : k);
  const listed = [...st].sort((a, b) => place(a.item.key) - place(b.item.key));
  return { month, label: monthLabel(month), checklist: checklist(month, listed), parts };
}

/** The checklist that travels with the folder, so gaps are visible on paper. */
function checklist(month: string, st: (ItemStatus & { docs: Doc[]; gaps?: Gap[] })[]): string {
  const s = manifestSummary(st);
  const lines = [
    `MONATSABSCHLUSS ${monthLabel(month).toUpperCase()}`,
    `Yumas GmbH · Feuerbachstr. 46 · 60325 Frankfurt am Main`,
    `Erstellt am ${new Date().toLocaleDateString('de-DE')} · ${s.documents} Dokumente`,
    '',
    'INHALT',
    '',
  ];
  for (const x of st) {
    const mark = x.count > 0 ? '[x]' : x.item.required ? '[ ] FEHLT' : '[ ] —';
    lines.push(`${mark}  ${x.item.folder.padEnd(22)} ${x.item.label}`);
    lines.push(`     ${x.item.note}`);
    lines.push(`     ${x.count} Datei(en)${x.detail ? ` · ${x.detail}` : ''}`
      + (x.missingFiles > 0 ? ` · ${x.missingFiles} ohne Beleg-PDF` : ''));
    lines.push('');
  }
  if (!s.ready) {
    lines.push('NOCH OFFEN', '');
    for (const m of s.missing) lines.push(`  - ${m.item.label} fehlt vollständig`);
  }
  if (s.partial.length) {
    lines.push('', 'BELEGE OHNE PDF', '');
    for (const p of s.partial) lines.push(`  - ${p.item.label}: ${p.incomplete ?? `${p.missingFiles} Vorgang/Vorgänge ohne Datei`}`);
  }

  /* The gaps belong in the folder itself: a page of the statement with nothing
     filed behind it is easier to accept than to rediscover. */
  const gaps = st.flatMap(x => x.gaps ?? []);
  if (gaps.length) {
    const total = gaps.reduce((t, g) => t + g.amount, 0);
    lines.push('', '', `ZAHLUNGEN OHNE RECHNUNG — ${gaps.length} Stück, ${total.toFixed(2)} EUR`, '',
      'Diese Buchungen stehen im Kontoauszug, es liegt aber keine Rechnung dazu vor.',
      'Lohn, Krankenkassen, Finanzamt und Darlehen sind hier nicht aufgefuehrt — dafuer',
      'gibt es keine Rechnung.', '');
    for (const g of gaps) {
      const where = g.page ? `S${String(g.page).padStart(2, '0')}/${String(g.seq).padStart(3, '0')}` : '  —   ';
      lines.push(`  ${where}  ${g.date}  ${g.amount.toFixed(2).padStart(10)} EUR  ${g.counterparty.slice(0, 40)}`);
      if (g.description) lines.push(`${' '.repeat(42)}${g.description.slice(0, 70)}`);
    }
  }
  return lines.join('\n');
}

export async function POST(req: NextRequest) {
  const month = req.nextUrl.searchParams.get('month');
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    return NextResponse.json({ error: 'month must look like 2026-09' }, { status: 400 });
  }
  const admin = getSupabaseAdmin();

  let st: (ItemStatus & { docs: Doc[] })[];
  try { st = await statuses(admin, month); }
  catch (e) { return NextResponse.json({ error: e instanceof Error ? e.message : 'failed' }, { status: 500 }); }

  const files: Record<string, Uint8Array> = {};
  files['00_Checkliste.txt'] = strToU8(checklist(month, st));

  const failed: string[] = [];
  for (const x of st) {
    /* Names repeat — two invoices from one supplier on one day — so a counter
       is added rather than letting one silently overwrite the other. */
    const used = new Map<string, number>();
    /* Lieferando's files are rebuilt — page one only, plus the summary. */
    if (x.item.key === 'lieferando' && x.docs.length) {
      try {
        for (const { name, bytes } of await lieferandoFolder(admin, month)) files[`${x.item.folder}/${name}`] = bytes;
      } catch (e) {
        failed.push(`${x.item.folder} (${e instanceof Error ? e.message : 'Fehler'})`);
      }
      continue;
    }
    for (const d of x.docs) {
      const { data, error } = await admin.storage.from(d.bucket).download(d.path);
      if (error || !data) { failed.push(`${x.item.folder}/${d.name}`); continue; }
      const n = (used.get(d.name) ?? 0) + 1;
      used.set(d.name, n);
      const name = n === 1 ? d.name : d.name.replace(/(\.[^.]+)?$/, `_${n}$1`);
      const content = new Uint8Array(await data.arrayBuffer());
      const isPdf = /\.pdf$/i.test(d.name);
      files[`${x.item.folder}/${name}`] = hasOrderLists(x.item.key) && isPdf ? await withoutOrderLists(x.item.key, content)
        : x.item.key === 'amex' && isPdf ? await firstPage(content)
        : content;
    }
    if (x.item.key === 'wolt' && x.docs.length) {
      try {
        for (const { store, bytes } of await woltSummaries(admin, month)) {
          files[`${x.item.folder}/${store}/00_Zusammenfassung_Wolt_${store}.pdf`] = bytes;
        }
      } catch (e) {
        failed.push(`${x.item.folder}/Zusammenfassung (${e instanceof Error ? e.message : 'Fehler'})`);
      }
    }
  }
  if (failed.length) {
    files['00_Checkliste.txt'] = strToU8(
      checklist(month, st) + '\n\nNICHT LESBAR\n\n' + failed.map(f => `  - ${f}`).join('\n'));
  }

  const zip = zipSync(files, { level: 6 });
  return new NextResponse(Buffer.from(zip), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="Yumas_Monatsabschluss_${month}.zip"`,
    },
  });
}
