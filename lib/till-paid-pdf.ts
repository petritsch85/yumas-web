import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

/** A till receipt as it goes onto the bill: a PDF of its own pages, or a photo. */
export type ReceiptFile = { bytes: Uint8Array; kind: 'pdf' | 'jpg' };

/** The first pages of a PDF — Orderbird adds signature fields and a card slip after the receipt itself. */
export async function firstPages(bytes: Uint8Array, count: number): Promise<Uint8Array> {
  const src = await PDFDocument.load(bytes);
  if (count <= 0 || count >= src.getPageCount()) return bytes;
  const out = await PDFDocument.create();
  for (const p of await out.copyPages(src, src.getPageIndices().slice(0, count))) out.addPage(p);
  return out.save();
}

/** The bill with each receipt behind it, every added page marked with the bill it belongs to. */
export async function appendReceipts(bill: Blob, receipts: ReceiptFile[], invoiceNumber: string): Promise<Blob> {
  if (!receipts.length) return bill;
  const doc  = await PDFDocument.load(await bill.arrayBuffer());
  const font = await doc.embedFont(StandardFonts.Courier);
  const label = `Anlage zu Rechnung ${invoiceNumber}: Kassenbeleg (bereits bezahlt)`;
  const mark = (page: ReturnType<typeof doc.addPage>) =>
    page.drawText(label, { x: 45, y: page.getHeight() - 32, size: 9, font, color: rgb(0.35, 0.35, 0.35) });

  for (const r of receipts) {
    if (r.kind === 'pdf') {
      const src = await PDFDocument.load(r.bytes);
      for (const p of await doc.copyPages(src, src.getPageIndices())) mark(doc.addPage(p));
    } else {
      const img  = await doc.embedJpg(r.bytes);
      const page = doc.addPage([595.28, 841.89]);
      const box  = img.scaleToFit(page.getWidth() - 90, page.getHeight() - 95);
      page.drawImage(img, { x: (page.getWidth() - box.width) / 2, y: page.getHeight() - 50 - box.height, width: box.width, height: box.height });
      mark(page);
    }
  }
  return new Blob([await doc.save() as BlobPart], { type: 'application/pdf' });
}
