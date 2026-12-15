'use client';

/**
 * The month's folder for the Steuerberater.
 *
 * Until the DATEV link arrives the handover is a printed folder, and the thing
 * that goes wrong is not assembling it but noticing what is missing — a Nexi
 * statement nobody uploaded, a bill whose PDF never arrived. So the page is a
 * checklist first and a download second: every item the month owes, what it
 * has, and what is still open.
 *
 * What the list contains is declared in lib/month-folder.ts. Adding to it is a
 * line there; this page needs no changes.
 */

import React, { useState, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderDown, Upload, Check, AlertTriangle, Loader2, Trash2, Printer, ListOrdered, ChevronUp, ChevronDown } from 'lucide-react';
import { monthLabel } from '@/lib/month-folder';
import { unzipSync } from 'fflate';

type Gap = {
  id: string; date: string; counterparty: string; description: string;
  amount: number; page?: number; seq?: number;
};
type Item = {
  key: string; label: string; folder: string; source: 'collected' | 'uploaded';
  multi?: boolean;
  required: boolean; note: string; count: number; missingFiles: number; detail?: string; incomplete?: string;
  gaps: Gap[]; gapTotal: number;
};

const thisMonth = () => {
  const d = new Date();
  d.setMonth(d.getMonth() - 1);      // the month just ended is the one being closed
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

export default function MonatsabschlussPage() {
  const [month, setMonth] = useState(thisMonth());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showGaps, setShowGaps] = useState<Item | null>(null);
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});
  const qc = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['month-folder', month],
    queryFn: async () => {
      const r = await fetch(`/api/month-folder?month=${month}`);
      if (!r.ok) throw new Error((await r.json()).error ?? 'failed');
      return r.json() as Promise<{ items: Item[]; label: string;
        summary: { ready: boolean; documents: number; missing: unknown[]; partial: unknown[]; gaps: number } }>;
    },
  });

  /**
   * Upload a statement against this month; the same kind twice replaces.
   *
   * Through the server, like every other write to this bucket. The bucket and
   * the table are closed to the browser client, and writing from here directly
   * was refused with "new row violates row-level security policy".
   */
  async function upload(kind: string, picked: File) {
    setBusy(kind); setError(null);
    try {
      const file = /\.zip$/i.test(picked.name) ? await oneFromZip(kind, picked) : picked;
      if (!file) return;
      const body = new FormData();
      body.append('file', file);
      body.append('kind', kind);
      body.append('month', month);
      const r = await fetch('/api/month-folder/upload', { method: 'POST', body });
      if (!r.ok) throw new Error((await r.json()).error ?? 'Upload fehlgeschlagen');
      await qc.invalidateQueries({ queryKey: ['month-folder', month] });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Upload fehlgeschlagen');
    } finally { setBusy(null); }
  }

  /**
   * A position that takes one document, handed a zip.
   *
   * The Sparkasse's "Postfach – Sammeldownload" arrives as a zip, with the
   * Kontoauszug inside and sometimes other mail from the Postfach next to it.
   * The zip is opened here; a single PDF is taken as it is, and of several the
   * one named a statement ("…Auszug…") — asking only when that is not clear.
   */
  async function oneFromZip(kind: string, zip: File): Promise<File | null> {
    const entries = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    const pdfs = Object.entries(entries)
      .filter(([n]) => !n.startsWith('__MACOSX/') && /\.pdf$/i.test(n))
      .map(([n, bytes]) => new File([bytes as BlobPart], n.split('/').pop() ?? n, { type: 'application/pdf' }));
    if (!pdfs.length) throw new Error(`In ${zip.name} ist keine PDF.`);
    if (pdfs.length === 1) return pdfs[0];
    const statements = kind === 'kontoauszug' ? pdfs.filter(f => /auszug/i.test(f.name)) : [];
    if (statements.length === 1) return statements[0];
    const list = (statements.length ? statements : pdfs);
    const answer = window.prompt(
      `${zip.name} enthält ${list.length} PDFs. Welche soll abgelegt werden? Nummer eingeben:\n\n` +
      list.map((f, i) => `${i + 1}  ${f.name}`).join('\n'), '1');
    const i = Number(answer) - 1;
    return Number.isInteger(i) && list[i] ? list[i] : null;
  }

  /**
   * Many files for a position that holds many — Wolt and Lieferando.
   *
   * Wolt hands a month over as one zip per restaurant and period: eighteen
   * zips, four PDFs in most, so sixty-odd documents. Zips are opened here in
   * the browser and every PDF inside is filed on its own, because the
   * Steuerberater prints PDFs, and a zip inside the month's zip is a document
   * nobody can print. One request per PDF keeps each well under the upload
   * limit, and one that fails does not take the rest with it.
   */
  const [progress, setProgress] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  async function uploadMany(kind: string, files: File[]) {
    setBusy(kind); setError(null); setNotice(null);
    try {
      const pdfs: File[] = [];
      for (const f of files) {
        if (/\.zip$/i.test(f.name)) {
          const entries = unzipSync(new Uint8Array(await f.arrayBuffer()));
          const inside = Object.entries(entries).filter(([n]) => !n.startsWith('__MACOSX/') && /\.pdf$/i.test(n));
          /* The Sparkasse's Postfach zip holds other mail next to the statements. */
          const statements = kind === 'kontoauszug' ? inside.filter(([n]) => /auszug/i.test(n)) : [];
          for (const [name, bytes] of statements.length ? statements : inside) {
            pdfs.push(new File([bytes], name.split('/').pop() ?? name, { type: 'application/pdf' }));
          }
        } else {
          pdfs.push(f);
        }
      }
      const failed: string[] = [];
      let added = 0;
      for (const [i, pdf] of pdfs.entries()) {
        setProgress(`${i + 1} / ${pdfs.length}`);
        const body = new FormData();
        body.append('file', pdf);
        body.append('kind', kind);
        body.append('month', month);
        const r = await fetch('/api/month-folder/upload', { method: 'POST', body });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) failed.push(`${pdf.name}: ${j.error ?? r.status}`);
        else if (j.bookings?.error) failed.push(`${pdf.name} abgelegt, Buchungen nicht übernommen: ${j.bookings.error}`);
        else added += j.bookings?.added ?? 0;
      }
      /* The statement's payments are in the ledger now: check the bills against them. */
      if (kind === 'kontoauszug' && failed.length < pdfs.length) {
        setNotice(`${added} Buchungen übernommen · Rechnungen werden zugeordnet…`);
        const r = await fetch('/api/cashflow/auto-match', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apply: true, exact: true }),
        });
        const j = await r.json().catch(() => ({}));
        setNotice(r.ok
          ? `${added} Buchungen übernommen · ${j.applied ?? 0} Eingangs- und ${j.appliedOutgoing ?? 0} Ausgangsrechnungen zugeordnet`
          : `${added} Buchungen übernommen · Zuordnung fehlgeschlagen, läuft heute Nacht automatisch`);
        qc.invalidateQueries({ queryKey: ['cashflow-tx'] });
        qc.invalidateQueries({ queryKey: ['cashflow-aggregate'] });
      }
      await qc.invalidateQueries({ queryKey: ['month-folder', month] });
      if (failed.length) setError(`${failed.length} von ${pdfs.length} nicht hochgeladen — ${failed.slice(0, 3).join('; ')}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Upload fehlgeschlagen');
    } finally { setBusy(null); setProgress(null); }
  }

  async function remove(kind: string) {
    setBusy(kind); setError(null);
    try {
      const r = await fetch(`/api/month-folder/upload?kind=${kind}&month=${month}`, { method: 'DELETE' });
      if (!r.ok) throw new Error((await r.json()).error ?? 'Entfernen fehlgeschlagen');
      await qc.invalidateQueries({ queryKey: ['month-folder', month] });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Entfernen fehlgeschlagen');
    } finally { setBusy(null); }
  }

  async function download() {
    setBusy('zip'); setError(null);
    try {
      const r = await fetch(`/api/month-folder?month=${month}`, { method: 'POST' });
      if (!r.ok) throw new Error((await r.json()).error ?? 'failed');
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `Yumas_Monatsabschluss_${month}.zip`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Download fehlgeschlagen');
    } finally { setBusy(null); }
  }

  /* "Check Out": the whole month as one PDF in print order (lib/checkout-pdf.ts). */
  const [checkout, setCheckout] = useState<string | null>(null);
  async function checkOut() {
    /* It fetches every document of the month and takes minutes: asked once. */
    if (!window.confirm(`Bist du sicher, dass du ${monthLabel(month)} auschecken willst?\n\nAlle Unterlagen des Monats werden zu einer PDF zusammengefügt — das dauert einige Minuten. Das Fenster bitte so lange offen lassen.`)) return;
    setBusy('checkout'); setError(null); setCheckout('Druckreihenfolge wird geladen…');
    try {
      const { buildCheckoutPdf } = await import('@/lib/checkout-pdf');
      const { blob, failed, pages } = await buildCheckoutPdf(month, (done, total, label) =>
        setCheckout(`${done} / ${total} · ${label.slice(0, 60)}`));
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      /* Stamped with when it was made: Check Out is run again as missing bills
         turn up, and the newest copy has to be told apart from the old ones. */
      const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Berlin' }).slice(0, 16).replace(' ', '_').replace(':', '-');
      a.download = `Yumas_Monatsabschluss_${month}_Druck_${stamp}.pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      setCheckout(`Fertig — ${pages} Seiten${failed.length ? ` · ${failed.length} Dokument(e) nicht eingefügt, auf der letzten Seite aufgelistet` : ''}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Check Out fehlgeschlagen');
      setCheckout(null);
    } finally { setBusy(null); }
  }

  /* "Sequencing": the order of the Check Out PDF's sections, for every month. */
  const [sequence, setSequence] = useState<string[] | null>(null);
  async function showSequence() {
    setBusy('sequence'); setError(null);
    try {
      const r = await fetch('/api/month-folder/sequence');
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setSequence(j.order);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Reihenfolge nicht geladen');
    } finally { setBusy(null); }
  }
  async function moveSection(index: number, by: -1 | 1) {
    if (!sequence) return;
    const before = sequence;
    const next = [...sequence];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    setSequence(next);
    const r = await fetch('/api/month-folder/sequence', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order: next }),
    }).catch(() => null);
    if (!r?.ok) { setSequence(before); setError('Reihenfolge nicht gespeichert'); }
  }

  const items = data?.items ?? [];
  const months = Array.from({ length: 18 }, (_, i) => {
    const d = new Date(); d.setMonth(d.getMonth() - i);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-start justify-between mb-3">
        <div>
          <h1 className="text-xl font-bold text-gray-900 flex items-center gap-2">
            <FolderDown size={20} /> Monatsabschluss
          </h1>
          <p className="text-xs text-gray-500">
            Alle Unterlagen für den Steuerberater an einem Ort · als ZIP zum Ausdrucken
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select value={month} onChange={e => { setMonth(e.target.value); setNotice(null); }}
            className="border border-gray-200 rounded-lg px-3 py-1.5 text-xs font-semibold text-gray-700 bg-white">
            {months.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
          <button onClick={download} disabled={busy === 'zip'}
            className="inline-flex items-center gap-1.5 bg-[#1B5E20] hover:bg-[#2E7D32] disabled:opacity-50 text-white rounded-lg px-3 py-1.5 text-xs font-semibold">
            {busy === 'zip' ? <Loader2 size={13} className="animate-spin" /> : <FolderDown size={13} />}
            ZIP herunterladen
          </button>
          <button onClick={checkOut} disabled={busy === 'checkout'}
            title="Der ganze Monat als eine PDF, in der Reihenfolge unter Sequencing"
            className="inline-flex items-center gap-1.5 bg-gray-900 hover:bg-gray-700 disabled:opacity-50 text-white rounded-lg px-3 py-1.5 text-xs font-semibold">
            {busy === 'checkout' ? <Loader2 size={13} className="animate-spin" /> : <Printer size={13} />}
            Check Out
          </button>
          <button onClick={showSequence} disabled={busy === 'sequence'}
            title="Reihenfolge der Abschnitte in der Check-Out-PDF ändern"
            className="inline-flex items-center gap-1.5 border border-gray-200 bg-white hover:bg-gray-50 disabled:opacity-50 text-gray-800 rounded-lg px-3 py-1.5 text-xs font-semibold">
            {busy === 'sequence' ? <Loader2 size={13} className="animate-spin" /> : <ListOrdered size={13} />}
            Sequencing
          </button>
        </div>
      </div>
      {checkout && (
        <div className="mb-3 px-3 py-2 rounded-lg bg-gray-50 border border-gray-200 text-xs text-gray-700 tabular-nums">{checkout}</div>
      )}

      {notice && (
        <div className="mb-3 px-3 py-2 rounded-lg bg-green-50 border border-green-200 text-xs text-green-800">{notice}</div>
      )}

      {error && (
        <div className="mb-3 px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{error}</div>
      )}

      {sequence && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-6"
          onClick={() => setSequence(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[520px] max-w-full max-h-[85vh] flex flex-col"
            onClick={e => e.stopPropagation()}>
            <div className="px-5 py-3 border-b border-gray-200 flex items-start justify-between">
              <div>
                <h2 className="text-sm font-bold text-gray-900">Sequencing</h2>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  In dieser Reihenfolge stehen die Abschnitte in der Check-Out-PDF. Änderungen werden sofort gespeichert und gelten für alle Monate.
                </p>
              </div>
              <button onClick={() => setSequence(null)}
                className="text-gray-400 hover:text-gray-700 text-lg leading-none px-2">✕</button>
            </div>
            <div className="overflow-auto px-5 py-2">
              <table className="w-full text-xs text-gray-800">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wide text-gray-500 border-b border-gray-200">
                    <th className="py-1.5 w-7 text-right font-semibold">#</th>
                    <th className="py-1.5 pl-3 text-left font-semibold">Abschnitt</th>
                    <th className="py-1.5 pr-3 text-right font-semibold whitespace-nowrap">Dateien {monthLabel(month)}</th>
                    <th className="py-1.5 w-14" />
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-b border-gray-100 text-gray-500">
                    <td className="py-1.5 text-right tabular-nums">1</td>
                    <td className="py-1.5 pl-3">Inhalt / Checkliste</td>
                    <td />
                    <td className="py-1.5 text-center text-[10px]">fest</td>
                  </tr>
                  {sequence.map((key, i) => {
                    const count = key === 'kontoauszug'
                      ? items.filter(x => x.key === key || x.key === 'eingangsrechnungen').reduce((s, x) => s + x.count, 0)
                      : items.find(x => x.key === key)?.count ?? 0;
                    return (
                      <tr key={key} className="border-b border-gray-100 last:border-0">
                        <td className="py-1.5 text-right text-gray-400 tabular-nums">{i + 2}</td>
                        <td className="py-1.5 pl-3 font-medium">
                          {key === 'kontoauszug' ? 'Kontoauszug + Rechnungen' : items.find(x => x.key === key)?.label ?? key}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-gray-500 tabular-nums">{count || '—'}</td>
                        <td className="py-1 text-center whitespace-nowrap">
                          <button onClick={() => moveSection(i, -1)} disabled={i === 0} aria-label="Nach oben"
                            className="p-1 rounded hover:bg-gray-100 disabled:opacity-25 disabled:hover:bg-transparent">
                            <ChevronUp size={14} />
                          </button>
                          <button onClick={() => moveSection(i, 1)} disabled={i === sequence.length - 1} aria-label="Nach unten"
                            className="p-1 rounded hover:bg-gray-100 disabled:opacity-25 disabled:hover:bg-transparent">
                            <ChevronDown size={14} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {showGaps && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-6"
          onClick={() => setShowGaps(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[980px] max-w-full max-h-[85vh] flex flex-col"
            onClick={e => e.stopPropagation()}>
            <div className="px-5 py-3 border-b border-gray-200 flex items-start justify-between">
              <div>
                <h2 className="text-sm font-bold text-gray-900">
                  {showGaps.gaps.length} Zahlungen ohne Rechnung · {monthLabel(month)}
                </h2>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Diese Buchungen stehen im Kontoauszug, es liegt aber keine Rechnung dazu vor —
                  zusammen {showGaps.gapTotal.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €.
                  Lohn, Krankenkassen, Finanzamt und Darlehen sind nicht aufgeführt: dafür gibt es keine Rechnung.
                </p>
              </div>
              <button onClick={() => setShowGaps(null)}
                className="text-gray-400 hover:text-gray-700 text-lg leading-none px-2">✕</button>
            </div>
            <div className="flex-1 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-gray-50 border-b border-gray-200 text-[11px] text-gray-500">
                  <tr>
                    <th className="px-4 py-2 text-left font-semibold">Kontoauszug</th>
                    <th className="px-4 py-2 text-left font-semibold">Datum</th>
                    <th className="px-4 py-2 text-right font-semibold">Betrag</th>
                    <th className="px-4 py-2 text-left font-semibold">Empfänger / Verwendungszweck</th>
                  </tr>
                </thead>
                <tbody>
                  {showGaps.gaps.map(g => (
                    <tr key={g.id} className="border-b border-gray-100 hover:bg-gray-50/60">
                      <td className="px-4 py-1.5 font-mono text-[11px] text-gray-400 whitespace-nowrap">
                        {g.page ? `S${String(g.page).padStart(2, '0')}/${String(g.seq).padStart(3, '0')}` : '—'}
                      </td>
                      <td className="px-4 py-1.5 whitespace-nowrap text-gray-600">{g.date}</td>
                      <td className="px-4 py-1.5 text-right tabular-nums font-semibold text-gray-800 whitespace-nowrap">
                        {g.amount.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €
                      </td>
                      <td className="px-4 py-1.5">
                        <div className="font-medium text-gray-800">{g.counterparty}</div>
                        <div className="text-[11px] text-gray-500 truncate" title={g.description}>{g.description}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-5 py-2 border-t border-gray-100 bg-gray-50 text-[11px] text-gray-500">
              Die Liste steht auch im ZIP, in der Checkliste vorne.
            </div>
          </div>
        </div>
      )}

      {data && (
        <div className={'mb-3 px-3 py-2 rounded-lg border text-xs flex items-center gap-2 '
          + (data.summary.ready && data.summary.gaps === 0 ? 'bg-green-50 border-green-200 text-green-800'
                                : 'bg-amber-50 border-amber-200 text-amber-800')}>
          {data.summary.ready && data.summary.gaps === 0 ? <Check size={14} /> : <AlertTriangle size={14} />}
          {data.summary.ready && data.summary.gaps === 0
            ? <span><strong>{monthLabel(month)} ist vollständig</strong> · {data.summary.documents} Dokumente</span>
            : <span>
                {data.summary.missing.length > 0 && <strong>{data.summary.missing.length} Position(en) fehlen noch</strong>}
                {data.summary.missing.length > 0 && data.summary.gaps > 0 && ' · '}
                {data.summary.gaps > 0 && <strong>{data.summary.gaps} Zahlungen ohne Rechnung</strong>}
                {' · '}bisher {data.summary.documents} Dokumente
              </span>}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto border border-gray-200 rounded-xl bg-white">
        {isLoading ? (
          <div className="p-8 text-center text-sm text-gray-400">Lädt…</div>
        ) : (
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-gray-50 border-b border-gray-200">
              <tr className="text-left text-[11px] uppercase tracking-wider text-gray-500">
                <th className="px-4 py-2 font-semibold">Ordner</th>
                <th className="px-4 py-2 font-semibold">Unterlage</th>
                <th className="px-4 py-2 font-semibold text-right">Dateien</th>
                <th className="px-4 py-2 font-semibold">Status</th>
                <th className="px-4 py-2 font-semibold"></th>
              </tr>
            </thead>
            <tbody>
              {items.map(it => {
                /* Documents present is not the same as nothing missing: a
                   position can be full and still leave payments unexplained. */
                const gaps = it.gaps?.length ?? 0;
                const ok = it.count > 0 && gaps === 0 && !it.incomplete;
                return (
                  <tr key={it.key} className="border-b border-gray-100 hover:bg-gray-50/60">
                    <td className="px-4 py-2 font-mono text-[11px] text-gray-400 whitespace-nowrap">{it.folder}</td>
                    <td className="px-4 py-2">
                      <div className="font-semibold text-gray-800">{it.label}</div>
                      <div className="text-[11px] text-gray-500">{it.note}</div>
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums font-semibold text-gray-700">
                      {it.count || <span className="text-gray-300">—</span>}
                      {it.detail && <div className="text-[10px] font-normal text-gray-400">{it.detail}</div>}
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap">
                      {ok ? (
                        <span className="inline-flex items-center gap-1 text-green-700"><Check size={12} /> vollständig</span>
                      ) : gaps > 0 ? (
                        <button onClick={() => setShowGaps(it)}
                          className="inline-flex items-center gap-1 text-amber-700 font-semibold hover:underline cursor-pointer"
                          title="Zeigen, welche Zahlungen keine Rechnung haben">
                          <AlertTriangle size={12} /> {gaps} Rechnung{gaps === 1 ? '' : 'en'} fehlen
                        </button>
                      ) : it.count > 0 && it.incomplete ? (
                        <span className="inline-flex items-center gap-1 text-amber-700 font-semibold" title={it.incomplete}>
                          <AlertTriangle size={12} /> teilweise
                        </span>
                      ) : it.required ? (
                        <span className="inline-flex items-center gap-1 text-amber-700"><AlertTriangle size={12} /> fehlt</span>
                      ) : (
                        <span className="text-gray-400">optional</span>
                      )}
                      {gaps > 0 && (
                        <div className="text-[10px] text-amber-700">
                          {it.gapTotal.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €
                        </div>
                      )}
                      {it.count > 0 && it.incomplete && (
                        <div className="text-[10px] text-amber-700 whitespace-normal max-w-[220px]">{it.incomplete}</div>
                      )}
                      {it.missingFiles > 0 && (
                        <div className="text-[10px] text-amber-700">{it.missingFiles} ohne PDF</div>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right whitespace-nowrap">
                      {it.source === 'uploaded' ? (
                        <>
                          <input type="file" className="hidden"
                            accept={it.multi ? '.pdf,.zip' : '.pdf,.zip,.jpg,.jpeg,.png,.csv'}
                            multiple={!!it.multi}
                            ref={el => { inputs.current[it.key] = el; }}
                            onChange={e => {
                              const files = Array.from(e.target.files ?? []); e.target.value = '';
                              if (!files.length) return;
                              if (it.multi) void uploadMany(it.key, files);
                              else upload(it.key, files[0]);
                            }} />
                          <button onClick={() => inputs.current[it.key]?.click()} disabled={busy === it.key}
                            className="inline-flex items-center gap-1 border border-gray-200 hover:bg-gray-50 disabled:opacity-50 rounded-lg px-2 py-1 text-[11px] font-semibold text-gray-600">
                            {busy === it.key ? <Loader2 size={11} className="animate-spin" /> : <Upload size={11} />}
                            {busy === it.key && progress ? progress
                              : it.multi ? (it.count > 0 ? 'weitere hinzufügen' : 'hochladen')
                              : (ok ? 'ersetzen' : 'hochladen')}
                          </button>
                          {it.count > 0 && (
                            <button onClick={() => { if (it.count > 1 && !window.confirm(`Alle ${it.count} Dateien dieser Position entfernen?`)) return; void remove(it.key); }} title="Entfernen"
                              className="ml-1 p-1 text-gray-300 hover:text-red-600"><Trash2 size={12} /></button>
                          )}
                        </>
                      ) : (
                        <span className="text-[11px] text-gray-400">automatisch</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="px-4 py-2 mt-2 text-[11px] text-gray-500">
        Die mit <em>automatisch</em> gekennzeichneten Positionen werden aus dem System gesammelt:
        Eingangsrechnungen nach Rechnungsdatum, Ausgangsrechnungen auf Abgrenzungsbasis — Rechnungsdatum im
        Monat, auch unbezahlt, zuzüglich älterer Rechnungen mit Zahlungseingang in diesem Monat. Die übrigen
        kommen nur als PDF und werden hier hochgeladen. Das ZIP enthält je Position einen nummerierten Ordner
        in Druckreihenfolge und vorne eine Checkliste, die festhält, was enthalten ist und was fehlt.
        {' '}Die Rechnungen sind nach dem Kontoauszug benannt — <code>S03_029_…</code> heißt Seite 3,
        Buchung 29 — und lassen sich so der Reihe nach hinter die jeweilige Seite heften, ohne zu suchen.
        Dafür muss der Kontoauszug hochgeladen sein. Rechnungen ohne Zahlung in diesem Monat stehen unter
        <code> ZZ_ohne_Zahlung_im_Monat_</code> am Ende.
      </div>
    </div>
  );
}
