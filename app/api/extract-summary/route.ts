import Anthropic from '@anthropic-ai/sdk';
import { NextRequest, NextResponse } from 'next/server';

/**
 * Reading a billing summary ("ABRECHNUNG – …") into the Create Bill form.
 *
 * The summaries arrive as screenshots of a chat message, often split over two
 * or three images. They name the customer, the event, every position with its
 * net amount, the VAT treatment, a deposit to deduct and notes for the email.
 * This turns them into the fields the form already has, so creating the bill
 * is a check and a click rather than retyping.
 */
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const SYSTEM_PROMPT = `You read billing summaries for Yumas GmbH, a Mexican restaurant group in Frankfurt (stores: Westend, Eschborn, Taunus / Bahnhofsviertel).

You receive the summary as pasted text, or as one or more screenshots that together make ONE summary of an invoice to be written. Read them in order as one text (a later image may repeat lines of an earlier one — do not count a repeated line twice).

Return ONLY valid JSON, no markdown:
{
  "title": "short title, e.g. 'STOXX Ltd. / Weihnachtsfeier (Schlussrechnung)'",
  "eventDate": "YYYY-MM-DD or null — the date the service was delivered (Datum Leistung)",
  "issuingLocation": "Westend | Eschborn | Taunus | null — the Yumas store where it took place",
  "shift": "lunch | dinner | null — from the times (dinner if it ends after 17:00)",
  "recipient": {
    "company": "legal name exactly as written, e.g. 'STOXX Ltd.'",
    "extra": "an addition in brackets or on its own line, e.g. 'Betriebsstätte Deutschland', or null",
    "contact": "the person after 'z. Hd.' / 'Attn', or null",
    "street": "street and number, or null",
    "postcode": "string or null",
    "city": "string or null"
  },
  "poNumber": "the PO / Bestellnummer, or null if the summary says there is none",
  "emailTo": "the recipient's email address (the 'z. Hd.' person), or null",
  "emailCc": ["further addresses named as cc"],
  "language": "de | en — the language the summary says correspondence is in (default de)",
  "lines": [
    { "description": "the position as it should appear on the invoice, keeping quantity and unit price, e.g. '40 × Mexikanische Canapés & Snacks à 9,00 €'", "net": number, "vat": "event" | 19 | 7 | 0 }
  ],
  "depositInvoiceNumber": "the number of the deposit (Anzahlung) invoice to deduct, e.g. '26-26', or null",
  "depositNet": number or null,
  "statedNetTotal": number or null,
  "notes": ["every instruction or remark that is not a field above, in the summary's own words, e.g. 'STOXX verlangt eine Bestätigung unserer Bankdaten per E-Mail'"]
}

Rules for "lines":
- One line per position listed. "net" is the NET amount of that line (qty × unit price where both are given).
- Positions inside an event package for which the summary says "Event-MwSt-Pauschale" (or "Pauschale", "Event-Pauschale") get vat "event".
- À la carte items stated gross at 19 % ("brutto (alles 19 %)"): give ONE line for the bon, with the items listed in the description (e.g. "À la carte lt. Orderbird-Bon 6-4690: 2 × Yumas Margarita, 2 × Spicy Margarita, …") and "net" = the net figure the summary states (e.g. 120,17), vat 19. If only gross is given, net = gross / 1.19 rounded to cents.
- Food stated at 7 % gets 7; drinks / services stated at 19 % get 19; something stated VAT-free gets 0.
- The deposit is NOT a line: report it only in depositInvoiceNumber / depositNet.
- Amounts are plain numbers with a dot (1800.00), never strings.
- "statedNetTotal" is the summary's own net sum BEFORE the deposit (e.g. "Summe netto: 4.200,17 €"). Check that your lines add up to it; if not, reread.`;

function extractJSONObject(text: string): string {
  const start = text.indexOf('{');
  if (start === -1) return text.trim();
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  return text.slice(start).trim();
}

const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export async function POST(req: NextRequest) {
  try {
    const { images = [], text: pasted } = await req.json() as { images?: { base64: string; mediaType?: string }[]; text?: string };
    if (!images.length && !pasted?.trim()) return NextResponse.json({ error: 'No text or images provided' }, { status: 400 });
    const content: Anthropic.ContentBlockParam[] = [];
    /* Pasted text needs no reading of pictures: it is taken as it stands. */
    if (pasted?.trim()) content.push({ type: 'text', text: `The summary as text:\n\n${pasted.trim().slice(0, 20000)}` });
    images.slice(0, 6).forEach((im, i) => {
      const mt = (im.mediaType ?? 'image/jpeg').toLowerCase().replace('image/jpg', 'image/jpeg');
      if (!ALLOWED.has(mt)) return;
      content.push({ type: 'text', text: `Screenshot ${i + 1} of ${images.length}:` });
      content.push({ type: 'image', source: { type: 'base64', media_type: mt as 'image/jpeg', data: im.base64 } });
    });
    content.push({ type: 'text', text: 'Read the summary above and return the JSON.' });

    const response = await client.messages.create({
      model: 'claude-opus-4-5',
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content }],
    });
    const text = response.content.find(b => b.type === 'text')?.text ?? '';
    let data: Record<string, unknown>;
    try { data = JSON.parse(extractJSONObject(text)); }
    catch { return NextResponse.json({ error: 'Could not read the summary', raw: text.slice(0, 300) }, { status: 422 }); }
    return NextResponse.json({ data });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Unexpected error' }, { status: 500 });
  }
}
