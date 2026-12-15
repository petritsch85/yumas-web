/**
 * Reading the monthly FiBu-Journal from Sage HR.
 *
 * The journal lists every payroll posting — Gehalt, the employer's share of
 * the four social insurances, the Umlagen, the Sachbezüge — and closes on page
 * 2 with the reconciliation of the wage clearing account:
 *
 *   Abstimmung Lohnverrechnungskonto: 3790
 *   Soll: 106.672,74
 *   Haben: 106.672,74
 *   OK!
 *
 * That figure is a control total, not the cost. It adds up everything that
 * passes through 3790, so the Krankenkassen's sick pay refunds are added where
 * they should be deducted (each counts twice, in the wrong direction), and the
 * company car's taxable benefit, minus hours and overpaid wages are in it too.
 * Taken as the cost until 15.12.2026, it ran 2.700–6.700 € a month too high.
 *
 * The cost is therefore read from the lines: what is booked to the expense
 * accounts (6xxx), less what is credited to them, less the car benefit (4947),
 * for which no money leaves. The vouchers stay in: Edenred is paid for them.
 *
 * The control total is what proves the reading: the lines on either side of
 * 3790 must add up to it to the cent. If they do not, a line was missed and the
 * journal is refused rather than trusted.
 */

const MONTHS: Record<string, string> = {
  januar: '01', februar: '02', märz: '03', maerz: '03', april: '04', mai: '05',
  juni: '06', juli: '07', august: '08', september: '09', oktober: '10',
  november: '11', dezember: '12',
};

const num = (s: string) => Number(s.replace(/\./g, '').replace(',', '.'));

export interface FibuJournal {
  /** First of the month, 2026-09-01. */
  month: string;
  /** What the payroll cost the company. */
  cost: number;
  /** The reconciliation of account 3790, Soll = Haben. */
  controlTotal: number;
}

/** A piece of text on the page, with its position. */
export interface JournalText { page: number; x: number; y: number; s: string }

interface Posting { soll: string; haben: string; value: number }

/**
 * The journal's postings: number, name, value, Soll and Haben account.
 *
 * Read by position, not from the running text: a value is often printed a hair
 * above its line and then arrives before or after it.
 */
function postings(items: JournalText[]): Posting[] {
  const clean = items.map(i => ({ ...i, s: i.s.trim() })).filter(i => i.s);
  return clean.filter(i => i.x < 120 && /^(±\s*)?\d{3,4}$/.test(i.s)).flatMap(n => {
    const row = clean.filter(i => i !== n && i.page === n.page && Math.abs(i.y - n.y) < 5).sort((a, z) => a.x - z.x);
    const value = row.filter(i => /^-?[\d.]+,\d{2}$/.test(i.s)).at(-1);
    const accounts = row.filter(i => i.x > n.x && /^\d{4}$/.test(i.s));
    return value && accounts.length >= 2
      ? [{ value: num(value.s), soll: accounts[0].s, haben: accounts[1].s }] : [];
  });
}

export class FibuParseError extends Error {}

export function parseFibuJournal(text: string, items: JournalText[], filename = ''): FibuJournal {
  const flat = String(text ?? '').replace(/\s+/g, ' ');

  /* The month is printed under the title: "FiBu-Journal September 2026". The
     filename ("… 26-09.pdf") is the fallback. */
  let month: string | null = null;
  const m = /FiBu-Journal\s+([A-Za-zäÄ]+)\s+(\d{4})/i.exec(flat);
  if (m && MONTHS[m[1].toLowerCase()]) month = `${m[2]}-${MONTHS[m[1].toLowerCase()]}-01`;
  if (!month) {
    const f = /(\d{2})-(\d{2})(?:\D|$)/.exec(filename);
    if (f) month = `20${f[1]}-${f[2]}-01`;
  }
  if (!month) throw new FibuParseError('Der Monat des Journals war nicht zu erkennen.');

  const rec = /Abstimmung Lohnverrechnungskonto[^]*?Soll:\s*([\d.]+,\d{2})[^]*?Haben:\s*([\d.]+,\d{2})/i.exec(flat);
  if (!rec) throw new FibuParseError('Die Abstimmung des Lohnverrechnungskontos (Seite 2) fehlt im Journal.');

  const total = num(rec[1]);
  const totalHaben = num(rec[2]);
  if (Math.abs(total - totalHaben) > 0.005) {
    throw new FibuParseError(
      `Das Journal ist nicht abgestimmt: Soll ${rec[1]} gegen Haben ${rec[2]}. Bitte die korrigierte Fassung hochladen.`);
  }

  const lines = postings(items);
  const sum = (pick: (p: Posting) => boolean) => lines.filter(pick).reduce((s, p) => s + p.value, 0);
  const inSoll = sum(p => p.soll === '3790'), inHaben = sum(p => p.haben === '3790');
  if (Math.abs(inSoll - total) > 0.005 || Math.abs(inHaben - total) > 0.005) {
    throw new FibuParseError(
      `Die gelesenen Zeilen ergeben ${inSoll.toFixed(2)} / ${inHaben.toFixed(2)} statt ${rec[1]}. Das Journal wurde nicht übernommen.`);
  }
  const cost = sum(p => p.soll.startsWith('6')) - sum(p => p.haben.startsWith('6')) - sum(p => p.haben === '4947');
  return { month, cost: Math.round(cost * 100) / 100, controlTotal: total };
}
