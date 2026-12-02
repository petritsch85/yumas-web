/**
 * Filing a Too Good To Go statement that arrived by email.
 *
 * TGTG sends one PDF a month: an overview, its fee invoice, then the order
 * lists. The overview's bag sales are our revenue and exist nowhere else; the
 * fee invoice is a cost, deducted from the payout. So the same PDF does two
 * things: it goes into the month-end folder (position 09, printed without the
 * order lists — lib/folder-cuts.ts) and its sales into tgtg_sales, exactly as
 * an upload there would; and it is still filed as a bill for the fee, which
 * the caller marks paid since TGTG nets it off.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { extractText, getDocumentProxy } from 'unpdf';
import { parseTgtgStatement } from './tgtg-statement';
import { importTgtgMonth } from './tgtg-import';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Files `bytes` as the month's TGTG statement if it is one; null when it is not. */
export async function fileTgtgStatement(
  admin: SupabaseClient, bytes: Uint8Array,
): Promise<{ month: string; net: number; rows: number; unknown: string[] } | null> {
  let parsed: ReturnType<typeof parseTgtgStatement>;
  try {
    const { text } = await extractText(await getDocumentProxy(bytes.slice()), { mergePages: true });
    if (!/too good to go/i.test(String(text))) return null;
    parsed = parseTgtgStatement(String(text));
  } catch {
    return null;
  }
  if (!parsed.month || !parsed.lines.length) return null;
  const month = parsed.month;
  const filename = `TGTG ${MONTHS[Number(month.slice(5, 7)) - 1]}${month.slice(2, 4)}.pdf`;

  /* One statement per month: a statement sent again replaces the one on file. */
  const { data: old } = await admin.from('month_documents').select('id,file_path,bucket')
    .eq('kind', 'toogoodtogo').eq('month', `${month}-01`);

  const path = `monatsabschluss/${month}/toogoodtogo_${Date.now()}_${filename.replace(/\s/g, '_')}`;
  const up = await admin.storage.from('cashflow-files').upload(path, bytes, { contentType: 'application/pdf' });
  if (up.error) throw new Error(`TGTG statement upload failed: ${up.error.message}`);

  for (const o of old ?? []) {
    await admin.from('month_documents').delete().eq('id', o.id as string);
    await admin.storage.from((o.bucket as string) || 'cashflow-files').remove([o.file_path as string]).catch(() => {});
  }
  const { error } = await admin.from('month_documents').insert({
    kind: 'toogoodtogo', month: `${month}-01`, filename, file_path: path,
    bucket: 'cashflow-files', byte_size: bytes.length,
  });
  if (error) throw new Error(error.message);

  const r = await importTgtgMonth(admin, month, parsed.lines, filename);
  return { month, net: r.net, rows: r.rows, unknown: r.unknown };
}
