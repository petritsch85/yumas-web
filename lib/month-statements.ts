import { extractText, getDocumentProxy } from 'unpdf';
import type { getSupabaseAdmin } from '@/lib/supabase-admin';
import { parseKontoauszug } from '@/lib/kontoauszug.mjs';
import { inStatementOrder, monthBalances, type StatementRow } from '@/lib/statement-chain';

type Admin = ReturnType<typeof getSupabaseAdmin>;

export type ParsedStatement = {
  entries: { date: string; kind: string; text: string; amount: number; page: number }[];
  from: string | null; to: string | null; number: string | null;
  openingBalance: number | null; closingBalance: number | null;
  net: number; balanced: boolean | null;
};

/** Reads a Kontoauszug. The bytes are copied: pdf.js empties the buffer it is given. */
export async function readStatement(bytes: Uint8Array): Promise<{ parsed: ParsedStatement; pages: number }> {
  const pdf = await getDocumentProxy(bytes.slice());
  const pages = pdf.numPages;
  const { text } = await extractText(pdf, { mergePages: true });
  return { parsed: parseKontoauszug(String(text)) as ParsedStatement, pages };
}

export type MonthStatement = {
  filename: string; path: string; bucket: string;
  /** Pages of the statements before this one: the month is numbered through. */
  pageOffset: number;
  parsed: ParsedStatement | null;
};

/** Every Kontoauszug filed for a month, first to last. */
export async function monthStatements(admin: Admin, month: string): Promise<MonthStatement[]> {
  const { data } = await admin.from('month_documents')
    .select('filename,file_path,bucket').eq('kind', 'kontoauszug').eq('month', `${month}-01`);
  const out: MonthStatement[] = [];
  let pageOffset = 0;
  for (const d of inStatementOrder((data ?? []) as { filename: string; file_path: string; bucket: string | null }[])) {
    const bucket = d.bucket || 'cashflow-files';
    let parsed: ParsedStatement | null = null, pages = 0;
    try {
      const { data: file } = await admin.storage.from(bucket).download(d.file_path);
      if (file) ({ parsed, pages } = await readStatement(new Uint8Array(await file.arrayBuffer())));
    } catch { /* an unreadable statement just means no ordering */ }
    out.push({ filename: d.filename, path: d.file_path, bucket, pageOffset, parsed });
    pageOffset += pages;
  }
  return out;
}

const eur = (v: number) => v.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
const day = (d: string | null) => (d ? `${d.slice(8, 10)}.${d.slice(5, 7)}.` : '?');

/**
 * What is missing for the statements to cover the month, or undefined.
 *
 * Each statement opens on the balance the one before it closed on, so a
 * statement left out shows as a jump — from last month's close to the first
 * one here, or between two of this month's.
 */
export async function statementGap(admin: Admin, month: string, statements: MonthStatement[]): Promise<string | undefined> {
  const read = statements.map(s => s.parsed).filter((p): p is ParsedStatement => !!p && !!p.from);
  if (!read.length || read.length < statements.length) return undefined;

  const [y, m] = month.split('-').map(Number);
  const before = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
  const { data: prev } = await admin.from('month_documents')
    .select('filename,opening_balance,closing_balance').eq('kind', 'kontoauszug').eq('month', before);

  let balance = monthBalances((prev ?? []) as StatementRow[]).closing;
  for (const p of read) {
    if (balance !== null && p.openingBalance !== null && Math.abs(balance - p.openingBalance) > 0.005) {
      return `Ein Auszug vor dem ${day(p.from)} fehlt: Kontostand springt von ${eur(balance)} auf ${eur(p.openingBalance)}`;
    }
    balance = p.closingBalance;
  }
  /* Banks book nothing on a weekend or holiday, so a few days' slack. */
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const to = read[read.length - 1].to!;
  if (to.slice(0, 7) === month && Number(to.slice(8, 10)) < lastDay - 5) {
    return `Auszug geht nur bis ${day(to)} — der Rest des Monats fehlt`;
  }
  return undefined;
}
