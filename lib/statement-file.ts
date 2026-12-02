/**
 * Filing a Nexi or PayPal monthly statement that arrived by email.
 *
 * Neither is a bill. Nexi's settlement carries its fee, which the P&L reads
 * from nexi_statements (bills from payment providers are skipped there, so a
 * statement filed as a bill would show nowhere); PayPal's Monatsübersicht
 * carries the fees and Working-Capital repayments that never reach the bank.
 * Both are read and filed under their month-end position exactly as an upload
 * there would be (app/api/month-folder/upload/route.ts) — one document per
 * month, a resend replacing the copy on file.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { extractText, getDocumentProxy } from 'unpdf';
import { importNexiPdf } from './nexi-import';
import { parsePaypalStatement } from './paypal-statement';

async function textOf(bytes: Uint8Array): Promise<string | null> {
  try {
    const { text } = await extractText(await getDocumentProxy(bytes.slice()), { mergePages: true });
    return String(text);
  } catch {
    return null;
  }
}

/** Puts the document in its single-document position, replacing what was there. */
async function fileSingle(
  admin: SupabaseClient, kind: 'nexi' | 'paypal', month: string, fileName: string,
  bytes: Uint8Array, extra: Record<string, number | null> = {},
) {
  const filename = fileName.replace(/[^a-zA-Z0-9._ -]/g, '_');
  const path = `monatsabschluss/${month}/${kind}_${Date.now()}_${filename.replace(/\s/g, '_')}`;
  const up = await admin.storage.from('cashflow-files').upload(path, bytes, { contentType: 'application/pdf' });
  if (up.error) throw new Error(`${kind} statement upload failed: ${up.error.message}`);

  const { data: old } = await admin.from('month_documents').select('id,file_path,bucket')
    .eq('kind', kind).eq('month', `${month}-01`);
  for (const o of old ?? []) {
    await admin.from('month_documents').delete().eq('id', o.id as string);
    await admin.storage.from((o.bucket as string) || 'cashflow-files').remove([o.file_path as string]).catch(() => {});
  }
  const { error } = await admin.from('month_documents').insert({
    kind, month: `${month}-01`, filename, file_path: path,
    bucket: 'cashflow-files', byte_size: bytes.length, ...extra,
  });
  if (error) throw new Error(error.message);
}

/** Nexi settlement: imported (fees, payouts, bank links) and filed. Null when it is not one. */
export async function fileNexiStatement(
  admin: SupabaseClient, bytes: Uint8Array, fileName: string,
): Promise<{ month: string; feesNet: number; matched: number; unmatched: number } | null> {
  const text = await textOf(bytes);
  if (!text || !/nexi/i.test(text)) return null;
  const res = await importNexiPdf(bytes.slice(), fileName);
  if (res.error || !res.data?.periodStart) return null;
  const month = res.data.periodStart.slice(0, 7);
  await fileSingle(admin, 'nexi', month, fileName, bytes);
  return { month, feesNet: res.data.feesNet, matched: res.matched ?? 0, unmatched: res.unmatched ?? 0 };
}

/** PayPal Monatsübersicht: filed with its figures. Null when it is not one. */
export async function filePaypalStatement(
  admin: SupabaseClient, bytes: Uint8Array, fileName: string,
): Promise<{ month: string; fees: number | null; balanced: boolean } | null> {
  const text = await textOf(bytes);
  if (!text || !/paypal/i.test(text)) return null;
  const s = parsePaypalStatement(text);
  if (!s.from) return null;
  const month = s.from.slice(0, 7);
  /* A statement that does not balance is still filed — the Steuerberater
     wants it — but its figures are not kept, as on upload. */
  const extra: Record<string, number | null> = s.balanced ? {
    working_capital: Math.abs(s.workingCapital), fees: Math.abs(s.fees),
    opening_balance: s.openingBalance, closing_balance: s.closingBalance,
  } : {};
  await fileSingle(admin, 'paypal', month, fileName, bytes, extra);
  return { month, fees: s.balanced ? Math.abs(s.fees) : null, balanced: !!s.balanced };
}
