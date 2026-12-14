import Anthropic from '@anthropic-ai/sdk';
import { NextRequest, NextResponse } from 'next/server';
import { canonicalizeSupplierName, getKnownTerms } from '@/lib/canonical-supplier';
import { resolveDueDate } from '@/lib/payment-terms';
import { settleLines } from '@/lib/bill-lines';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const SYSTEM_PROMPT = `You are an invoice data extraction assistant. Extract structured data from invoices and return valid JSON only — no markdown, no explanation, no trailing commas, no comments.

The invoices may be in German or English. German terms to know:
- Rechnung = Invoice
- Rechnungsnummer / Rechnungs-Nummer = Invoice number
- Rechnungsdatum = Invoice date
- Fälligkeitsdatum / Zahlungsziel / Valuta = Due date
- Zahlbar sofort / sofort ohne Abzüge / netto Kasse = payable immediately (a condition, not a date)
- Zahlbar innerhalb von 14 Tagen / 14 Tage netto = payable within N days of the invoice date
- Menge = Quantity
- Einzelpreis / E-Preis = Unit price
- Gesamtpreis / Gesamt / Betrag = Line total
- Zwischensumme = Subtotal
- Umsatzsteuer / MwSt / MWST = VAT
- Gesamtbetrag / Endbetrag / Gesamt = Grand total
- Netto = Net
- Brutto = Gross
- Leergut = Deposit items (returnable packaging — include but flag)
- Abrechnungszeitraum / Abrechnungsperiode / Leistungszeitraum / Billing period = the date range the invoice covers (distinct from the invoice date itself)

Return this exact JSON structure:
{
  "supplier_name": "string",
  "invoice_number": "string or null",
  "invoice_date": "YYYY-MM-DD or null",
  "due_date": "YYYY-MM-DD or null",
  "billing_period_start": "YYYY-MM-DD or null",
  "billing_period_end": "YYYY-MM-DD or null",
  "currency": "EUR",
  "payment_method": "how and by when it is to be paid, copied as printed — e.g. 'Zahlbar sofort ohne Abzüge', 'SEPA-Lastschrift', '14 Tage netto'. Always fill this where the invoice states any payment condition, even when no due date is given. null only when the invoice says nothing at all",
  "creditor_iban": "the IBAN the invoice asks to be paid into, no spaces, or null",
  "creditor_bic": "string or null",
  "creditor_name": "the account holder, where the invoice names one different from the supplier, or null",
  "net_amount": number,
  "vat_amount": number,
  "gross_amount": number,
  "suggested_category": "one of: Food Cost | Drinks Cost | Packaging | Software & Technology | Delivery Platform Fees | Repairs & Maintenance | Cleaning Services | Utilities | Rent | Labour | Marketing | Other",
  "delivery_address": {
    "street": "string or null",
    "postcode": "string or null",
    "city": "string or null",
    "full": "string or null"
  },
  "prices_include_vat": "boolean — true when the amounts on the lines are printed including VAT (till receipts, web shops, invoices whose lines add up to the gross)",
  "settlement_amount": "number or null — the reduced amount the invoice prints for paying with Skonto (collected by debit, or to transfer by a date)",
  "settlement_date": "YYYY-MM-DD or null — the date the debit falls, or the last day the Skonto may be taken",
  "discount_amount": "number or null — the Skonto in euros, as printed",
  "discount_percent": "number or null — the Skonto rate, as printed",
  "discount_days": "number or null — when the Skonto is given only as a number of days (\"2 % Skonto bei Zahlung innerhalb von 10 Tagen\" → 10)",
  "skonto_mentioned": "boolean — true whenever the invoice offers any Skonto at all, even if its figures could not be read",
  "invoice_discount_amount": "number or null — a Rabatt taken off the whole invoice below the lines, as printed. Not Skonto",
  "lines": [
    {
      "description": "string",
      "quantity": number,
      "unit_price": number,
      "vat_rate": number,
      "line_total": number,
      "is_deposit": boolean
    }
  ]
}

Rules:
- All amounts as plain numbers (no currency symbols), using dot as decimal separator
- Dates in YYYY-MM-DD format
- All property names must use double quotes
- No trailing commas anywhere
- For deposit/Leergut items: include them with is_deposit: true
- If multiple VAT rates exist, use the dominant one for the header; capture per-line rates in lines
- Suggest category based on supplier type and line item descriptions
- If a discount is applied, reflect it in the net_amount (post-discount)
- Skonto by direct debit: suppliers often print exactly what they will collect, e.g. "Der Rechnungsbetrag wird am 02.10.26 per Lastschrift abzüglich 2.00 % / 14.46 EUR Skonto = 756.24 EUR abgebucht" → settlement_amount 756.24, discount_amount 14.46, discount_percent 2.00, settlement_date 2026-10-02. gross_amount stays the invoice total. Never calculate these yourself
- Skonto, by transfer: an invoice may allow a discount for paying early, e.g. "460,65 € bis 07.11.2026 mit Skonto von 2 %" → settlement_amount 460.65, settlement_date 2026-11-07, discount_percent 2, discount_amount as printed. When only a rate and a number of days are given ("2 % Skonto innerhalb 10 Tagen, 30 Tage netto"), fill discount_percent and discount_days and leave settlement_amount and settlement_date null. Never put the Skonto into gross_amount or due_date: due_date stays the date the full amount is due
- Line items: read each number from the column it sits under. Menge / G-Menge / Anzahl is the quantity, E-Preis / Einzelpreis the unit price; Kolli and Inhalt are packaging counts, not the quantity. Check that quantity × unit_price equals line_total for every line and re-read the row if it does not
- Lines are copied as printed, including a discount printed on the line itself. A Rabatt on the whole invoice is not a line: put it in invoice_discount_amount
- Insurance tax is not VAT. On an insurance premium invoice (Beitragsrechnung, Versicherungsschein) the "Versicherungsteuer" (often 19 %) cannot be reclaimed: set vat_amount 0 and net_amount = gross_amount, the whole premium. The same for any other tax that is not Umsatzsteuer/MwSt
- A premium, subscription or contract invoice for a stated period ("Beitragsrechnung für die Zeit vom 01.01.2027 bis 01.01.2028", "Laufzeit", "Versicherungsjahr") gives billing_period_start / billing_period_end. An end date that is the first day of the next period ("bis 01.01.2028") means the period ends the day before: billing_period_end 2027-12-31
- A supplier's rebate or bonus paid to us (METRO "Rückvergütung", "Jahresbonus", "Bonusgutschrift", "Umsatzvergütung") is a credit_note: net_amount, vat_amount, gross_amount and every line_total are NEGATIVE. Its billing_period_start / billing_period_end are the period the rebate is earned on ("Abrechnungszeitraum: 01.01.2026 - 31.12.2026"), not the date it is paid. Category: the goods it refunds — a METRO rebate is Food Cost
- Only what was bought or charged is a line. Include freight (Porto, Versand, Fracht) as a line of its own. Leave out anything that is a way of paying: Leergut vouchers ("Leergutc. abgerufen"), advance payments, card payments. A Warengutschein that lowers the net amount is a line, at its net value
- Empties listed as given and returned ("Gel Lg +" and "Zur Lg ./."): one line per item, line_total being the two added together, so 70.00 out and 70.00 back is 0
- billing_period_start / billing_period_end: if the invoice shows a billing/service period (Abrechnungszeitraum, Leistungszeitraum, "period: X – Y", etc.), extract the start and end dates of that period in YYYY-MM-DD format. Set both to null if no billing period is stated.
- delivery_address: extract the delivery/ship-to address from the invoice (Lieferadresse / Lieferanschrift / Warenempfänger). This is the address where goods were delivered TO, NOT the supplier's address. Set to null fields if not found

supplier_name accuracy (important — this field is frequently misread):
- Yumas GmbH (any company named Yumas) is the CUSTOMER on an ordinary invoice — not the supplier. The one exception is a self-billing invoice (Gutschrift / Gutschriftverfahren) issued in Yumas's name, where Yumas is the seller. Its name sits in the address window (the recipient block, usually top-left under a small sender line); that block is the recipient, not the letterhead. If you find yourself about to answer "Yumas", read the small sender line above the address window, the footer and the bank details instead
- Read the supplier's name from PLAIN TEXT, not from the stylised logo. Logos use decorative fonts that are easy to misread. The reliable sources, in order of preference: the letterhead address block, the footer / Impressum, the line next to the USt-IdNr / Steuernummer, and the bank-details block ("Kontoinhaber" / account holder)
- Cross-check the spelling against at least two of those places before deciding. If the logo and the footer disagree, trust the footer
- Transcribe the name character-for-character. Do not guess at, "correct", or normalise unusual German surnames — names like "Leleithner" contain letter sequences that look like typos but are not
- Include the legal form (GmbH, AG, KG, e.K. …) if it is printed, but do NOT append trailing descriptive taglines such as "Getränkegroßhandel und Gastronomiepartner"
- If the document is a self-billing invoice or credit note, supplier_name is the party issuing the goods/services, not the recipient`;

