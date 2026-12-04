/**
 * Taking the copy protection off a supplier's PDF.
 *
 * Some suppliers send their invoices encrypted with an owner password only —
 * anyone can open them, nobody can copy from them. Adam Schneble's are. The
 * PDF library that joins the month-end folder (pdf-lib) copies such pages
 * without being able to read them, so they came out white: the Steuerberater
 * got pages of statement 37/2026 whose invoices were blank.
 *
 * mupdf can read them. Its pages are grafted into a fresh document, which
 * leaves the encryption behind with the old file; what is stored afterwards
 * is the same invoice, readable by every tool. A file that needs a real
 * password to open is left as it is.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** An encryption dictionary in the file: owner-password PDFs carry one too. */
export function isEncryptedPdf(bytes: Uint8Array): boolean {
  if (bytes.length < 5 || Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') return false;
  return Buffer.from(bytes).toString('latin1').includes('/Encrypt');
}

/** The unlocked PDF, or null when it was not encrypted or cannot be opened without a password. */
export async function unlockPdf(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (!isEncryptedPdf(bytes)) return null;
  const mupdf = await import('mupdf');
  const src = mupdf.PDFDocument.openDocument(bytes, 'application/pdf') as InstanceType<typeof mupdf.PDFDocument>;
  if (src.needsPassword() && !src.authenticatePassword('')) return null;
  const dst = new mupdf.PDFDocument();
  for (let i = 0; i < src.countPages(); i++) dst.graftPage(-1, src, i);
  return dst.saveToBuffer('garbage=4,compress').asUint8Array();
}

/**
 * Unlocks a stored bill in place. The encrypted original is kept beside it,
 * under bills/encrypted-originals/, so nothing the supplier sent is lost.
 * Returns true when the file was replaced.
 */
export async function unlockStoredBill(admin: SupabaseClient, path: string): Promise<boolean> {
  if (!/\.pdf$/i.test(path) || path.startsWith('bills/encrypted-originals/')) return false;
  const { data } = await admin.storage.from('bills').download(path);
  if (!data) return false;
  const original = new Uint8Array(await data.arrayBuffer());
  const unlocked = await unlockPdf(original);
  if (!unlocked) return false;
  const keep = `bills/encrypted-originals/${path.split('/').pop()}`;
  await admin.storage.from('bills').upload(keep, original, { contentType: 'application/pdf', upsert: true });
  /* A short cache: the old, encrypted copy is otherwise served from the CDN for up to an hour after the swap. */
  const { error } = await admin.storage.from('bills').upload(path, unlocked, { contentType: 'application/pdf', upsert: true, cacheControl: '60' });
  if (error) throw new Error(`unlock ${path}: ${error.message}`);
  return true;
}
