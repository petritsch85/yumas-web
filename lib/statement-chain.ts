/**
 * Several Kontoauszüge in one month.
 *
 * The Sparkasse sometimes closes a statement mid-month: November 2026 came as
 * no. 38 and no. 39. Together they are the month — it opens where the first one
 * opens and closes where the last one closes.
 */
export type StatementRow = { filename: string | null; opening_balance?: number | null; closing_balance?: number | null };

/** "Konto_0017148925-Auszug_2026_0039 (1).PDF" → 2026039, whatever the browser appended. */
export function statementNo(filename: string | null | undefined): number | null {
  const m = String(filename ?? '').match(/auszug[_\s-]*(\d{4})[_\s-]+(\d{1,4})/i);
  return m ? Number(m[1]) * 1000 + Number(m[2]) : null;
}

export function inStatementOrder<T extends { filename: string | null }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (statementNo(a.filename) ?? 0) - (statementNo(b.filename) ?? 0)
    || String(a.filename ?? '').localeCompare(String(b.filename ?? ''), 'de', { numeric: true }));
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** Where the month opens and closes, over all its statements. */
export function monthBalances(rows: StatementRow[]): { opening: number | null; closing: number | null } {
  const s = inStatementOrder(rows);
  return s.length
    ? { opening: num(s[0].opening_balance), closing: num(s[s.length - 1].closing_balance) }
    : { opening: null, closing: null };
}

/** The same statement under another name: its number, or both its balances, agree. */
export function sameStatement(a: StatementRow, b: StatementRow): boolean {
  const x = statementNo(a.filename), y = statementNo(b.filename);
  if (x !== null && y !== null) return x === y;
  return num(a.opening_balance) !== null && num(a.closing_balance) !== null
    && num(a.opening_balance) === num(b.opening_balance) && num(a.closing_balance) === num(b.closing_balance);
}