/**
 * Every invoice satisfies net + VAT = gross. Extraction is a model reading a
 * PDF, so it is non-deterministic — the same file has been read twice with
 * different numbers, once with the columns shifted so the net landed in the VAT
 * field. Checking this identity costs nothing and catches exactly that.
 */
class ParseError extends Error {}

function arithmeticOk(d: Record<string, unknown>): boolean {
  const net   = Number(d.net_amount);
  const vat   = Number(d.vat_amount);
  const gross = Number(d.gross_amount);
  if (![net, vat, gross].every(Number.isFinite)) return false;
  // A gross of 0 with nothing else is an empty extraction, not a valid bill.
  if (net === 0 && vat === 0 && gross === 0) return false;
  return Math.abs(net + vat - gross) <= 0.02;
}

/** Pull the outermost JSON object out of a string that may contain surrounding text */
function extractJSONObject(text: string): string {
  const start = text.indexOf('{');
  if (start === -1) return text.trim();

  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text.slice(start).trim();
}

/** Strip markdown fences and pull out the JSON object */
function cleanResponse(text: string): string {
  const stripped = text
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  return extractJSONObject(stripped);
}

/** Ask Claude to repair or complete malformed/truncated JSON */
async function repairJSON(bad: string): Promise<string> {
  const isTruncated = !bad.trimEnd().endsWith('}');
  const instruction = isTruncated
    ? `The following JSON was cut off mid-response and is incomplete. Complete it so it is valid JSON matching this structure: { supplier_name, invoice_number, invoice_date, due_date, billing_period_start, billing_period_end, currency, payment_method, net_amount, vat_amount, gross_amount, suggested_category, lines[] }. Return only the completed valid JSON, no markdown, no explanation:`
    : `The following text is supposed to be a JSON object but has syntax errors. Fix it and return only valid JSON, no markdown, no trailing commas, all property names in double quotes:`;

  const repair = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 8192,
    messages: [
      {
        role: 'user',
        content: `${instruction}\n\n${bad}`,
      },
    ],
  });
  const repairText = repair.content[0].type === 'text' ? repair.content[0].text : '';
  return cleanResponse(repairText);
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { fileName } = body;
    let { pdfBase64, storagePath } = body;

    if (!pdfBase64 && !storagePath) {
      return NextResponse.json({ error: 'Provide pdfBase64 or storagePath' }, { status: 400 });
    }

    if (!pdfBase64 && storagePath) {
      const { getSupabaseAdmin } = await import('@/lib/supabase-admin');
      const admin = getSupabaseAdmin();
      const { data: fileBlob, error: dlErr } = await admin.storage.from('bills').download(storagePath);
      if (dlErr || !fileBlob) {
        return NextResponse.json({ error: `Could not download PDF: ${dlErr?.message ?? 'unknown'}` }, { status: 500 });
      }
      let fileBytes = new Uint8Array(await fileBlob.arrayBuffer());
      /* An encrypted invoice prints white in the month-end folder: unlock it in storage now (lib/pdf-unlock.ts). */
      try {
        const { unlockStoredBill } = await import('@/lib/pdf-unlock');
        if (await unlockStoredBill(admin, storagePath)) {
          const { data: again } = await admin.storage.from('bills').download(storagePath);
          if (again) fileBytes = new Uint8Array(await again.arrayBuffer());
        }
      } catch (e) { console.warn('[extract-bill] unlock failed:', e); }
      pdfBase64 = Buffer.from(fileBytes).toString('base64');
    }

    const runExtraction = async (): Promise<Record<string, unknown>> => {
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 8192,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'document',
              source: {
                type: 'base64',
                media_type: 'application/pdf',
                data: pdfBase64,
              },
            },
            {
              type: 'text',
              text: `Extract all invoice data from this PDF (filename: ${fileName}) and return the JSON structure described. Return valid JSON only — no markdown fences, no trailing commas, all keys double-quoted.`,
            },
          ],
        },
      ],
    });

    const raw = response.content[0].type === 'text' ? response.content[0].text : '';
    let jsonStr = cleanResponse(raw);

    let extracted: unknown;
    try {
      extracted = JSON.parse(jsonStr);
    } catch {
      // First parse failed — ask Claude to repair it
      try {
        jsonStr = await repairJSON(jsonStr);
        extracted = JSON.parse(jsonStr);
      } catch (repairErr: any) {
        throw new ParseError(`Could not parse invoice data: ${repairErr.message}`);
      }
    }
      return extracted as Record<string, unknown>;
    };

    // Extract, then verify net + VAT = gross. A failure means the model misread
    // the totals (most often a column shift), so try once more before accepting.
    let extracted = await runExtraction();
    let retried = false;
    if (!arithmeticOk(extracted)) {
      console.warn('[extract-bill] arithmetic failed, retrying once:', {
        net: extracted.net_amount, vat: extracted.vat_amount, gross: extracted.gross_amount,
      });
      retried = true;
      const second = await runExtraction();
      // Keep whichever run is self-consistent; prefer the retry if both fail.
      extracted = arithmeticOk(second) ? second : (arithmeticOk(extracted) ? extracted : second);
    }
    const ok = arithmeticOk(extracted);
    settleLines(extracted);
    if (!ok) {
      console.error('[extract-bill] totals still inconsistent after retry:', {
        net: extracted.net_amount, vat: extracted.vat_amount, gross: extracted.gross_amount,
      });
    }

    // Snap OCR near-misses in the supplier name to the canonical spelling we
    // already have on file (e.g. "BIER-ZENTRALE LEIEITHNER GMBH" -> "…Leleithner…").
    try {
      const rec = extracted as Record<string, unknown>;
      if (typeof rec?.supplier_name === 'string') {
        const known = await getKnownTerms();
        const fixed = canonicalizeSupplierName(rec.supplier_name, known);
        if (fixed !== rec.supplier_name) {
          console.log(`[extract-bill] supplier corrected: ${rec.supplier_name} -> ${fixed}`);
          rec.supplier_name = fixed;
        }
      }
    } catch (e) {
      console.error('[extract-bill] supplier canonicalisation failed (non-fatal):', e);
    }

    return NextResponse.json({
      data: extracted,
      validation: {
        arithmeticOk: ok,
        retried,
        message: ok ? null
          : `net (${extracted.net_amount}) + VAT (${extracted.vat_amount}) does not equal gross (${extracted.gross_amount}) — check this bill against the PDF`,
      },
    });
  } catch (err: any) {
    if (err instanceof ParseError) {
      return NextResponse.json({ error: err.message }, { status: 422 });
    }
    console.error('Bill extraction error:', err);
    return NextResponse.json({ error: err.message ?? 'Extraction failed' }, { status: 500 });
  }
}
