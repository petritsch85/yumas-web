'use client';

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase-browser';
import {
  Upload, FileCheck, AlertCircle, Loader2,
  CheckCircle2, Clock, Banknote, Trash2,
  ChevronDown, Eye, EyeOff, X, Save, Pencil, Download, BookOpen, Send, FileText,
  FilePlus, Plus, FileDown, Camera, FileUp, ReceiptText, Check, ClipboardList,
} from 'lucide-react';
import type { BillData, LineItem } from '@/components/bills/BillDocument';
import { splitAdHocNet, EVENT_EFFECTIVE_RATE, type AdHocVat, netFromGross } from '@/lib/event-vat';
import { paidPerRate, tillPaidTotals, type TillPaid } from '@/lib/till-paid';
import { appendReceipts, firstPages, type ReceiptFile } from '@/lib/till-paid-pdf';
import { useT } from '@/lib/i18n';

// ── Types ─────────────────────────────────────────────────────────────────────

type Extracted = {
  customer_name:    string;
  customer_address: string | null;
  invoice_number:   string | null;
  invoice_date:     string | null;
  event_date:       string | null;
  issuing_location: string | null;
  shift_type:       'lunch' | 'dinner' | null;
  net_food:         number;
  net_drinks:       number;
  net_total:        number;
  vat_7:            number;
  vat_19:           number;
  gross_total:      number;
  tips:             number;
  total_payable:    number;
};

type QueueItem = {
  id:          string;
  fileName:    string;
  storagePath: string;
  status:      'uploading' | 'waiting' | 'extracting' | 'done' | 'error';
  data?:       Extracted;
  error?:      string;
  saved?:      boolean;
};

type OutgoingBill = {
  id:               string;
  created_at:       string;
  invoice_number:   string | null;
  invoice_date:     string | null;
  event_date:       string | null;
  customer_name:    string;
  customer_address: string | null;
  issuing_location: string | null;
  shift_type:       'lunch' | 'dinner' | null;
  net_food:         number;
  net_drinks:       number;
  net_total:        number;
  vat_7:            number;
  vat_19:           number;
  gross_total:      number;
  tips:             number;
  total_payable:    number;
  status:           'pending' | 'paid' | 'cancelled';
  /**
   * Settled through the till, so the amount is already in a Z-report. The bill
   * and its PDF stay exactly as they are; only the P&L's Bills row skips it,
   * which would otherwise count the same evening twice.
   */
  paid_in_store?:   boolean;
  file_path:        string | null;
  /** Full BillData used to render the stored PDF. Null on bills created before
   *  the column existed — those cannot be regenerated. */
  bill_data?:       BillData | null;
};

type Customer = {
  id:             string;
  company_name:   string;
  extra_line:     string | null;
  contact_name:   string | null;
  street:         string | null;
  postcode:       string | null;
  city:           string | null;
  po_number:      string | null;
  att:            string | null;
  leist_street:   string | null;
  leist_postcode: string | null;
  leist_city:     string | null;
  updated_at:     string;
};

// ── Constants ─────────────────────────────────────────────────────────────────

const LOCATIONS = ['Westend', 'Eschborn', 'Taunus', 'Other', 'Catering'];

const isItemReady = (item: { status: string; saved?: boolean; data?: Extracted }) =>
  item.status === 'done' && !item.saved &&
  !!item.data?.issuing_location && !!item.data?.shift_type;

const STATUS_STYLES: Record<string, string> = {
  pending:   'bg-amber-50 text-amber-700 border-amber-200',
  paid:      'bg-green-50 text-green-700 border-green-200',
  cancelled: 'bg-red-50 text-red-700 border-red-200',
};

const DEFAULT_INTRO_MONTHLY = 'Wir bedanken uns für Ihren Auftrag und stellen Ihnen für die Bestellungen wie folgt eine Rechnung:';
const makeStornoIntro = (originalRef: string, originalDate: string) =>
  `hiermit stornieren wir die Rechnung mit der Nummer ${originalRef} vom ${originalDate} mit folgenden Positionen:`;
const makeIntroDinner = (eventDate: string, location?: string, kind: 'invoice' | 'bewirtung' = 'invoice') => {
  const locPart = location && location !== 'Catering' ? ` im Yumas ${location}` : '';
  // A Bewirtungsbeleg is raised for a delivery order, so the guest did not visit.
  const what    = kind === 'bewirtung' ? 'Ihre Bestellung' : 'Ihren Besuch';
  return eventDate
    ? `Wir bedanken uns für Ihren Auftrag und stellen Ihnen für ${what} am ${eventDate}${locPart} wie folgt eine Rechnung:`
    : `Wir bedanken uns für Ihren Auftrag und stellen Ihnen für ${what}${locPart} wie folgt eine Rechnung:`;
};
const makeIntroCatering = (eventDate: string) =>
  eventDate
    ? `Wir bedanken uns für Ihren Auftrag und stellen Ihnen für das Event am ${eventDate} wie folgt eine Rechnung:`
    : `Wir bedanken uns für Ihren Auftrag und stellen Ihnen für das Event wie folgt eine Rechnung:`;

// ── Helpers ───────────────────────────────────────────────────────────────────

const fmt = (n: number) =>
  new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(n);

/** Round money to cents — the form drivers are floats and would otherwise store 1379.8799999999. */
const round2 = (n: number) => Math.round(n * 100) / 100;

/** ISO yyyy-mm-dd -> dd.mm.yyyy, the format BillData uses. */
const toDeDate = (iso: string) => {
  const [y, m, d] = iso.split('-');
  return d ? `${d}.${m}.${y}` : iso;
};

const fmtDate = (d: string | null) =>
  d ? new Date(d + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';

/**
 * Public URL of a bill's stored PDF.
 *
 * A regenerated bill keeps the same storage path, so the CDN and the browser
 * would otherwise keep serving the pre-edit file. Appending the rebuild
 * timestamp gives the corrected document a distinct URL.
 */
const billPdfUrl = (bill: OutgoingBill) => {
  const base = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/bills/${bill.file_path}`;
  const v    = bill.bill_data?.regeneratedAt;
  return v ? `${base}?v=${encodeURIComponent(v)}` : base;
};

/**
 * View and save without leaving the table.
 *
 * The PDF sits on the storage domain, not the app's. A plain link to it obeys
 * neither target="_blank" in the installed app nor `download` — browsers ignore
 * that attribute across domains — so both ended up replacing the table. The
 * file is fetched instead and handed over as a local copy: opened in a window
 * of its own, or saved under the invoice number.
 */
const fetchBillPdf = async (bill: OutgoingBill) => {
  const res = await fetch(billPdfUrl(bill), { cache: 'no-store' });
  if (!res.ok) throw new Error(`PDF could not be loaded (HTTP ${res.status})`);
  return URL.createObjectURL(await res.blob());
};
const viewBillPdf = async (bill: OutgoingBill) => {
  /* Opened before the fetch, while the click still counts — a window opened
     after waiting is taken for a pop-up and blocked. */
  const win = window.open('', '_blank');
  try {
    const url = await fetchBillPdf(bill);
    if (win) win.location.href = url; else window.open(url, '_blank');
  } catch (e) {
    win?.close();
    alert(e instanceof Error ? e.message : 'PDF could not be loaded');
  }
};
/**
 * "162-26 Deutsche Boerse": the invoice number and the recipient, umlauts
 * spelled out and the legal form dropped, as a file name should read.
 */
const billFileName = (bill: OutgoingBill) => {
  const name = String(bill.customer_name ?? '')
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
    .replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue').replace(/ß/g, 'ss')
    .replace(/\b(gmbh\s*&\s*co\.?\s*kg|gmbh|mbh|ag|se|kg|kgaa|ug|e\.\s?v\.|e\.\s?k\.|ohg|gbr|ltd\.?|inc\.?|bv|b\.v\.)(?=\s|$|,)/gi, '')
    .replace(/[\\/:*?"<>|,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `${[bill.invoice_number ?? '', name].filter(Boolean).join(' ')}.pdf`;
};

type SavePicker = (o: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) =>
  Promise<{ createWritable: () => Promise<{ write: (b: Blob) => Promise<void>; close: () => Promise<void> }> }>;

/**
 * Save asks where to put the file and does nothing else — viewing is the eye's
 * job. The browser's own Save dialog is used where there is one (Chrome, Edge);
 * elsewhere the file goes to the downloads folder under the same name.
 */
const downloadBillPdf = async (bill: OutgoingBill) => {
  const suggestedName = billFileName(bill);
  const picker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  try {
    if (picker) {
      /* The dialog first, while the click still counts; the file after. */
      let handle;
      try {
        handle = await picker({ suggestedName, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] });
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return; // cancelled
        throw e;
      }
      const res = await fetch(billPdfUrl(bill), { cache: 'no-store' });
      if (!res.ok) throw new Error(`PDF could not be loaded (HTTP ${res.status})`);
      const out = await handle.createWritable();
      await out.write(await res.blob());
      await out.close();
      return;
    }
    const url = await fetchBillPdf(bill);
    const a = document.createElement('a');
    a.href = url;
    a.download = suggestedName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (e) {
    alert(e instanceof Error ? e.message : 'PDF could not be saved');
  }
};

const today = () => {
  const d = new Date();
  return `${String(d.getDate()).padStart(2,'0')}.${String(d.getMonth()+1).padStart(2,'0')}.${d.getFullYear()}`;
};

function uid() { return Math.random().toString(36).slice(2); }

// ── Page ──────────────────────────────────────────────────────────────────────

export default function OutgoingBillsPage() {
  const queryClient      = useQueryClient();
  const fileInputRef       = useRef<HTMLInputElement>(null);
  const receiptInputRef    = useRef<HTMLInputElement>(null);
  const orderbirdInputRef  = useRef<HTMLInputElement>(null);
  const { t } = useT();

  // ── Permission check ─────────────────────────────────────────────────────
  const { data: myProfile } = useQuery({
    queryKey: ['my-profile'],
    queryFn: async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return null;
      const { data } = await supabase.from('profiles').select('role, permissions').eq('id', user.id).single();
      return data as { role: string; permissions: Record<string, boolean> } | null;
    },
  });
  const isAdmin       = myProfile?.role === 'admin';
  const canViewAll    = isAdmin || !!myProfile?.permissions?.bills;
  const canCreate     = isAdmin || !!myProfile?.permissions?.bills || !!myProfile?.permissions?.bills_create;

  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [tab, setTab]               = useState<'bills' | 'upload' | 'create'>('bills');
  const [isDragging, setIsDragging] = useState(false);
  const [queue, setQueue]           = useState<QueueItem[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [savingAll, setSavingAll]   = useState(false);

  const [filterStatus,   setFilterStatus]   = useState('all');
  const [filterLocation, setFilterLocation] = useState('all');
  const [filterMonth,    setFilterMonth]    = useState('all');

  // Inline edit
  const [editingId,  setEditingId]  = useState<string | null>(null);
  const [editDraft,  setEditDraft]  = useState<Partial<OutgoingBill> | null>(null);
  /** Recipient block for the bill being edited — only populated when the bill has
   *  stored bill_data, i.e. when its PDF can actually be regenerated. */
  type RecipientDraft = { company: string; extra: string; contact: string; street: string; postcode: string; city: string; po: string; att: string };
  const [editRecipient, setEditRecipient] = useState<RecipientDraft | null>(null);
  const [regenerating,  setRegenerating]  = useState(false);

  /**
   * The amount DRIVERS as they exist on the PDF. Netto, MwSt and the totals are
   * derived from these, exactly as BillDocument derives them — so the form
   * cannot produce a bill whose own figures disagree.
   */
  type AdHocDraft    = { description: string; amountNetto: string; vat: AdHocVat };
  type CateringDraft = { description: string; amount: string };
  type LineItemDraft = { qty: string; item: string; unitPrice: string };

  /** Which set of figures this bill is actually built from. */
  type BillMode = 'dinner' | 'adhoc' | 'catering' | 'monthly';

  type AmountsDraft = {
    mode: BillMode;
    // dinner
    essenBrutto: string; getraenkeBrutto: string;
    mwstEssenPct: string; mwstGetraenkePct: string;
    trinkgeld: string; compactTotals: boolean;
    // ad hoc / catering / monthly — the individual rows printed on the bill
    adHocLines: AdHocDraft[];
    cateringDescription: string;
    cateringLines: CateringDraft[];
    cateringNetto: string;
    lineItems: LineItemDraft[];
  };
  const [editAmounts, setEditAmounts] = useState<AmountsDraft | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // ── Create Bill state ─────────────────────────────────────────────────────

  const [billType,          setBillType]          = useState<'monthly' | 'dinner' | 'storno'>('dinner');
  const [invoiceNumber,     setInvoiceNumber]     = useState('');
  const [billDate,          setBillDate]          = useState(today());
  const [billEventDate,     setBillEventDate]     = useState('');
  const [billIssuingLoc,    setBillIssuingLoc]    = useState('');
  const [company,           setCompany]           = useState('');
  const [extra,             setExtra]             = useState('');
  const [contactName,       setContactName]       = useState('');
  const [street,            setStreet]            = useState('');
  const [postcode,          setPostcode]          = useState('');
  const [city,              setCity]              = useState('');
  const [poNumber,          setPoNumber]          = useState('');
  const [att,               setAtt]               = useState('');
  const [showLeist,         setShowLeist]         = useState(false);
  const [leistStreet,       setLeistStreet]       = useState('');
  const [leistPostcode,     setLeistPostcode]     = useState('');
  const [leistCity,         setLeistCity]         = useState('');
  const [introText,         setIntroText]         = useState(makeIntroDinner(''));
  const [inputMode,         setInputMode]         = useState<'brutto' | 'netto' | 'pauschale' | 'catering' | 'adhoc'>('brutto');
  /** 'bewirtung' = Bewirtungsbeleg: own BB sequence, gross positions, already paid. */
  const [docKind,           setDocKind]           = useState<'invoice' | 'bewirtung'>('invoice');
  /* Ad hoc positions can be typed gross or net. A Bewirtungsbeleg copies a
     receipt that is priced gross, so it starts on Brutto; an invoice on Netto.
     Either way the bill is stored in net terms. */
  const [adHocGross,        setAdHocGross]        = useState(false);
  useEffect(() => { setAdHocGross(docKind === 'bewirtung'); }, [docKind]);

  /* Checking which of our own invoices the bank already paid. The matching
     happens on the server, where the cash flows are; this holds what it found
     and which of those a person has agreed to. */
  type PaymentMatch = {
    billId: string; invoiceNumber: string | null; customerName: string;
    invoiceDate: string | null; amount: number;
    txId: string; txDate: string; txCounterparty: string; txDescription: string;
    daysAfter: number; reasons: string[]; confident: boolean; paidAmount?: number;
    alreadyPaid: boolean;
  };
  const [payChecking, setPayChecking] = useState(false);
  const [payMatches,  setPayMatches]  = useState<PaymentMatch[] | null>(null);
  const [paySel,      setPaySel]      = useState<Set<string>>(new Set());
  const [payApplying, setPayApplying] = useState(false);
  const [payError,    setPayError]    = useState<string | null>(null);

  const checkPayments = useCallback(async () => {
    setPayChecking(true); setPayError(null);
    try {
      const res = await fetch('/api/outgoing-bills/check-payments');
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? 'The check failed.');
      const found = (json.matches ?? []) as PaymentMatch[];
      setPayMatches(found);
      setPaySel(new Set(found.filter(m => m.confident).map(m => m.billId)));
    } catch (e) {
      setPayError(e instanceof Error ? e.message : 'The check failed.');
      setPayMatches([]);
    } finally {
      setPayChecking(false);
    }
  }, []);

  const applyPayments = useCallback(async () => {
    if (!payMatches) return;
    const pairs = payMatches.filter(m => paySel.has(m.billId)).map(m => ({ billId: m.billId, txId: m.txId }));
    if (pairs.length === 0) return;
    setPayApplying(true); setPayError(null);
    try {
      const res = await fetch('/api/outgoing-bills/check-payments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairs }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? 'Nothing was changed.');
      queryClient.invalidateQueries({ queryKey: ['outgoing-bills'] });
      queryClient.invalidateQueries({ queryKey: ['cashflow-tx'] });
      setPayMatches(null); setPaySel(new Set());
    } catch (e) {
      setPayError(e instanceof Error ? e.message : 'Nothing was changed.');
    } finally {
      setPayApplying(false);
    }
  }, [payMatches, paySel, queryClient]);
  /** Which run the list is showing. The two never share a total. */
  const [listKind,          setListKind]          = useState<'invoice' | 'bewirtung'>('invoice');
  const [pauschaleTotal,    setPauschaleTotal]    = useState('');
  const [pauschaleIsNetto,  setPauschaleIsNetto]  = useState(false);
  const [essenBrutto,       setEssenBrutto]       = useState('');
  const [getraenkeBrutto,   setGetraenkeBrutto]   = useState('');
  const [essenNettoInput,   setEssenNettoInput]   = useState('');
  const [getraenkeNettoInput, setGetraenkeNettoInput] = useState('');
  const [mwstEssen,         setMwstEssen]         = useState('7');
  const [mwstGetraenke,     setMwstGetraenke]     = useState('19');
  const [trinkgeld,         setTrinkgeld]         = useState('');
  /** Hide the Essen/Getränke split rows — show only the Gesamt lines on the bill. */
  const [compactTotals,     setCompactTotals]     = useState(false);
  const [cateringLines,     setCateringLines]     = useState<{ id: string; description: string; amount: string }[]>([{ id: uid(), description: '', amount: '' }]);
  const [adHocLines,        setAdHocLines]        = useState<{ id: string; description: string; amount: string; vat: AdHocVat }[]>([{ id: uid(), description: '', amount: '', vat: 7 }]);
  const [cateringDesc,      setCateringDesc]      = useState('');
  const [lineItems,             setLineItems]             = useState<LineItem[]>([{ qty: 1, item: '', unitPrice: 0 }]);
  const [generating,            setGenerating]            = useState(false);
  const [invoiceNumberLocked,   setInvoiceNumberLocked]   = useState(true);
  // Send modal
  const [sendModal,        setSendModal]        = useState(false);
  const [pendingBlob,      setPendingBlob]      = useState<Blob | null>(null);
  const [pendingPdfUrl,    setPendingPdfUrl]    = useState<string | null>(null);
  const [sendEmail,        setSendEmail]        = useState('');
  const [sending,          setSending]          = useState(false);
  const [approving,        setApproving]        = useState(false);
  const [sendError,        setSendError]        = useState<string | null>(null);
  const [extractingReceipt,     setExtractingReceipt]     = useState(false);
  const [extractingOrderbird,   setExtractingOrderbird]   = useState(false);
  const [receiptSuccess,        setReceiptSuccess]        = useState(false);
  const [receiptDataUrl,        setReceiptDataUrl]        = useState<string | null>(null);
  const [includeReceipt,        setIncludeReceipt]        = useState(false);
  const [receiptLineItems,      setReceiptLineItems]      = useState<{ name: string; qty: number; total: number; taxCode: 'A' | 'B' }[]>([]);
  const [valueDetailsOpen,      setValueDetailsOpen]      = useState(false);

  // Storno (cancellation) invoice state
  const [stornoModal,      setStornoModal]      = useState(false);
  const [stornoSearch,     setStornoSearch]     = useState('');
  const [stornoSourceBill, setStornoSourceBill] = useState<OutgoingBill | null>(null);

  type ReceiptItem = { name: string; qty: number; total: number; taxCode: 'A' | 'B' };

  /** Pushes the lines' sums into the form, so an edit is never lost on save. */
  const applyReceiptLines = (next: ReceiptItem[]) => {
    const r2 = (n: number) => Math.round(n * 100) / 100;
    setEssenBrutto(String(r2(next.reduce((s, i) => i.taxCode === 'B' ? s + i.total : s, 0))));
    setGetraenkeBrutto(String(r2(next.reduce((s, i) => i.taxCode === 'A' ? s + i.total : s, 0))));
    return next;
  };

  const moveReceiptItem = useCallback((idx: number, to: 'A' | 'B') => {
    setReceiptLineItems(prev => applyReceiptLines(prev.map((item, i) => i === idx ? { ...item, taxCode: to } : item)));
  }, []);

  /**
   * Corrects one line the reader got wrong.
   *
   * A quantity change re-prices the line from its unit price: the reader
   * turning "2x Corona 11,00" into 7x with a total of 38,50 is a misread
   * count, and 38,50 / 7 is still the right price for one. A total typed in
   * directly is taken as it stands.
   */
  const updateReceiptItem = useCallback((idx: number, patch: Partial<ReceiptItem>) => {
    setReceiptLineItems(prev => applyReceiptLines(prev.map((item, i) => {
      if (i !== idx) return item;
      if (patch.qty !== undefined && patch.total === undefined && item.qty > 0 && patch.qty >= 0) {
        const unit = item.total / item.qty;
        return { ...item, qty: patch.qty, total: Math.round(unit * patch.qty * 100) / 100 };
      }
      return { ...item, ...patch };
    })));
  }, []);

  const removeReceiptItem = useCallback((idx: number) => {
    setReceiptLineItems(prev => applyReceiptLines(prev.filter((_, i) => i !== idx)));
  }, []);

  const addReceiptItem = useCallback((taxCode: 'A' | 'B') => {
    setReceiptLineItems(prev => applyReceiptLines([...prev, { name: '', qty: 1, total: 0, taxCode }]));
  }, []);

  // Customer CRM search
  const [customerQuery,       setCustomerQuery]       = useState('');
  const [customerSuggestions, setCustomerSuggestions] = useState<Customer[]>([]);
  const [showSuggestions,     setShowSuggestions]     = useState(false);
  const crmRef = useRef<HTMLDivElement>(null);

  // Anzahlung (deposit) picker
  const [anzahlungBillId,       setAnzahlungBillId]       = useState<string | null>(null);
  const [anzahlungSearch,       setAnzahlungSearch]       = useState('');
  const [showAnzahlungPicker,   setShowAnzahlungPicker]   = useState(false);
  const anzahlungPickerRef = useRef<HTMLDivElement>(null);

  // Till receipts of the same evening: paid already, so taken off the bill
  const [tillReceipts,   setTillReceipts]   = useState<{ id: string; ref: string; date: string; b7: string; b19: string; file?: ReceiptFile }[]>([]);
  const [readingTill,    setReadingTill]    = useState(false);
  const [tillNote,       setTillNote]       = useState<string | null>(null);
  const tillInputRef = useRef<HTMLInputElement>(null);

  // Ermässigung (discount)
  const [ermaessigung,          setErmaessigung]          = useState('');
  const [focusedErmaessigung,   setFocusedErmaessigung]   = useState(false);

  // Client Registry modal
  const [registryOpen,      setRegistryOpen]      = useState(false);
  const [registryCustomers, setRegistryCustomers] = useState<Customer[]>([]);
  const [registrySearch,    setRegistrySearch]    = useState('');
  const [registryLoading,   setRegistryLoading]   = useState(false);

  const openRegistry = async () => {
    setRegistryOpen(true);
    setRegistryLoading(true);
    try {
      const res = await fetch('/api/customers/all');
      if (res.ok) setRegistryCustomers(await res.json());
    } finally {
      setRegistryLoading(false);
    }
  };

  const deleteCustomer = async (id: string) => {
    await fetch(`/api/customers/${id}`, { method: 'DELETE' });
    setRegistryCustomers(prev => prev.filter(c => c.id !== id));
  };

  const filteredRegistry = registrySearch.trim().length > 0
    ? registryCustomers.filter(c => c.company_name.toLowerCase().includes(registrySearch.toLowerCase()))
    : registryCustomers;

  // Force create-only users to the Create Bill tab
  useEffect(() => {
    if (myProfile && !canViewAll && tab !== 'create') setTab('create');
  }, [myProfile, canViewAll, tab]);

  // Auto-update intro text when event date, location or bill type changes
  useEffect(() => {
    if (billType === 'dinner') {
      if (billIssuingLoc === 'Catering') {
        setIntroText(makeIntroCatering(billEventDate));
      } else {
        setIntroText(makeIntroDinner(billEventDate, billIssuingLoc || undefined, docKind));
      }
    } else if (billType === 'monthly') {
      setIntroText(DEFAULT_INTRO_MONTHLY);
    }
    // storno: introText is set by applyStornoBill, not overridden here
  }, [billType, billEventDate, billIssuingLoc, docKind]);

  // Debounced CRM search
  useEffect(() => {
    if (customerQuery.length < 2) { setCustomerSuggestions([]); return; }
    const timer = setTimeout(async () => {
      const res  = await fetch(`/api/customers?q=${encodeURIComponent(customerQuery)}`);
      const data = await res.json();
      setCustomerSuggestions(Array.isArray(data) ? data : []);
      setShowSuggestions(true);
    }, 250);
    return () => clearTimeout(timer);
  }, [customerQuery]);

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (crmRef.current && !crmRef.current.contains(e.target as Node)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // Close Anzahlung picker on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (anzahlungPickerRef.current && !anzahlungPickerRef.current.contains(e.target as Node)) {
        setShowAnzahlungPicker(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const applyCustomer = (c: Customer) => {
    setCompany(c.company_name);
    setExtra(c.extra_line ?? '');
    setContactName(c.contact_name ?? '');
    setStreet(c.street ?? '');
    setPostcode(c.postcode ?? '');
    setCity(c.city ?? '');
    setPoNumber(c.po_number ?? '');
    setAtt(c.att ?? '');
    setLeistStreet(c.leist_street ?? '');
    setLeistPostcode(c.leist_postcode ?? '');
    setLeistCity(c.leist_city ?? '');
    setShowLeist(!!(c.extra_line || c.leist_street || c.leist_postcode || c.leist_city));
    setCustomerQuery('');
    setShowSuggestions(false);
  };

  const saveCustomerSilently = async () => {
    if (!company.trim()) return;
    try {
      await fetch('/api/customers', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          company_name:   company,
          extra_line:     extra         || null,
          contact_name:   contactName   || null,
          street:         street        || null,
          postcode:       postcode      || null,
          city:           city          || null,
          po_number:      poNumber      || null,
          att:            att           || null,
          leist_street:   leistStreet   || null,
          leist_postcode: leistPostcode || null,
          leist_city:     leistCity     || null,
        }),
      });
    } catch { /* silent */ }
  };

  const handleBillTypeChange = (t: 'monthly' | 'dinner' | 'storno') => {
    if (t !== 'storno') setStornoSourceBill(null);
    setBillType(t);
  };

  const applyStornoBill = (source: OutgoingBill) => {
    setCompany(source.customer_name);
    const addrParts = (source.customer_address ?? '').split(', ');
    if (addrParts.length >= 3) {
      setStreet(addrParts[0]);
      setPostcode(addrParts[1]);
      setCity(addrParts.slice(2).join(', '));
    } else if (addrParts.length === 2) {
      setStreet(addrParts[0]);
      const sp = addrParts[1].split(' ');
      setPostcode(sp[0] ?? '');
      setCity(sp.slice(1).join(' '));
    } else {
      setStreet(source.customer_address ?? '');
    }
    setBillIssuingLoc(source.issuing_location ?? '');
    setBillEventDate(source.event_date ? source.event_date.split('-').reverse().join('.') : '');
    setInputMode('brutto');
    /* The row holds what was left after the till; the Storno repeats the bill in full. */
    const till = source.bill_data?.tillPaid ?? [];
    const tp = tillPaidTotals(till);
    setEssenBrutto(String(round2(source.net_food + source.vat_7 + tp.net7 + tp.vat7)));
    setGetraenkeBrutto(String(round2(source.net_drinks + source.vat_19 + tp.net19 + tp.vat19)));
    setTillReceipts(till.map(r => ({ id: uid(), ref: r.ref ?? '', date: r.date ?? '', b7: String(r.brutto7), b19: String(r.brutto19) })));
    setTrinkgeld(source.tips > 0 ? String(source.tips) : '');
    const origDate = source.invoice_date ? source.invoice_date.split('-').reverse().join('.') : '';
    setIntroText(makeStornoIntro(source.invoice_number ?? '', origDate));
    setStornoSourceBill(source);
    setStornoModal(false);
    setBillType('storno');
  };

  const addLineItem = () =>
    setLineItems((prev) => [...prev, { qty: 1, item: '', unitPrice: 0 }]);

  const updateLineItem = (i: number, field: keyof LineItem, value: string) => {
    setLineItems((prev) =>
      prev.map((row, idx) =>
        idx === i ? { ...row, [field]: field === 'item' ? value : parseFloat(value) || 0 } : row
      )
    );
  };

  const removeLineItem = (i: number) =>
    setLineItems((prev) => prev.filter((_, idx) => idx !== i));

  // Catering totals (always 7% VAT on sum of lines)
  const cateringNettoN  = cateringLines.reduce((sum, l) => sum + (parseFloat(l.amount) || 0), 0);
  const cateringBruttoN = cateringNettoN * 1.07;
  const cateringMwstN   = cateringBruttoN - cateringNettoN;

  // Ad Hoc totals (per-line VAT)
  // An event Pauschale line splits 70/30 across the two rates — see lib/event-vat.
  /* A Bewirtungsbeleg reproduces a receipt that is already priced gross, so the
     figure typed in is the gross one and the net is derived. Everything
     downstream — MwSt, totals, the stored bill — stays in net terms. */
  const adHocNet = useCallback((l: { amount: string; vat: AdHocVat }) => {
    const v = parseFloat(l.amount) || 0;
    if (adHocGross) return netFromGross(v, l.vat);
    /* A line typed as the till receipt's net (785.71) means its gross (935.00).
       Taken to the cent it comes back as 934.99 and the bill is a cent off. */
    if (l.vat === 7 || l.vat === 19) {
      for (const r of tillReceipts) {
        const exact = (parseFloat(l.vat === 19 ? r.b19 : r.b7) || 0) / (1 + l.vat / 100);
        if (exact > 0 && round2(exact) === v) return exact;
      }
    }
    return v;
  }, [adHocGross, tillReceipts]);

  const { net0: ahNetto0, net7: ahNetto7, net19: ahNetto19 } = splitAdHocNet(
    adHocLines.map(l => ({ amountNetto: adHocNet(l), vat: l.vat })),
  );
  const ahMwst7       = ahNetto7  * 0.07;
  const ahMwst19      = ahNetto19 * 0.19;
  const ahTotalNetto  = ahNetto0 + ahNetto7  + ahNetto19;
  const ahTotalBrutto = ahNetto0 + ahNetto7 * 1.07 + ahNetto19 * 1.19;

  // Live totals (dinner: driven by brutto or netto inputs + mwst rates)
  const mwstEssenRate     = (parseFloat(mwstEssen)    || 7)  / 100;
  const mwstGetraenkeRate = (parseFloat(mwstGetraenke) || 19) / 100;

  // Pauschale: single total, 70% food @ 7% VAT / 30% drinks @ 19% VAT
  const pauschaleN = parseFloat(pauschaleTotal) || 0;
  const essenBruttoN =
    inputMode === 'brutto'   ? (parseFloat(essenBrutto) || 0) :
    inputMode === 'netto'    ? (parseFloat(essenNettoInput) || 0) * (1 + mwstEssenRate) :
    pauschaleIsNetto         ? pauschaleN * 0.70 * (1 + mwstEssenRate) :
                               pauschaleN * 0.70;
  const getraenkeBruttoN =
    inputMode === 'brutto'   ? (parseFloat(getraenkeBrutto) || 0) :
    inputMode === 'netto'    ? (parseFloat(getraenkeNettoInput) || 0) * (1 + mwstGetraenkeRate) :
    pauschaleIsNetto         ? pauschaleN * 0.30 * (1 + mwstGetraenkeRate) :
                               pauschaleN * 0.30;
  const essenN =
    inputMode === 'brutto'   ? essenBruttoN / (1 + mwstEssenRate) :
    inputMode === 'netto'    ? (parseFloat(essenNettoInput) || 0) :
    pauschaleIsNetto         ? pauschaleN * 0.70 :
                               essenBruttoN / (1 + mwstEssenRate);
  const getraenkeN =
    inputMode === 'brutto'   ? getraenkeBruttoN / (1 + mwstGetraenkeRate) :
    inputMode === 'netto'    ? (parseFloat(getraenkeNettoInput) || 0) :
    pauschaleIsNetto         ? pauschaleN * 0.30 :
                               getraenkeBruttoN / (1 + mwstGetraenkeRate);
  const bruttoGesamt    = essenBruttoN + getraenkeBruttoN;
  const mwstVatEssen    = essenBruttoN    - essenN;
  const mwstVatGetraenke = getraenkeBruttoN - getraenkeN;
  const mwstGesamtPct   = bruttoGesamt > 0 ? ((mwstVatEssen + mwstVatGetraenke) / bruttoGesamt) * 100 : 0;
  const trinkgeldN = parseFloat(trinkgeld) || 0;
  const linesTotal = lineItems.reduce((s, i) => s + i.qty * i.unitPrice, 0);
  const netto      = billType === 'monthly' ? linesTotal :
                     inputMode === 'catering' ? cateringNettoN :
                     inputMode === 'adhoc'    ? ahTotalNetto :
                     essenN + getraenkeN;
  const mwst7      = billType === 'monthly' ? netto * 0.07 :
                     inputMode === 'catering' ? cateringMwstN :
                     inputMode === 'adhoc'    ? ahMwst7 :
                     mwstVatEssen;
  const mwst19     = billType !== 'monthly' && inputMode !== 'catering' && inputMode !== 'adhoc' ? mwstVatGetraenke :
                     inputMode === 'adhoc' ? ahMwst19 : 0;
  const brutto     = billType === 'monthly' ? netto + mwst7 :
                     inputMode === 'catering' ? cateringBruttoN :
                     inputMode === 'adhoc'    ? ahTotalBrutto :
                     bruttoGesamt;
  const billTotal  = inputMode === 'catering' ? cateringBruttoN :
                     inputMode === 'adhoc'    ? ahTotalBrutto + trinkgeldN :
                     brutto + (billType !== 'monthly' ? trinkgeldN : 0);
  const ermaessigungN = parseFloat(ermaessigung) || 0;

  const fmtEur = (n: number) =>
    n.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';

  const compressImage = (file: File, maxPx = 1600, quality = 0.82): Promise<{ base64: string; dataUrl: string }> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Failed to read file'));
      reader.onload = (e) => {
        const img = new Image();
        img.onerror = () => reject(new Error('Failed to decode image'));
        img.onload = () => {
          const scale = Math.min(1, maxPx / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width  = Math.round(img.width  * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          resolve({ base64: dataUrl.split(',')[1], dataUrl });
        };
        img.src = e.target?.result as string;
      };
      reader.readAsDataURL(file);
    });

  /**
   * A screenshot on the clipboard is the commonest way a receipt arrives —
   * a delivery confirmation on screen, a photo sent by a guest. Saving it to
   * disk first only to pick it back out of a file dialog is a detour.
   *
   * Only an actual image on the clipboard is intercepted, so pasting text into
   * the form's fields keeps working normally.
   */
  const [pasteReady, setPasteReady] = useState(false);

  /* ── Import Summary: a billing summary (screenshots of the "ABRECHNUNG – …"
     message) read into the form — recipient, positions with their VAT, the
     deposit, the email address. app/api/extract-summary. ── */
  const [summaryOpen,     setSummaryOpen]     = useState(false);
  const [summaryImages,   setSummaryImages]   = useState<{ base64: string; dataUrl: string }[]>([]);
  /* The summary pasted as text, instead of (or as well as) screenshots. */
  const [summaryText,     setSummaryText]     = useState('');
  const [summaryReading,  setSummaryReading]  = useState(false);
  const [summaryNotes,    setSummaryNotes]    = useState<string[]>([]);
  const [summaryEmail,    setSummaryEmail]    = useState('');
  const summaryOpenRef = useRef(false);
  summaryOpenRef.current = summaryOpen;
  const summaryInputRef = useRef<HTMLInputElement>(null);
  const addSummaryFiles = async (files: File[]) => {
    const imgs = await Promise.all(files.filter(f => f.type.startsWith('image/')).map(f => compressImage(f, 2000, 0.85)));
    setSummaryImages(prev => [...prev, ...imgs].slice(0, 6));
  };

  const handleReceiptFile = (file: File) => {
    if (file.type === 'application/pdf') handleOrderbirdPdf(file);
    else handleReceiptImage(file);
  };

  /* The paste listener is registered once per tab change, so it must not close
     over this render's handler — memoising it froze docKind at its first value
     and every pasted receipt was filled in as an ordinary bill. The ref always
     holds the current one. */
  const receiptFileRef = useRef(handleReceiptFile);
  receiptFileRef.current = handleReceiptFile;

  useEffect(() => {
    if (tab !== 'create') return;
    const onPaste = (e: ClipboardEvent) => {
      if (extractingReceipt || extractingOrderbird) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      if (summaryOpenRef.current) {
        const files = items.filter(i => i.kind === 'file' && i.type.startsWith('image/')).map(i => i.getAsFile()).filter((f): f is File => !!f);
        if (files.length) { e.preventDefault(); void addSummaryFiles(files); }
        return;
      }
      const image = items.find(i => i.kind === 'file' && i.type.startsWith('image/'));
      if (!image) return;                      // plain text paste — leave it alone
      const file = image.getAsFile();
      if (!file) return;
      e.preventDefault();
      receiptFileRef.current(file);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [tab, extractingReceipt, extractingOrderbird]);

  const handleReceiptImage = async (file: File) => {
    setExtractingReceipt(true);
    setReceiptSuccess(false);
    try {
      const { base64, dataUrl: fullDataUrl } = await compressImage(file);
      setReceiptDataUrl(fullDataUrl);

      const res  = await fetch('/api/extract-receipt-image', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ imageBase64: base64, mediaType: 'image/jpeg' }),
      });
      const text = await res.text();
      let json: { data?: unknown; error?: string };
      try { json = JSON.parse(text); } catch { throw new Error(text.slice(0, 120)); }
      if (!res.ok) throw new Error(json.error ?? 'Extraction failed');

      const d = json.data as unknown as {
        receiptKind?:     'pos' | 'delivery';
        essenBrutto:      number;
        getraenkeBrutto:  number;
        trinkgeld:        number;
        subtotal?:        number;
        documentTotal?:   number;
        eventDate:        string | null;
        issuingLocation:  string | null;
        receiptNumber?:   string | null;
        recipient?:       { company?: string | null; contact?: string | null; street?: string | null;
                            postcode?: string | null; city?: string | null } | null;
        lineItems?:       { name: string; qty: number; unitPrice?: number; total: number;
                            taxCode: 'A' | 'B' | null; category?: 'food' | 'drink' | 'fee' }[];
      };

      /* The Rechnungsempfänger printed on the receipt. A customer already in
         the registry brings everything saved with it (PO number, Leistungsort);
         a new one gets what the receipt says. A name already typed in is left
         alone — the receipt only fills an empty form. */
      const r = d.recipient;
      if (r?.company && !company.trim()) {
        let known: Customer | undefined;
        try {
          const res = await fetch(`/api/customers?q=${encodeURIComponent(r.company.split(/\s+/).slice(0, 2).join(' '))}`);
          const list = (await res.json()) as Customer[] | { customers?: Customer[] };
          const rows = Array.isArray(list) ? list : (list.customers ?? []);
          const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9äöüß]/g, '');
          known = rows.find(c => key(c.company_name) === key(r.company!))
            ?? rows.find(c => key(r.company!).startsWith(key(c.company_name)) || key(c.company_name).startsWith(key(r.company!)));
        } catch { /* no registry match: fill from the receipt */ }
        if (known) applyCustomer(known);
        else {
          setCompany(r.company);
          if (r.contact)  setContactName(r.contact);
          if (r.street)   setStreet(r.street);
          if (r.postcode) setPostcode(r.postcode);
          if (r.city)     setCity(r.city);
        }
      }

      const items = d.lineItems ?? [];
      // A delivery receipt carries no A/B letter; fall back to the item's category.
      if (items.length) setReceiptLineItems(
        items.filter(i => i.category !== 'fee').map(i => ({
          name: i.name, qty: i.qty, total: i.total,
          taxCode: (i.taxCode ?? (i.category === 'drink' ? 'A' : 'B')) as 'A' | 'B',
        })),
      );

      /* Read back what the receipt itself says the total was, and refuse to fill
         the form quietly if the lines do not add up to it. A tax document that
         is short by one item is worse than one that was never created. */
      const lineSum   = items.reduce((s, i) => s + (i.total ?? 0), 0);
      const stated    = d.documentTotal ?? 0;
      const computed  = lineSum + (d.trinkgeld ?? 0);
      if (stated > 0 && Math.abs(computed - stated) > 0.02) {
        const ok = window.confirm(
          `The lines read from this receipt come to ${fmtEur(computed)}, but the receipt says ${fmtEur(stated)} ` +
          `— a difference of ${fmtEur(Math.abs(stated - computed))}.\n\n` +
          `Fill the form in anyway? You will need to correct it by hand.`,
        );
        if (!ok) { setExtractingReceipt(false); return; }
      }

      if (docKind === 'bewirtung') {
        /* A Bewirtungsbeleg has to itemise what was eaten, so the positions go
           in as their own gross lines rather than a food/drink lump. Fees are
           not food: they carry the standard rate. */
        const asLines = items
          .filter(i => (i.total ?? 0) !== 0)
          .map(i => ({
            id:          uid(),
            description: i.qty > 1 ? `${i.qty}× ${i.name}` : i.name,
            amount:      String(Number((i.total ?? 0).toFixed(2))),
            vat:         (i.category === 'fee' || i.category === 'drink' || i.taxCode === 'A' ? 19 : 7) as AdHocVat,
          }));
        if (asLines.length) setAdHocLines(asLines);
        setInputMode('adhoc');
      } else {
        // Derive food/drink totals from line items (more reliable than AI aggregates).
        // A delivery fee is not food: it goes to the 19% side rather than being
        // dropped, which would leave the bill short of what the guest paid.
        const computedEssen     = items.reduce((s, i) => i.taxCode === 'B' || i.category === 'food' ? s + i.total : s, 0);
        const computedGetraenke = items.reduce((s, i) =>
          i.taxCode === 'A' || i.category === 'drink' || i.category === 'fee' ? s + i.total : s, 0);
        const essenVal     = computedEssen     > 0 ? computedEssen     : d.essenBrutto;
        const getraenkeVal = computedGetraenke > 0 ? computedGetraenke : d.getraenkeBrutto;

        setInputMode('brutto');
        if (essenVal     > 0) setEssenBrutto(String(essenVal));
        if (getraenkeVal > 0) setGetraenkeBrutto(String(getraenkeVal));
      }
      if (d.trinkgeld       > 0) setTrinkgeld(String(d.trinkgeld));
      if (d.issuingLocation)     setBillIssuingLoc(d.issuingLocation);
      if (d.eventDate) {
        // Convert YYYY-MM-DD → DD.MM.YYYY for the form field
        const [y, m, day] = d.eventDate.split('-');
        setBillEventDate(`${day}.${m}.${y}`);
      }
      setReceiptSuccess(true);
      setTimeout(() => setReceiptSuccess(false), 4000);
    } catch (err: any) {
      const msg = typeof err === 'string' ? err
        : err?.message ? String(err.message)
        : err?.error   ? String(err.error)
        : 'Unknown error';
      alert(`Could not read receipt: ${msg}`);
    } finally {
      setExtractingReceipt(false);
    }
  };

  const readSummary = async () => {
    if (!summaryImages.length && !summaryText.trim()) return;
    setSummaryReading(true);
    try {
      const res = await fetch('/api/extract-summary', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: summaryText, images: summaryImages.map(i => ({ base64: i.base64, mediaType: 'image/jpeg' })) }),
      });
      const json = await res.json().catch(() => ({ error: 'Unreadable answer' }));
      if (!res.ok) throw new Error(json.error ?? 'Reading failed');
      const d = json.data as {
        eventDate?: string | null; issuingLocation?: string | null;
        recipient?: { company?: string | null; extra?: string | null; contact?: string | null; street?: string | null; postcode?: string | null; city?: string | null } | null;
        poNumber?: string | null; emailTo?: string | null; emailCc?: string[]; language?: 'de' | 'en';
        lines?: { description: string; net: number; vat: AdHocVat }[];
        depositInvoiceNumber?: string | null; depositNet?: number | null; statedNetTotal?: number | null; notes?: string[];
      };

      /* An invoice to a firm, positions typed net, each with its own VAT. */
      handleBillTypeChange('dinner');
      setDocKind('invoice');
      setInputMode('adhoc');
      setAdHocGross(false);
      const lines = (d.lines ?? []).filter(l => l.description && Number.isFinite(Number(l.net)));
      if (lines.length) setAdHocLines(lines.map(l => ({
        id: uid(), description: l.description, amount: String(Math.round(Number(l.net) * 100) / 100),
        vat: (l.vat === 'event' || l.vat === 0 || l.vat === 7 || l.vat === 19 ? l.vat : 19) as AdHocVat,
      })));
      if (d.eventDate) { const [y, m, day] = d.eventDate.split('-'); setBillEventDate(`${day}.${m}.${y}`); }
      if (d.issuingLocation) setBillIssuingLoc(d.issuingLocation);

      /* The recipient: a customer already in the registry brings what is saved
         with it; otherwise the summary's own address. */
      const r = d.recipient;
      if (r?.company) {
        let known: Customer | undefined;
        try {
          const cr = await fetch(`/api/customers?q=${encodeURIComponent(r.company.split(/\s+/).slice(0, 2).join(' '))}`);
          const list = (await cr.json()) as Customer[] | { customers?: Customer[] };
          const rows = Array.isArray(list) ? list : (list.customers ?? []);
          const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9äöüß]/g, '');
          known = rows.find(c => key(c.company_name) === key(r.company!))
            ?? rows.find(c => key(r.company!).startsWith(key(c.company_name)) || key(c.company_name).startsWith(key(r.company!)));
        } catch { /* fill from the summary */ }
        if (known) applyCustomer(known);
        else {
          setCompany(r.company); setExtra(r.extra ?? ''); setContactName(r.contact ?? '');
          setStreet(r.street ?? ''); setPostcode(r.postcode ?? ''); setCity(r.city ?? '');
          setPoNumber(d.poNumber ?? '');
        }
        /* The summary is the newer word on the person to address. */
        if (r.contact) setContactName(r.contact);
      }
      if (d.poNumber) setPoNumber(d.poNumber);

      /* The deposit to deduct, by its invoice number. */
      const notes = [...(d.notes ?? [])];
      if (d.depositInvoiceNumber) {
        const dep = bills.find(b => (b.invoice_number ?? '').replace(/\s/g, '') === d.depositInvoiceNumber!.replace(/\s/g, ''));
        if (dep) {
          setAnzahlungBillId(dep.id);
          if (d.depositNet != null && Math.abs(Number(dep.net_total ?? 0) - d.depositNet) > 0.01)
            notes.unshift(`Anzahlung ${d.depositInvoiceNumber}: the summary says ${fmtEur(d.depositNet)} net, the invoice on file is ${fmtEur(Number(dep.net_total ?? 0))} — please check.`);
        } else notes.unshift(`Anzahlung ${d.depositInvoiceNumber} not found among the invoices — pick it by hand.`);
      }

      /* The positions must add up to the summary's own net sum. */
      const sum = lines.reduce((s, l) => s + Number(l.net), 0);
      if (d.statedNetTotal && Math.abs(sum - d.statedNetTotal) > 0.02)
        notes.unshift(`The positions come to ${fmtEur(sum)} net, the summary says ${fmtEur(d.statedNetTotal)} — please check the lines.`);
      if (d.emailCc?.length) notes.push(`CC: ${d.emailCc.join(', ')}`);
      if (d.language === 'en') notes.push('Correspondence with this customer is in English.');
      setSummaryEmail(d.emailTo ?? '');
      setSummaryNotes(notes);
      setSummaryOpen(false);
      setSummaryImages([]);
      setSummaryText('');
      setReceiptSuccess(true);
      setTimeout(() => setReceiptSuccess(false), 4000);
    } catch (err) {
      alert(`Could not read the summary: ${err instanceof Error ? err.message : 'unknown error'}`);
    } finally {
      setSummaryReading(false);
    }
  };

  const handleOrderbirdPdf = async (file: File) => {
    setExtractingOrderbird(true);
    setReceiptSuccess(false);
    try {
      const pdfBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Failed to read file'));
        reader.onload = (e) => resolve((e.target?.result as string).split(',')[1]);
        reader.readAsDataURL(file);
      });

      const res  = await fetch('/api/extract-orderbird-pdf', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ pdfBase64 }),
      });
      const text = await res.text();
      let json: { data?: unknown; error?: string };
      try { json = JSON.parse(text); } catch { throw new Error(text.slice(0, 120)); }
      if (!res.ok) throw new Error(json.error ?? 'Extraction failed');

      const d = json.data as unknown as {
        essenBrutto:       number;
        getraenkeBrutto:   number;
        trinkgeld:         number;
        eventDate:         string | null;
        issuingLocation:   string | null;
        recipientCompany:  string | null;
        recipientExtra:    string | null;
        recipientStreet:   string | null;
        recipientPostcode: string | null;
        recipientCity:     string | null;
        lineItems?:        { name: string; qty: number; total: number; taxCode: 'A' | 'B' }[];
      };

      if (d.lineItems?.length) setReceiptLineItems(d.lineItems);

      const computedEssen     = d.lineItems?.reduce((s, i) => i.taxCode === 'B' ? s + i.total : s, 0) ?? 0;
      const computedGetraenke = d.lineItems?.reduce((s, i) => i.taxCode === 'A' ? s + i.total : s, 0) ?? 0;
      const essenVal     = computedEssen     > 0 ? computedEssen     : d.essenBrutto;
      const getraenkeVal = computedGetraenke > 0 ? computedGetraenke : d.getraenkeBrutto;

      setInputMode('brutto');
      if (essenVal     > 0) setEssenBrutto(String(essenVal));
      if (getraenkeVal > 0) setGetraenkeBrutto(String(getraenkeVal));
      if (d.trinkgeld       > 0) setTrinkgeld(String(d.trinkgeld));
      if (d.issuingLocation)     setBillIssuingLoc(d.issuingLocation);
      if (d.eventDate) {
        const [y, m, day] = d.eventDate.split('-');
        setBillEventDate(`${day}.${m}.${y}`);
      }
      if (d.recipientCompany)  setCompany(d.recipientCompany);
      if (d.recipientExtra)    setExtra(d.recipientExtra);
      if (d.recipientStreet)   setStreet(d.recipientStreet);
      if (d.recipientPostcode) setPostcode(d.recipientPostcode);
      if (d.recipientCity)     setCity(d.recipientCity);
      setReceiptSuccess(true);
      setTimeout(() => setReceiptSuccess(false), 4000);
    } catch (err: any) {
      const msg = typeof err === 'string' ? err
        : err?.message ? String(err.message)
        : err?.error   ? String(err.error)
        : 'Unknown error';
      alert(`Could not read Orderbird PDF: ${msg}`);
    } finally {
      setExtractingOrderbird(false);
    }
  };

  /** A till receipt (Orderbird PDF or photo) whose amount is deducted from this bill. */
  const addTillReceipt = async (file: File) => {
    setReadingTill(true);
    setTillNote(null);
    try {
      const isPdfFile = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
      const toBytes = (b64: string) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      let res: Response, receipt: ReceiptFile;
      if (isPdfFile) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(new Error('Failed to read file'));
          reader.onload = (e) => resolve(e.target?.result as string);
          reader.readAsDataURL(file);
        });
        receipt = { kind: 'pdf', bytes: toBytes(dataUrl.split(',')[1]) };
        res = await fetch('/api/extract-orderbird-pdf', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pdfBase64: dataUrl.split(',')[1] }),
        });
      } else {
        const { base64 } = await compressImage(file);
        receipt = { kind: 'jpg', bytes: toBytes(base64) };
        res = await fetch('/api/extract-receipt-image', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ imageBase64: base64, mediaType: 'image/jpeg' }),
        });
      }
      const text = await res.text();
      let json: { data?: unknown; error?: string; receiptPages?: number };
      try { json = JSON.parse(text); } catch { throw new Error(text.slice(0, 120)); }
      if (!res.ok) throw new Error(json.error ?? 'Extraction failed');
      if (receipt.kind === 'pdf') receipt = { kind: 'pdf', bytes: await firstPages(receipt.bytes, json.receiptPages ?? 0) };
      const r = json.data as {
        essenBrutto: number; getraenkeBrutto: number; trinkgeld?: number;
        receiptNumber?: string | null; paidTotal?: number | null; eventDate?: string | null;
        lineItems?: { total: number; taxCode: 'A' | 'B' | null; category?: string }[];
      };
      const items = r.lineItems ?? [];
      const drink = (i: { taxCode: 'A' | 'B' | null; category?: string }) =>
        i.taxCode ? i.taxCode === 'A' : i.category === 'drink' || i.category === 'fee';
      const sum7  = items.length ? items.reduce((s, i) => drink(i) ? s : s + (i.total ?? 0), 0) : r.essenBrutto ?? 0;
      const sum19 = items.length ? items.reduce((s, i) => drink(i) ? s + (i.total ?? 0) : s, 0) : r.getraenkeBrutto ?? 0;
      if (sum7 + sum19 <= 0) throw new Error('No amounts found on it. Enter them by hand instead.');
      if (r.paidTotal === 0) throw new Error('It was closed "auf Rechnung" with 0,00 €, so nothing was paid at the till and there is nothing to deduct.');
      const ref = (r.receiptNumber ?? '').trim();
      if (ref && tillReceipts.some(x => x.ref === ref)) throw new Error(`Receipt ${ref} is already deducted on this bill.`);
      const used = ref ? bills.find(b => b.status !== 'cancelled' && b.bill_data?.tillPaid?.some(x => x.ref === ref)) : undefined;
      if (used && !window.confirm(`Receipt ${ref} was already deducted on bill ${used.invoice_number}. Deduct it here as well?`)) return;
      const paid = paidPerRate(sum7, sum19, r.paidTotal);
      setTillReceipts(prev => [...prev, { id: uid(), ref, date: r.eventDate ?? '', b7: String(paid.brutto7), b19: String(paid.brutto19), file: receipt }]);
      if ((r.trinkgeld ?? 0) > 0) setTillNote(`The receipt also shows a tip of ${fmtEur(r.trinkgeld!)}. It is not deducted.`);
    } catch (err) {
      alert(`Receipt not added: ${err instanceof Error ? err.message : 'Unknown error'}`);
    } finally {
      setReadingTill(false);
    }
  };

  const handleGenerate = async () => {
    setGenerating(true);
    try {
      const [{ pdf }, { BillDocument: BillDoc }] = await Promise.all([
        import('@react-pdf/renderer'),
        import('@/components/bills/BillDocument'),
      ]);
      const data = buildBillData();
      const blob = await appendReceipts(await pdf(<BillDoc data={data} />).toBlob(), tillUsed.flatMap(r => r.file ? [r.file] : []), invoiceNumber);
      // Revoke any previous URL
      if (pendingPdfUrl) URL.revokeObjectURL(pendingPdfUrl);
      const url = URL.createObjectURL(blob);
      setPendingBlob(blob);
      setPendingPdfUrl(url);
      setSendEmail(summaryEmail);
      setSendError(null);
      setSendModal(true);
    } catch (err: any) {
      console.error('PDF generation failed:', err);
      alert(`Could not generate PDF: ${err?.message ?? 'Unknown error'}`);
    } finally {
      setGenerating(false);
    }
  };

  // Helper: DD.MM.YYYY → YYYY-MM-DD (or null)
  const toIsoDate = (ddmmyyyy: string): string | null => {
    const p = ddmmyyyy.trim().split('.');
    return p.length === 3 ? `${p[2]}-${p[1]}-${p[0]}` : null;
  };

  // Shared: upload PDF to storage + save to DB
  const uploadAndSave = async () => {
    if (!pendingBlob) throw new Error('No PDF to save');
    const { data: { user } } = await supabase.auth.getUser();
    const safeInv = invoiceNumber.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `outgoing-bills/${Date.now()}_${safeInv}.pdf`;
    const { error: upErr } = await supabase.storage.from('bills').upload(storagePath, pendingBlob, { contentType: 'application/pdf' });
    if (upErr) throw new Error(`PDF storage failed: ${upErr.message}`);
    /* The receipts too, so editing the bill later can put them behind it again. */
    const layout = buildBillData();
    const tillFiles: (string | undefined)[] = [];
    for (const [i, r] of tillUsed.entries()) {
      if (!r.file) { tillFiles.push(undefined); continue; }
      const path = storagePath.replace(/\.pdf$/, `_kasse${i + 1}.${r.file.kind}`);
      const type = r.file.kind === 'pdf' ? 'application/pdf' : 'image/jpeg';
      const { error } = await supabase.storage.from('bills').upload(path, new Blob([r.file.bytes as BlobPart], { type }), { contentType: type });
      if (error) throw new Error(`Till receipt storage failed: ${error.message}`);
      tillFiles.push(path);
    }
    layout.tillPaid = layout.tillPaid?.map((r, i) => ({ ...r, file: tillFiles[i] }));
    const { data: inserted, error: dbErr } = await supabase.from('outgoing_bills').insert({
      invoice_number:   invoiceNumber || null,
      invoice_date:     toIsoDate(billDate),
      event_date:       billEventDate ? toIsoDate(billEventDate) : null,
      customer_name:    company,
      customer_address: [street, postcode, city].filter(Boolean).join(', ') || null,
      issuing_location: billIssuingLoc || null,
      shift_type:       (billType !== 'monthly' ? (stornoSourceBill?.shift_type ?? 'dinner') : null) as 'dinner' | 'lunch' | null,
      /* Without what the till has already reported (lib/till-paid.ts). */
      net_food:         (billType !== 'monthly' ? (inputMode === 'catering' ? cateringNettoN : inputMode === 'adhoc' ? ahNetto7 : essenN) : 0) - (billType !== 'monthly' ? tillPaidN.net7 : 0),
      net_drinks:       (billType !== 'monthly' && inputMode !== 'catering' && inputMode !== 'adhoc' ? getraenkeN : inputMode === 'adhoc' ? ahNetto19 : 0) - (billType !== 'monthly' ? tillPaidN.net19 : 0),
      net_total:        netto  - tillPaidN.netto,
      vat_7:            mwst7  - tillPaidN.vat7,
      vat_19:           mwst19 - tillPaidN.vat19,
      gross_total:      brutto - tillPaidN.brutto,
      tips:             trinkgeldN,
      // Already paid when the document is raised, so there is nothing
      // outstanding and nothing for the P&L's Bills row to collect.
      total_payable:    docKind === 'bewirtung' ? 0 : finalTotal,
      status:           docKind === 'bewirtung' ? 'paid' : 'pending',
      file_path:        storagePath,
      uploaded_by:      user?.id ?? null,
    }).select('id').single();
    if (dbErr) throw dbErr;

    // A Storno and the bill it cancels both drop out of sales. Its own step, so
    // the Storno is still saved where allow_cancelled_outgoing_bills.sql is missing.
    if (inserted?.id && billType === 'storno') {
      const { error: stErr } = await supabase.from('outgoing_bills').update({ status: 'cancelled' }).eq('id', inserted.id);
      if (stErr) console.warn('Storno not marked as cancelled:', stErr.message);
    }

    // Persist the exact payload the PDF was rendered from, so the recipient
    // details can be corrected and the PDF rebuilt later. Kept as a separate,
    // non-fatal update: if supabase/add_outgoing_bill_data.sql has not been run
    // yet the column is missing and bill creation must still succeed.
    if (inserted?.id) {
      const { error: bdErr } = await supabase
        .from('outgoing_bills')
        .update({ bill_data: layout })
        .eq('id', inserted.id);
      if (bdErr) console.warn('bill_data not stored (run add_outgoing_bill_data.sql):', bdErr.message);
    }
    /* Deducted once: the next bill made in this form must not deduct it again. */
    setTillReceipts([]);
    setTillNote(null);
    return storagePath;
  };

  const closeModal = () => {
    setSendModal(false);
    setPendingBlob(null);
    if (pendingPdfUrl) { URL.revokeObjectURL(pendingPdfUrl); setPendingPdfUrl(null); }
    queryClient.invalidateQueries({ queryKey: ['outgoing-bills'] });
    saveCustomerSilently();
  };

  // Approve only — save to DB, no email
  const handleApprove = async () => {
    if (!pendingBlob) return;
    setApproving(true);
    setSendError(null);
    try {
      await uploadAndSave();
      if (billType === 'storno' && stornoSourceBill) {
        await supabase.from('outgoing_bills').update({ status: 'cancelled' }).eq('id', stornoSourceBill.id);
      }
      closeModal();
    } catch (err: any) {
      setSendError(err.message ?? 'Unexpected error');
    } finally {
      setApproving(false);
    }
  };

  // Send — email + save to DB
  const handleSend = async () => {
    if (!pendingBlob || !sendEmail.trim()) return;
    setSending(true);
    setSendError(null);
    try {
      // Convert blob to base64 (chunked to avoid call stack overflow on large PDFs)
      const arrayBuffer = await pendingBlob.arrayBuffer();
      const uint8 = new Uint8Array(arrayBuffer);
      let binary = '';
      for (let i = 0; i < uint8.length; i += 8192) {
        binary += String.fromCharCode(...uint8.subarray(i, i + 8192));
      }
      const pdfBase64 = btoa(binary);

      // Send email via Resend
      const emailRes = await fetch('/api/send-bill-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: sendEmail.trim(), invoiceNumber, companyName: company, pdfBase64 }),
      });
      const emailJson = await emailRes.json();
      if (!emailRes.ok) throw new Error(emailJson.error ?? 'Email sending failed');

      // Upload + save to DB
      await uploadAndSave();
      if (billType === 'storno' && stornoSourceBill) {
        await supabase.from('outgoing_bills').update({ status: 'cancelled' }).eq('id', stornoSourceBill.id);
      }
      closeModal();
    } catch (err: any) {
      setSendError(err.message ?? 'Unexpected error');
    } finally {
      setSending(false);
    }
  };

  // ── Queries ───────────────────────────────────────────────────────────────

  const { data: bills = [], isLoading } = useQuery({
    queryKey: ['outgoing-bills'],
    queryFn: async () => {
      const { data } = await supabase
        .from('outgoing_bills')
        .select('*')
        /* Hidden: a sale settled through the till, kept only so the P&L shows it as catering. */
        .or('bill_data->>hidden.is.null,bill_data->>hidden.neq.true')
        .order('event_date', { ascending: false });
      return (data ?? []) as OutgoingBill[];
    },
  });

  // Anzahlung / Ermässigung derived values (needs bills)
  const anzahlungBill    = bills.find((b) => b.id === anzahlungBillId) ?? null;
  const anzahlungBruttoN = anzahlungBill?.total_payable ?? 0;
  const anzahlungNettoN  = anzahlungBill?.net_total     ?? 0;
  /* A Bewirtungsbeleg is paid in full by definition, so it deducts nothing. */
  const tillUsed = docKind === 'bewirtung' ? [] : tillReceipts.filter(r => (parseFloat(r.b7) || 0) + (parseFloat(r.b19) || 0) >= 0.01);
  const tillPaid: TillPaid[] = tillUsed
    .map(r => ({ ref: r.ref.trim() || undefined, date: r.date || undefined, brutto7: round2(parseFloat(r.b7) || 0), brutto19: round2(parseFloat(r.b19) || 0) }));
  const tillPaidN        = tillPaidTotals(tillPaid);
  const hasDeductions    = anzahlungBruttoN > 0 || ermaessigungN > 0 || tillPaidN.brutto > 0;
  const finalTotal       = billTotal - anzahlungBruttoN - ermaessigungN - tillPaidN.brutto;
  /* The bill must list what the receipt paid for, or the customer gets it twice. */
  const tillExceeds      = tillPaidN.brutto > 0 && (tillPaidN.vat7 > mwst7 + 0.02 || tillPaidN.vat19 > mwst19 + 0.02);

  const anzahlungFilteredBills = bills.filter((b) =>
    b.id !== anzahlungBillId &&
    (anzahlungSearch.trim().length === 0 ||
      (b.invoice_number ?? '').toLowerCase().includes(anzahlungSearch.toLowerCase()) ||
      b.customer_name.toLowerCase().includes(anzahlungSearch.toLowerCase()))
  );

  const tillPaidKey = JSON.stringify(tillPaid);
  const buildBillData = useCallback((): BillData => {
    const isDinnerLike = billType === 'dinner' || billType === 'storno';
    const stornoOrigDate = stornoSourceBill?.invoice_date
      ? stornoSourceBill.invoice_date.split('-').reverse().join('.')
      : '';
    return {
      invoiceNumber,
      date:             billDate,
      eventDate:        billEventDate || undefined,
      issuingLocation:  billIssuingLoc || undefined,
      type:             billType === 'monthly' ? 'monthly' : 'dinner',
      recipient: {
        company, extra, contact: contactName, street, postcode, city, poNumber, att,
        leistungsempfaenger: (showLeist && extra.trim()) ? {
          company:  extra.trim(),
          street:   leistStreet   || undefined,
          postcode: leistPostcode || undefined,
          city:     leistCity     || undefined,
        } : undefined,
      },
      introText,
      lineItems:        billType === 'monthly' ? lineItems        : undefined,
      essenBrutto:         isDinnerLike && inputMode !== 'catering' ? essenBruttoN     : undefined,
      getraenkeBrutto:     isDinnerLike && inputMode !== 'catering' ? getraenkeBruttoN : undefined,
      mwstEssenPct:        isDinnerLike && inputMode !== 'catering' ? (parseFloat(mwstEssen) || 7)   : undefined,
      mwstGetraenkePct:    isDinnerLike && inputMode !== 'catering' ? (parseFloat(mwstGetraenke) || 19) : undefined,
      essenNetto:          isDinnerLike && inputMode !== 'catering' ? essenN           : undefined,
      getraenkeNetto:      isDinnerLike && inputMode !== 'catering' ? getraenkeN       : undefined,
      trinkgeld:           inputMode === 'adhoc'
                             ? (trinkgeldN > 0 ? trinkgeldN : undefined)
                             : isDinnerLike && inputMode !== 'catering' ? trinkgeldN : undefined,
      compactTotals:       compactTotals || undefined,
      cateringNetto:       inputMode === 'catering' ? cateringNettoN  : undefined,
      cateringBrutto:      inputMode === 'catering' ? cateringBruttoN : undefined,
      cateringDescription: inputMode === 'catering' && cateringDesc ? cateringDesc : undefined,
      cateringLines:       inputMode === 'catering'
        ? cateringLines.filter(l => l.description.trim() || parseFloat(l.amount)).map(l => ({ description: l.description.trim(), amount: parseFloat(l.amount) || 0 }))
        : undefined,
      adHocLines:          inputMode === 'adhoc'
        ? adHocLines.filter(l => l.description.trim() || parseFloat(l.amount)).map(l => ({ description: l.description.trim(), amountNetto: adHocNet(l), vat: l.vat }))
        : undefined,
      anzahlungBrutto:  anzahlungBruttoN > 0          ? anzahlungBruttoN              : undefined,
      anzahlungNetto:   anzahlungNettoN  > 0          ? anzahlungNettoN               : undefined,
      anzahlungVat7:    (anzahlungBill?.vat_7  ?? 0) > 0 ? anzahlungBill!.vat_7      : undefined,
      anzahlungVat19:   (anzahlungBill?.vat_19 ?? 0) > 0 ? anzahlungBill!.vat_19     : undefined,
      anzahlungRef:     anzahlungBill?.invoice_number ?? undefined,
      docKind:          docKind === 'bewirtung' ? 'bewirtung' : undefined,
      // The whole sum was taken before the document existed, so nothing is due.
      bereitsGezahlt:   docKind === 'bewirtung' ? billTotal : undefined,
      ermaessigung:     ermaessigungN > 0 ? ermaessigungN : undefined,
      tillPaid:         tillPaid.length ? tillPaid : undefined,
      receiptImageDataUrl: includeReceipt && receiptDataUrl ? receiptDataUrl : undefined,
      storno: billType === 'storno' && stornoSourceBill ? {
        originalRef:  stornoSourceBill.invoice_number ?? '',
        originalDate: stornoOrigDate,
      } : undefined,
    };
  }, [invoiceNumber, billDate, billEventDate, billIssuingLoc, billType, company, extra,
       contactName, street, postcode, city, poNumber, att, showLeist, leistStreet, leistPostcode, leistCity, introText, lineItems,
       essenBruttoN, getraenkeBruttoN, essenN, getraenkeN, mwstEssen, mwstGetraenke, trinkgeldN, compactTotals,
       anzahlungBruttoN, anzahlungNettoN, anzahlungBill, ermaessigungN, tillPaidKey,
       includeReceipt, receiptDataUrl, stornoSourceBill,
       inputMode, cateringNettoN, cateringBruttoN, cateringDesc, cateringLines, adHocLines, adHocNet,
       ahNetto7, ahNetto19, ahTotalNetto, ahTotalBrutto]);

  // Auto-populate next invoice number when bills load
  /* Bewirtungsbelege carry their own run — BB1-26, BB2-26 — so a receipt for
     an already-paid order can never take a number out of the invoice sequence. */
  useEffect(() => {
    const yy     = String(new Date().getFullYear()).slice(-2);
    const prefix = docKind === 'bewirtung' ? 'BB' : '';
    if (bills.length === 0 && !isLoading) {
      setInvoiceNumber(`${prefix}1-${yy}`);
      return;
    }
    const pattern = new RegExp(`^${prefix}(\\d+)-${yy}$`);
    let max = 0;
    for (const b of bills) {
      if (!b.invoice_number) continue;
      // An invoice number must not match the BB pattern, or the two runs merge.
      if (docKind !== 'bewirtung' && b.invoice_number.startsWith('BB')) continue;
      const m = b.invoice_number.match(pattern);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
    setInvoiceNumber(`${prefix}${max + 1}-${yy}`);
  }, [bills, isLoading, docKind]);

  const uniqueMonths: { value: string; label: string }[] = Array.from(
    new Set(bills.map((b) => (b.event_date ?? b.invoice_date)?.slice(0, 7)).filter(Boolean) as string[])
  )
    .sort((a, b) => b.localeCompare(a))
    .map((ym) => {
      const [y, m] = ym.split('-');
      return { value: ym, label: new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) };
    });

  /* The BB prefix is what separates the two runs — no extra column needed, and
     a bill can never drift out of the section its number puts it in. */
  const isBewirtung = (b: { invoice_number: string | null }) => (b.invoice_number ?? '').startsWith('BB');

  const filtered = bills.filter((b) => {
    if (isBewirtung(b) !== (listKind === 'bewirtung')) return false;
    if (filterStatus   !== 'all' && b.status           !== filterStatus)   return false;
    if (filterLocation !== 'all' && b.issuing_location !== filterLocation) return false;
    if (filterMonth    !== 'all') {
      const d = b.event_date ?? b.invoice_date ?? '';
      if (!d.startsWith(filterMonth)) return false;
    }
    return true;
  });

  // Sort by invoice number descending: parse {seq}-{yy} → sort by year then seq, both desc
  const sortedBills = [...filtered].sort((a, b) => {
    const parse = (inv: string | null) => {
      const m = inv?.match(/^(?:BB)?(\d+)-(\d+)$/);
      return m ? parseInt(m[2], 10) * 100000 + parseInt(m[1], 10) : -1;
    };
    return parse(b.invoice_number) - parse(a.invoice_number);
  });

  const totals = {
    gross:   filtered.reduce((s, b) => s + b.gross_total,   0),
    net:     filtered.reduce((s, b) => s + b.net_total,     0),
    tips:    filtered.reduce((s, b) => s + b.tips,          0),
    total:   filtered.reduce((s, b) => s + b.total_payable, 0),
    pending: bills.reduce((s, b) => b.status === 'pending' ? s + b.total_payable : s, 0),
  };

  // ── Extract via Claude ────────────────────────────────────────────────────

  const extractItem = useCallback(async (item: QueueItem) => {
    setQueue((q) => q.map((i) => i.id === item.id ? { ...i, status: 'extracting' } : i));
    try {
      const res = await fetch('/api/extract-outgoing-bill', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ storagePath: item.storagePath, fileName: item.fileName }),
      });
      const text = await res.text();
      let json: any;
      try { json = JSON.parse(text); } catch {
        throw new Error(`Unexpected server response (HTTP ${res.status}) — try again.`);
      }
      if (!res.ok) throw new Error(json.error ?? 'Extraction failed');
      setQueue((q) => q.map((i) => i.id === item.id ? { ...i, status: 'done', data: json.data } : i));
    } catch (err: any) {
      setQueue((q) => q.map((i) => i.id === item.id ? { ...i, status: 'error', error: err.message } : i));
    }
  }, []);

  const processFiles = useCallback(async (files: File[]) => {
    const pdfs = files.filter((f) => f.name.toLowerCase().endsWith('.pdf'));
    if (!pdfs.length) return;
    // Create placeholder items immediately so the user sees them
    const placeholders: QueueItem[] = pdfs.map((file) => ({
      id: uid(), fileName: file.name, storagePath: '', status: 'uploading',
    }));
    setQueue((q) => [...q, ...placeholders]);
    setTab('upload');
    // Upload each PDF directly to Supabase Storage (no Vercel size limit)
    for (let i = 0; i < pdfs.length; i++) {
      const file = pdfs[i];
      const placeholder = placeholders[i];
      const safeFileName = file.name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9._-]/g, '_');
      const storagePath = `outgoing-bills/${Date.now()}_${safeFileName}`;
      const { error: upErr } = await supabase.storage.from('bills').upload(storagePath, file);
      if (upErr) {
        setQueue((q) => q.map((qi) => qi.id === placeholder.id
          ? { ...qi, status: 'error', error: `Upload failed: ${upErr.message}` } : qi));
        continue;
      }
      const readyItem: QueueItem = { ...placeholder, storagePath, status: 'waiting' };
      setQueue((q) => q.map((qi) => qi.id === placeholder.id ? readyItem : qi));
      await extractItem(readyItem);
    }
  }, [extractItem]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    processFiles(Array.from(e.dataTransfer.files));
  }, [processFiles]);

  const updateField = (id: string, field: keyof Extracted, value: any) =>
    setQueue((q) => q.map((i) => i.id === id ? { ...i, data: { ...i.data!, [field]: value } } : i));

  // ── Save all ──────────────────────────────────────────────────────────────

  const saveAll = useCallback(async () => {
    const toSave = queue.filter(isItemReady);
    if (!toSave.length) return;
    // Auto-expand blocked items so the user can fill in the missing fields
    const blocked = queue.filter((i) => i.status === 'done' && !i.saved && !isItemReady(i));
    if (blocked.length > 0) {
      setExpandedId(blocked[0].id);
    }
    setSavingAll(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      for (const item of toSave) {
        const d = item.data!;
        // PDF already uploaded to storage during extraction step
        const { error } = await supabase.from('outgoing_bills').insert({
          invoice_number:   d.invoice_number   ?? null,
          invoice_date:     d.invoice_date     ?? null,
          event_date:       d.event_date       ?? null,
          customer_name:    d.customer_name,
          customer_address: d.customer_address ?? null,
          issuing_location: d.issuing_location,
          shift_type:       d.shift_type,
          net_food:         d.net_food         ?? 0,
          net_drinks:       d.net_drinks       ?? 0,
          net_total:        d.net_total        ?? 0,
          vat_7:            d.vat_7            ?? 0,
          vat_19:           d.vat_19           ?? 0,
          gross_total:      d.gross_total      ?? 0,
          tips:             d.tips             ?? 0,
          total_payable:    d.total_payable    ?? 0,
          status:           'pending',
          file_path:        item.storagePath,
          uploaded_by:      user?.id ?? null,
        });
        if (error) throw error;
        setQueue((q) => q.map((i) => i.id === item.id ? { ...i, saved: true } : i));
      }
      queryClient.invalidateQueries({ queryKey: ['outgoing-bills'] });
    } catch (err: any) {
      alert(`Save failed: ${err.message}`);
    } finally {
      setSavingAll(false);
    }
  }, [queue, queryClient]);

  const removeFromQueue = (id: string) => setQueue((q) => q.filter((i) => i.id !== id));

  const updatePaidInStore = async (id: string, paidInStore: boolean) => {
    await supabase.from('outgoing_bills').update({ paid_in_store: paidInStore }).eq('id', id);
    queryClient.invalidateQueries({ queryKey: ['outgoing-bills'] });
  };

  const updateStatus = async (id: string, status: string) => {
    await supabase.from('outgoing_bills').update({ status }).eq('id', id);
    queryClient.invalidateQueries({ queryKey: ['outgoing-bills'] });
  };

  const handleExport = () => {
    import('xlsx').then((XLSX) => {
      const rows = sortedBills.map((b) => ({
        Customer:        b.customer_name,
        'Invoice #':     b.invoice_number ?? '',
        'Issue Date':    b.invoice_date ? new Date(b.invoice_date + 'T00:00:00').toLocaleDateString('en-GB') : '',
        'Event Date':    b.event_date    ? new Date(b.event_date    + 'T00:00:00').toLocaleDateString('en-GB') : '',
        Location:        b.issuing_location ?? '',
        Shift:           b.shift_type ? b.shift_type.charAt(0).toUpperCase() + b.shift_type.slice(1) : '',
        'Net (€)':       b.net_total,
        'Gross (€)':     b.gross_total,
        'Tips (€)':      b.tips || 0,
        'Total Payable (€)': b.total_payable,
        Status:          b.status.charAt(0).toUpperCase() + b.status.slice(1),
      }));
      const ws = XLSX.utils.json_to_sheet(rows);
      const colWidths = [40, 12, 14, 14, 12, 10, 14, 14, 12, 18, 12];
      ws['!cols'] = colWidths.map(w => ({ wch: w }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Outgoing Bills');
      const label = filterMonth !== 'all' ? `_${filterMonth}` : '';
      XLSX.writeFile(wb, `Outgoing_Bills${label}.xlsx`);
    });
  };

  const deleteBill = async (id: string) => {
    if (!confirm('Delete this outgoing bill permanently?')) return;
    const bill = bills.find((b) => b.id === id);
    if (bill?.file_path) await supabase.storage.from('bills').remove([bill.file_path, ...(bill.bill_data?.tillPaid ?? []).flatMap(r => r.file ? [r.file] : [])]);
    await supabase.from('outgoing_bills').delete().eq('id', id);
    queryClient.invalidateQueries({ queryKey: ['outgoing-bills'] });
  };

  const startEdit = (bill: OutgoingBill) => {
    setEditDraft({ ...bill });
    setEditingId(bill.id);
    const bd = bill.bill_data;
    const r  = bd?.recipient;
    setEditRecipient(r
      ? {
          company:  r.company  ?? '',
          extra:    r.extra    ?? '',
          contact:  r.contact  ?? '',
          street:   r.street   ?? '',
          postcode: r.postcode ?? '',
          city:     r.city     ?? '',
          po:       r.poNumber ?? '',
          att:      r.att      ?? '',
        }
      : null);
    const mode: BillMode =
      (bd?.adHocLines?.length ?? 0) > 0 ? 'adhoc'
      : bd?.cateringNetto != null       ? 'catering'
      : (bd?.lineItems?.length ?? 0) > 0 ? 'monthly'
      : 'dinner';
    setEditAmounts(bd
      ? {
          mode,
          essenBrutto:      bd.essenBrutto      != null ? String(bd.essenBrutto)      : '',
          getraenkeBrutto:  bd.getraenkeBrutto  != null ? String(bd.getraenkeBrutto)  : '',
          mwstEssenPct:     String(bd.mwstEssenPct     ?? 7),
          mwstGetraenkePct: String(bd.mwstGetraenkePct ?? 19),
          trinkgeld:        bd.trinkgeld        != null ? String(bd.trinkgeld)        : '0',
          compactTotals:    bd.compactTotals === true,
          adHocLines: (bd.adHocLines ?? []).map(l => ({
            description: l.description ?? '', amountNetto: String(l.amountNetto ?? 0),
            vat: (l.vat === 'event' ? 'event' : l.vat === 0 ? 0 : l.vat === 7 ? 7 : 19) as AdHocVat,
          })),
          cateringDescription: bd.cateringDescription ?? '',
          cateringLines: (bd.cateringLines ?? []).map(l => ({
            description: l.description ?? '', amount: String(l.amount ?? 0),
          })),
          cateringNetto: bd.cateringNetto != null ? String(bd.cateringNetto) : '',
          lineItems: (bd.lineItems ?? []).map(l => ({
            qty: String(l.qty ?? 0), item: l.item ?? '', unitPrice: String(l.unitPrice ?? 0),
          })),
        }
      : null);
  };

  /**
   * Same derivation BillDocument uses, per bill mode, so what the form shows can
   * never differ from what the PDF prints.
   */
  const derive = (a: AmountsDraft) => {
    const num = (v: string) => parseFloat(v) || 0;
    const tip = num(a.trinkgeld);

    if (a.mode === 'adhoc') {
      const { net0: n0, net7: n7, net19: n19 } = splitAdHocNet(
        a.adHocLines.map(l => ({ amountNetto: num(l.amountNetto), vat: l.vat })),
      );
      const brutto = n0 + n7 * 1.07 + n19 * 1.19;
      return {
        rows: [
          ['Ohne MwSt',        n0,        n0  > 0],
          ['Netto (7% MwSt)',  n7,        n7  > 0],
          ['Netto (19% MwSt)', n19,       n19 > 0],
          ['Gesamt Netto',     n0 + n7 + n19, true],
          ['MwSt 7%',          n7 * 0.07, n7  > 0],
          ['MwSt 19%',         n19 * 0.19, n19 > 0],
          ['Gesamt Brutto',    brutto,    true],
          ['Trinkgeld',        tip,       tip > 0],
          ['Gesamtbetrag',     brutto + tip, true],
        ] as [string, number, boolean][],
        netFood: n7, netDrinks: n19, netTotal: n0 + n7 + n19,
        vat7: n7 * 0.07, vat19: n19 * 0.19,
        gross: brutto, tips: tip, payable: brutto + tip,
      };
    }

    if (a.mode === 'catering') {
      const cN = num(a.cateringNetto);
      const cB = cN * 1.07;
      return {
        rows: [
          ['Gesamt Netto',  cN,      true],
          ['MwSt 7%',       cB - cN, true],
          ['Gesamt Brutto', cB,      true],
          ['Gesamtbetrag',  cB,      true],
        ] as [string, number, boolean][],
        netFood: cN, netDrinks: 0, netTotal: cN,
        vat7: cB - cN, vat19: 0,
        gross: cB, tips: 0, payable: cB,
      };
    }

    if (a.mode === 'monthly') {
      const net = a.lineItems.reduce((s, l) => s + num(l.qty) * num(l.unitPrice), 0);
      const vat = net * 0.07;
      return {
        rows: [
          ['Gesamt Netto',  net,       true],
          ['MwSt 7%',       vat,       true],
          ['Gesamt Brutto', net + vat, true],
        ] as [string, number, boolean][],
        netFood: net, netDrinks: 0, netTotal: net,
        vat7: vat, vat19: 0,
        gross: net + vat, tips: 0, payable: net + vat,
      };
    }

    // dinner
    const eB = num(a.essenBrutto);
    const gB = num(a.getraenkeBrutto);
    const eR = num(a.mwstEssenPct)     / 100;
    const gR = num(a.mwstGetraenkePct) / 100;
    const eN = eB / (1 + eR);
    const gN = gB / (1 + gR);
    const split = !a.compactTotals;
    return {
      rows: [
        ['Essen Netto',    eN,            split],
        ['Getränke Netto', gN,            split],
        ['Gesamt Netto',   eN + gN,       true],
        ['MwSt Essen',     eB - eN,       split],
        ['MwSt Getränke',  gB - gN,       split],
        ['MwSt Gesamt',    (eB - eN) + (gB - gN), true],
        ['Gesamt Brutto',  eB + gB,       true],
        ['Trinkgeld',      tip,           tip > 0],
        ['Gesamtbetrag',   eB + gB + tip, true],
      ] as [string, number, boolean][],
      netFood: eN, netDrinks: gN, netTotal: eN + gN,
      vat7: eB - eN, vat19: gB - gN,
      gross: eB + gB, tips: tip, payable: eB + gB + tip,
    };
  };

  /**
   * The stored row for an edited bill: what the till already reported comes off
   * every figure, the deposit and discount off what is left to pay. The edit
   * form does not change the deductions, so they are read from the layout;
   * leaving them out once put STOXX 175-26 back to its full amount.
   */
  const withDeductions = (d: ReturnType<typeof derive>, bd: BillData | null | undefined) => {
    const tp  = tillPaidTotals(bd?.tillPaid);
    const anz = bd?.anzahlungBrutto ?? 0, erm = bd?.ermaessigung ?? 0;
    const payable = bd?.docKind === 'bewirtung' ? 0 : d.payable - tp.brutto - anz - erm;
    return {
      rows: [
        ...d.rows,
        ['abzgl. an der Kasse bezahlt', -tp.brutto, tp.brutto > 0],
        ['abzgl. Anzahlung',            -anz,       anz > 0],
        ['abzgl. Ermässigung',          -erm,       erm > 0],
        ['Restbetrag',                  payable,    tp.brutto + anz + erm > 0],
      ] as [string, number, boolean][],
      netFood: d.netFood - tp.net7, netDrinks: d.netDrinks - tp.net19, netTotal: d.netTotal - tp.netto,
      vat7: d.vat7 - tp.vat7, vat19: d.vat19 - tp.vat19,
      gross: d.gross - tp.brutto, tips: d.tips, payable,
    };
  };

  const saveEdit = async () => {
    if (!editingId || !editDraft) return;
    setSavingEdit(true);
    try {
      const layout = bills.find(b => b.id === editingId)?.bill_data;
      const guests = editDraft.bill_data?.guests;
      await supabase.from('outgoing_bills').update({
        ...(layout && guests !== layout.guests ? { bill_data: { ...layout, guests } } : {}),
        customer_name:    editDraft.customer_name,
        invoice_number:   editDraft.invoice_number   ?? null,
        invoice_date:     editDraft.invoice_date     ?? null,
        event_date:       editDraft.event_date       ?? null,
        issuing_location: editDraft.issuing_location ?? null,
        shift_type:       editDraft.shift_type       ?? null,
        net_food:         editDraft.net_food         ?? 0,
        net_drinks:       editDraft.net_drinks       ?? 0,
        net_total:        editDraft.net_total        ?? 0,
        vat_7:            editDraft.vat_7            ?? 0,
        vat_19:           editDraft.vat_19           ?? 0,
        gross_total:      editDraft.gross_total      ?? 0,
        tips:             editDraft.tips             ?? 0,
        total_payable:    editDraft.total_payable    ?? 0,
      }).eq('id', editingId);
      queryClient.invalidateQueries({ queryKey: ['outgoing-bills'] });
      setEditingId(null);
      setEditDraft(null);
      setEditRecipient(null);
    } catch (err: any) {
      alert(`Save failed: ${err.message}`);
    } finally {
      setSavingEdit(false);
    }
  };

  /**
   * Save the edit form AND rebuild the stored PDF with the corrected recipient
   * details. Only possible for bills that carry bill_data — without it the
   * document's intro text, contact lines and any catering/ad-hoc line items are
   * unknown and a rebuild would silently drop them.
   */
  const saveEditAndUpdatePdf = async () => {
    if (!editingId || !editDraft || !editRecipient || !editAmounts) return;
    const bill = bills.find(b => b.id === editingId);
    if (!bill?.bill_data || !bill.file_path) {
      alert('This bill has no stored layout data, so its PDF cannot be rebuilt.');
      return;
    }
    if (!window.confirm(
      'This replaces the stored PDF for this invoice. The previous version cannot be recovered.\n\nContinue?'
    )) return;

    setRegenerating(true);
    try {
      const d = derive(editAmounts);
      const nextData: BillData = {
        ...bill.bill_data,
        guests: editDraft.bill_data?.guests,
        regeneratedAt: new Date().toISOString(),
        invoiceNumber: editDraft.invoice_number ?? bill.bill_data.invoiceNumber,
        date:      editDraft.invoice_date ? toDeDate(editDraft.invoice_date) : bill.bill_data.date,
        eventDate: editDraft.event_date   ? toDeDate(editDraft.event_date)   : bill.bill_data.eventDate,
        issuingLocation: editDraft.issuing_location ?? bill.bill_data.issuingLocation,
        recipient: {
          ...bill.bill_data.recipient,
          company:  editRecipient.company.trim(),
          extra:    editRecipient.extra.trim()   || undefined,
          contact:  editRecipient.contact.trim() || undefined,
          street:   editRecipient.street.trim(),
          postcode: editRecipient.postcode.trim(),
          city:     editRecipient.city.trim(),
          poNumber: editRecipient.po.trim()  || undefined,
          att:      editRecipient.att.trim() || undefined,
        },
        // Only the fields belonging to this bill's mode are written back, so a
        // dinner bill never gains stray adHocLines and vice versa.
        ...(editAmounts.mode === 'adhoc' ? {
          adHocLines: editAmounts.adHocLines
            .filter(l => l.description.trim() || parseFloat(l.amountNetto))
            .map(l => ({ description: l.description.trim(), amountNetto: Math.round((parseFloat(l.amountNetto) || 0) * 1e4) / 1e4, vat: l.vat })),
          /* Written every time, removed when zero: left out, the stored layout's
             old tip came back onto the rebuilt PDF while the table showed none. */
          trinkgeld: d.tips > 0 ? round2(d.tips) : undefined,
        } : editAmounts.mode === 'catering' ? {
          cateringNetto:  round2(parseFloat(editAmounts.cateringNetto) || 0),
          cateringBrutto: round2((parseFloat(editAmounts.cateringNetto) || 0) * 1.07),
          cateringDescription: editAmounts.cateringDescription.trim() || undefined,
          cateringLines: editAmounts.cateringLines
            .filter(l => l.description.trim() || parseFloat(l.amount))
            .map(l => ({ description: l.description.trim(), amount: round2(parseFloat(l.amount) || 0) })),
        } : editAmounts.mode === 'monthly' ? {
          lineItems: editAmounts.lineItems
            .filter(l => l.item.trim() || parseFloat(l.qty))
            .map(l => ({ qty: parseFloat(l.qty) || 0, item: l.item.trim(), unitPrice: round2(parseFloat(l.unitPrice) || 0) })),
        } : {
          essenBrutto:      round2(parseFloat(editAmounts.essenBrutto)     || 0),
          getraenkeBrutto:  round2(parseFloat(editAmounts.getraenkeBrutto) || 0),
          essenNetto:       round2(d.netFood),
          getraenkeNetto:   round2(d.netDrinks),
          mwstEssenPct:     parseFloat(editAmounts.mwstEssenPct)     || 7,
          mwstGetraenkePct: parseFloat(editAmounts.mwstGetraenkePct) || 19,
          trinkgeld:        round2(d.tips),
          compactTotals:    editAmounts.compactTotals || undefined,
        }),
      };

      const [{ pdf }, { BillDocument: BillDoc }] = await Promise.all([
        import('@react-pdf/renderer'),
        import('@/components/bills/BillDocument'),
      ]);
      const receipts = await Promise.all((nextData.tillPaid ?? []).flatMap(r => r.file ? [r.file] : []).map(async (path): Promise<ReceiptFile> => {
        const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/bills/${path}`);
        if (!res.ok) throw new Error('The attached till receipt could not be loaded, so the PDF was left as it is.');
        return { bytes: new Uint8Array(await res.arrayBuffer()), kind: path.endsWith('.pdf') ? 'pdf' : 'jpg' };
      }));
      const blob = await appendReceipts(await pdf(<BillDoc data={nextData} />).toBlob(), receipts, nextData.invoiceNumber);

      // Overwriting the stored object has to happen server-side: the bucket's RLS
      // policy allows inserting a new object but not replacing one, so a
      // browser-side upsert is rejected.
      const row = withDeductions(d, nextData);
      const form = new FormData();
      form.append('file', blob, 'bill.pdf');
      form.append('payload', JSON.stringify({
        customer_name:    nextData.recipient.company,
        customer_address: [editRecipient.street, editRecipient.postcode, editRecipient.city]
          .map(s => s.trim()).filter(Boolean).join(', ') || null,
        invoice_number:   editDraft.invoice_number   ?? null,
        invoice_date:     editDraft.invoice_date     ?? null,
        event_date:       editDraft.event_date       ?? null,
        issuing_location: editDraft.issuing_location ?? null,
        shift_type:       editDraft.shift_type       ?? null,
        net_food:         round2(row.netFood),
        net_drinks:       round2(row.netDrinks),
        net_total:        round2(row.netTotal),
        vat_7:            round2(row.vat7),
        vat_19:           round2(row.vat19),
        gross_total:      round2(row.gross),
        tips:             round2(row.tips),
        total_payable:    round2(row.payable),
        bill_data:        nextData,
      }));

      const res  = await fetch(`/api/outgoing-bills/${editingId}/regenerate`, { method: 'POST', body: form });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.error) throw new Error(json.error ?? `HTTP ${res.status}`);

      queryClient.invalidateQueries({ queryKey: ['outgoing-bills'] });
      setEditingId(null);
      setEditDraft(null);
      setEditRecipient(null);
      setEditAmounts(null);
    } catch (err: any) {
      alert(`Could not update the PDF: ${err?.message ?? 'Unknown error'}`);
    } finally {
      setRegenerating(false);
    }
  };

  const doneCount    = queue.filter((i) => i.status === 'done' && !i.saved).length;
  const readyCount   = queue.filter(isItemReady).length;
  const blockedCount = queue.filter((i) => i.status === 'done' && !i.saved && !isItemReady(i)).length;
  const savedCount   = queue.filter((i) => i.saved).length;
  const activeCount  = queue.filter((i) => !i.saved).length;

  const inputCls = 'w-full bg-white border border-gray-300 rounded-lg px-3 py-2.5 text-sm text-gray-900 placeholder:text-gray-400 shadow-sm focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/40 focus:border-[#1B5E20] transition-colors';
  const labelCls = 'block text-xs font-semibold text-gray-600 uppercase tracking-wide mb-1.5';

  // ── Render ────────────────────────────────────────────────────────────────

  /**
   * The bill's edit form — ONE set of inputs describing the document as printed.
   * Rendered by both the desktop table row and the mobile card list, so the two
   * can never drift apart. Netto, MwSt and the totals are derived from the gross
   * drivers rather than typed, which is what keeps the table row and the PDF in
   * agreement.
   */
  const renderEditForm = (bill: OutgoingBill) => {
    if (!editDraft) return null;
    return (
    <>
                                {/* One set of inputs describing the bill as printed.
                                    Netto / MwSt / totals are derived, never typed. */}
                                {editAmounts && editRecipient ? (() => {
                                  const d = withDeductions(derive(editAmounts), bill.bill_data);
                                  const setA = <K extends keyof AmountsDraft>(k: K, v: AmountsDraft[K]) =>
                                    setEditAmounts(a => a ? { ...a, [k]: v } : a);
                                  const fldBase = 'border border-gray-200 rounded-lg px-2.5 py-1.5 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-indigo-300';
                                  const fld = 'w-full ' + fldBase;
                                  /* Inputs that sit side by side in a row size themselves from the
                                     row, so they take the base without w-full. */
                                  const fldRow = fldBase;
                                  const lbl = 'block text-xs font-semibold text-gray-500 mb-1';
                                  return (
                                    <div className="space-y-4">
                                      {/* ── Invoice ── */}
                                      <div>
                                        <p className="text-xs font-bold text-gray-700 mb-2">Invoice</p>
                                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                                          <div>
                                            <label className={lbl}>Invoice Number</label>
                                            <input type="text" value={editDraft.invoice_number ?? ''} className={fld}
                                              onChange={e => setEditDraft(x => x ? { ...x, invoice_number: e.target.value || null } : x)} />
                                          </div>
                                          <div>
                                            <label className={lbl}>Invoice Date</label>
                                            <input type="date" value={editDraft.invoice_date ?? ''} className={fld}
                                              onChange={e => setEditDraft(x => x ? { ...x, invoice_date: e.target.value || null } : x)} />
                                          </div>
                                          <div>
                                            <label className={lbl}>Event Date</label>
                                            <input type="date" value={editDraft.event_date ?? ''} className={fld}
                                              onChange={e => setEditDraft(x => x ? { ...x, event_date: e.target.value || null } : x)} />
                                          </div>
                                          <div>
                                            <label className={lbl}>Issuing Location</label>
                                            <select value={editDraft.issuing_location ?? ''} className={fld}
                                              onChange={e => setEditDraft(x => x ? { ...x, issuing_location: e.target.value || null } : x)}>
                                              <option value="">—</option>
                                              {LOCATIONS.map(l => <option key={l} value={l}>{l}</option>)}
                                            </select>
                                          </div>
                                          {editDraft.bill_data && (
                                            <div>
                                              <label className={lbl}>Guests (for customer numbers)</label>
                                              <input type="number" min="0" step="1" value={editDraft.bill_data.guests ?? ''} className={fld}
                                                placeholder="from the bill"
                                                onChange={e => {
                                                  const n = parseInt(e.target.value, 10);
                                                  setEditDraft(x => x?.bill_data ? { ...x, bill_data: { ...x.bill_data, guests: n > 0 ? n : undefined } } : x);
                                                }} />
                                            </div>
                                          )}
                                          <div>
                                            <label className={lbl}>Shift</label>
                                            <div className="flex gap-1">
                                              {(['lunch', 'dinner'] as const).map(s => (
                                                <button key={s} type="button"
                                                  onClick={() => setEditDraft(x => x ? { ...x, shift_type: s } : x)}
                                                  className={`flex-1 px-2 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                                                    editDraft.shift_type === s
                                                      ? 'bg-indigo-600 border-indigo-600 text-white'
                                                      : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                                                  }`}>
                                                  {s === 'lunch' ? '☀️ Lunch' : '🌙 Dinner'}
                                                </button>
                                              ))}
                                            </div>
                                          </div>
                                        </div>
                                      </div>

                                      {/* ── Recipient ── */}
                                      <div>
                                        <p className="text-xs font-bold text-gray-700 mb-2">Recipient (as printed on the PDF)</p>
                                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                                          {([
                                            { label: 'Company',    key: 'company'  as const, ph: 'Valantic STI' },
                                            { label: 'Extra line', key: 'extra'    as const, ph: 'optional' },
                                            { label: 'Contact',    key: 'contact'  as const, ph: 'e.g. Holzwarth' },
                                            { label: 'Street',     key: 'street'   as const, ph: 'Kölner Str. 5' },
                                            { label: 'Postcode',   key: 'postcode' as const, ph: '65760' },
                                            { label: 'City',       key: 'city'     as const, ph: 'Eschborn' },
                                            { label: 'PO number',  key: 'po'       as const, ph: 'printed as "PO …"' },
                                            { label: 'Att',        key: 'att'      as const, ph: 'optional' },
                                          ]).map(({ label, key, ph }) => (
                                            <div key={key}>
                                              <label className={lbl}>{label}</label>
                                              <input type="text" value={editRecipient[key]} placeholder={ph} className={fld}
                                                onChange={e => setEditRecipient(r => r ? { ...r, [key]: e.target.value } : r)} />
                                            </div>
                                          ))}
                                        </div>
                                      </div>

                                      {/* ── Amounts — the rows the PDF actually prints ── */}
                                      <div>
                                        <p className="text-xs font-bold text-gray-700 mb-2">
                                          Amounts
                                          <span className="font-normal text-gray-400">
                                            {' — '}
                                            {editAmounts.mode === 'adhoc'    ? 'the individual positions on this bill; netto per row, VAT per row'
                                             : editAmounts.mode === 'catering' ? 'Pauschale — the positions listed, plus the net total charged'
                                             : editAmounts.mode === 'monthly'  ? 'the line items on this bill'
                                             : 'enter the gross figures; netto, MwSt and totals are calculated'}
                                          </span>
                                        </p>

                                        {editAmounts.mode === 'adhoc' && (
                                          <div className="space-y-1.5">
                                            {editAmounts.adHocLines.map((ln, i) => (
                                              <div key={i} className="flex items-center gap-2">
                                                <input type="text" value={ln.description} placeholder="Description"
                                                  className={fldRow + ' flex-1 min-w-0'}
                                                  onChange={e => setEditAmounts(a => a ? { ...a, adHocLines: a.adHocLines.map((x, j) => j === i ? { ...x, description: e.target.value } : x) } : a)} />
                                                <input type="number" step="0.01" value={ln.amountNetto} placeholder="Netto"
                                                  className={fldRow + ' w-28 flex-none text-right'}
                                                  onChange={e => setEditAmounts(a => a ? { ...a, adHocLines: a.adHocLines.map((x, j) => j === i ? { ...x, amountNetto: e.target.value } : x) } : a)} />
                                                <div className="flex gap-1">
                                                  {([0, 7, 19, 'event'] as const).map(v => (
                                                    <button key={v} type="button"
                                                      title={v === 'event' ? 'Event-Pauschale — 70% Essen (7%), 30% Getränke (19%)' : v === 0 ? 'Ohne MwSt' : undefined}
                                                      onClick={() => setEditAmounts(a => a ? { ...a, adHocLines: a.adHocLines.map((x, j) => j === i ? { ...x, vat: v } : x) } : a)}
                                                      className={`px-2 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                                                        ln.vat === v ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                                                      }`}>{v === 'event' ? 'Event' : `${v}%`}</button>
                                                  ))}
                                                </div>
                                                <button type="button" title="Remove this position"
                                                  onClick={() => setEditAmounts(a => a ? { ...a, adHocLines: a.adHocLines.filter((_, j) => j !== i) } : a)}
                                                  className="text-gray-300 hover:text-red-500 transition-colors">
                                                  <Trash2 size={13} />
                                                </button>
                                              </div>
                                            ))}
                                            <button type="button"
                                              onClick={() => setEditAmounts(a => a ? { ...a, adHocLines: [...a.adHocLines, { description: '', amountNetto: '', vat: 19 as 7 | 19 }] } : a)}
                                              className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 transition-colors">
                                              + Add position
                                            </button>
                                            <div className="w-40 pt-1">
                                              <label className={lbl}>Trinkgeld (€)</label>
                                              <input type="number" step="0.01" value={editAmounts.trinkgeld} className={fld}
                                                onChange={e => setA('trinkgeld', e.target.value)} />
                                            </div>
                                          </div>
                                        )}

                                        {editAmounts.mode === 'catering' && (
                                          <div className="space-y-2">
                                            <div>
                                              <label className={lbl}>Description (printed above the positions)</label>
                                              <textarea rows={2} value={editAmounts.cateringDescription}
                                                className={fld + ' resize-none'}
                                                onChange={e => setEditAmounts(a => a ? { ...a, cateringDescription: e.target.value } : a)} />
                                            </div>
                                            <div className="space-y-1.5">
                                              {editAmounts.cateringLines.map((ln, i) => (
                                                <div key={i} className="flex items-center gap-2">
                                                  <input type="text" value={ln.description} placeholder="Position"
                                                    className={fldRow + ' flex-1 min-w-0'}
                                                    onChange={e => setEditAmounts(a => a ? { ...a, cateringLines: a.cateringLines.map((x, j) => j === i ? { ...x, description: e.target.value } : x) } : a)} />
                                                  <input type="number" step="0.01" value={ln.amount} placeholder="Betrag"
                                                    className={fldRow + ' w-32 flex-none text-right'}
                                                    onChange={e => setEditAmounts(a => a ? { ...a, cateringLines: a.cateringLines.map((x, j) => j === i ? { ...x, amount: e.target.value } : x) } : a)} />
                                                  <button type="button" title="Remove this position"
                                                    onClick={() => setEditAmounts(a => a ? { ...a, cateringLines: a.cateringLines.filter((_, j) => j !== i) } : a)}
                                                    className="text-gray-300 hover:text-red-500 transition-colors">
                                                    <Trash2 size={13} />
                                                  </button>
                                                </div>
                                              ))}
                                              <button type="button"
                                                onClick={() => setEditAmounts(a => a ? { ...a, cateringLines: [...a.cateringLines, { description: '', amount: '' }] } : a)}
                                                className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 transition-colors">
                                                + Add position
                                              </button>
                                            </div>
                                            <div className="w-48">
                                              <label className={lbl}>Gesamt Netto (€)</label>
                                              <input type="number" step="0.01" value={editAmounts.cateringNetto} className={fld}
                                                onChange={e => setEditAmounts(a => a ? { ...a, cateringNetto: e.target.value } : a)} />
                                            </div>
                                          </div>
                                        )}

                                        {editAmounts.mode === 'monthly' && (
                                          <div className="space-y-1.5">
                                            {editAmounts.lineItems.map((ln, i) => (
                                              <div key={i} className="flex items-center gap-2">
                                                <input type="number" step="1" value={ln.qty} placeholder="Menge"
                                                  className={fldRow + ' w-20 flex-none text-right'}
                                                  onChange={e => setEditAmounts(a => a ? { ...a, lineItems: a.lineItems.map((x, j) => j === i ? { ...x, qty: e.target.value } : x) } : a)} />
                                                <input type="text" value={ln.item} placeholder="Artikel"
                                                  className={fldRow + ' flex-1 min-w-0'}
                                                  onChange={e => setEditAmounts(a => a ? { ...a, lineItems: a.lineItems.map((x, j) => j === i ? { ...x, item: e.target.value } : x) } : a)} />
                                                <input type="number" step="0.01" value={ln.unitPrice} placeholder="Einzelpreis"
                                                  className={fldRow + ' w-28 flex-none text-right'}
                                                  onChange={e => setEditAmounts(a => a ? { ...a, lineItems: a.lineItems.map((x, j) => j === i ? { ...x, unitPrice: e.target.value } : x) } : a)} />
                                                <button type="button" title="Remove this line"
                                                  onClick={() => setEditAmounts(a => a ? { ...a, lineItems: a.lineItems.filter((_, j) => j !== i) } : a)}
                                                  className="text-gray-300 hover:text-red-500 transition-colors">
                                                  <Trash2 size={13} />
                                                </button>
                                              </div>
                                            ))}
                                            <button type="button"
                                              onClick={() => setEditAmounts(a => a ? { ...a, lineItems: [...a.lineItems, { qty: '1', item: '', unitPrice: '' }] } : a)}
                                              className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 transition-colors">
                                              + Add line
                                            </button>
                                          </div>
                                        )}

                                        {editAmounts.mode === 'dinner' && (
                                          <>
                                            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                                              <div>
                                                <label className={lbl}>Essen Brutto (€)</label>
                                                <input type="number" step="0.01" value={editAmounts.essenBrutto} className={fld}
                                                  onChange={e => setA('essenBrutto', e.target.value)} />
                                              </div>
                                              <div>
                                                <label className={lbl}>Getränke Brutto (€)</label>
                                                <input type="number" step="0.01" value={editAmounts.getraenkeBrutto} className={fld}
                                                  onChange={e => setA('getraenkeBrutto', e.target.value)} />
                                              </div>
                                              <div>
                                                <label className={lbl}>MwSt Essen (%)</label>
                                                <input type="number" step="0.1" value={editAmounts.mwstEssenPct} className={fld}
                                                  onChange={e => setA('mwstEssenPct', e.target.value)} />
                                              </div>
                                              <div>
                                                <label className={lbl}>MwSt Getränke (%)</label>
                                                <input type="number" step="0.1" value={editAmounts.mwstGetraenkePct} className={fld}
                                                  onChange={e => setA('mwstGetraenkePct', e.target.value)} />
                                              </div>
                                              <div>
                                                <label className={lbl}>Trinkgeld (€)</label>
                                                <input type="number" step="0.01" value={editAmounts.trinkgeld} className={fld}
                                                  onChange={e => setA('trinkgeld', e.target.value)} />
                                              </div>
                                            </div>
                                            <label className="flex items-center gap-2 mt-2 text-xs text-gray-600 cursor-pointer">
                                              <input type="checkbox" checked={editAmounts.compactTotals}
                                                onChange={e => setA('compactTotals', e.target.checked)}
                                                className="w-3.5 h-3.5 accent-[#1B5E20]" />
                                              Hide the Essen / Getränke split on the PDF
                                            </label>
                                          </>
                                        )}
                                      </div>

                                      {/* ── Calculated, read-only: exactly what the PDF will print ── */}
                                      <div>
                                        <p className="text-xs font-bold text-gray-700 mb-2">Calculated — this is what the PDF will show</p>
                                        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                                          <table className="w-full text-xs">
                                            <tbody>
                                              {d.rows.filter(([, , show]) => show).map(([label, value], i, arr) => (
                                                <tr key={label} className={i === arr.length - 1 ? 'bg-gray-50 font-bold' : 'border-b border-gray-100'}>
                                                  <td className="px-3 py-1.5 text-gray-600">{label}</td>
                                                  <td className="px-3 py-1.5 text-right tabular-nums text-gray-900">{fmt(round2(value))}</td>
                                                </tr>
                                              ))}
                                            </tbody>
                                          </table>
                                        </div>
                                      </div>

                                      <div className="flex items-center gap-2">
                                        <button onClick={saveEditAndUpdatePdf} disabled={savingEdit || regenerating}
                                          title="Save these details and rebuild the stored PDF from them"
                                          className="flex items-center gap-1.5 px-3 py-1.5 bg-[#1B5E20] text-white text-xs font-bold rounded-lg hover:bg-[#2E7D32] disabled:opacity-50 transition-colors">
                                          {regenerating ? <Loader2 size={12} className="animate-spin" /> : <FileText size={12} />}
                                          {regenerating ? 'Saving & rebuilding PDF…' : 'Save & update PDF'}
                                        </button>
                                        <button onClick={() => { setEditingId(null); setEditDraft(null); setEditRecipient(null); setEditAmounts(null); }}
                                          className="px-3 py-1.5 text-xs font-semibold text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg bg-white transition-colors">
                                          Cancel
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })() : (
                                  /* Legacy bills created before the PDF layout was stored: the
                                     document cannot be rebuilt, so only the table row is editable. */
                                  <div className="space-y-3">
                                    <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                                      This invoice was created before the PDF layout was stored, so its PDF cannot be
                                      rebuilt. Changes here update the table only.
                                    </p>
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                      {([
                                        { label: 'Customer',       field: 'customer_name'  as keyof OutgoingBill, type: 'text' },
                                        { label: 'Invoice Number', field: 'invoice_number' as keyof OutgoingBill, type: 'text' },
                                        { label: 'Invoice Date',   field: 'invoice_date'   as keyof OutgoingBill, type: 'date' },
                                        { label: 'Event Date',     field: 'event_date'     as keyof OutgoingBill, type: 'date' },
                                      ]).map(({ label, field, type }) => (
                                        <div key={field}>
                                          <label className="block text-xs font-semibold text-gray-500 mb-1">{label}</label>
                                          <input type={type} value={(editDraft as any)[field] ?? ''}
                                            onChange={(e) => setEditDraft((x) => x ? { ...x, [field]: e.target.value || null } : x)}
                                            className="w-full border border-gray-200 rounded-lg px-2.5 py-1.5 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-indigo-300" />
                                        </div>
                                      ))}
                                    </div>
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                      {([
                                        { label: 'Net Total (€)',     field: 'net_total'     as keyof OutgoingBill },
                                        { label: 'Gross Total (€)',   field: 'gross_total'   as keyof OutgoingBill },
                                        { label: 'Tips (€)',          field: 'tips'          as keyof OutgoingBill },
                                        { label: 'Total Payable (€)', field: 'total_payable' as keyof OutgoingBill },
                                      ]).map(({ label, field }) => (
                                        <div key={field}>
                                          <label className="block text-xs font-semibold text-gray-500 mb-1">{label}</label>
                                          <input type="number" step="0.01" value={(editDraft as any)[field] ?? 0}
                                            onChange={(e) => setEditDraft((x) => x ? { ...x, [field]: parseFloat(e.target.value) || 0 } : x)}
                                            className="w-full border border-gray-200 rounded-lg px-2.5 py-1.5 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-indigo-300" />
                                        </div>
                                      ))}
                                    </div>
                                    <div className="flex items-center gap-2">
                                      <button onClick={saveEdit} disabled={savingEdit}
                                        className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 text-white text-xs font-bold rounded-lg hover:bg-indigo-700 disabled:opacity-50 transition-colors">
                                        {savingEdit ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                                        {savingEdit ? 'Saving…' : 'Save Changes'}
                                      </button>
                                      <button onClick={() => { setEditingId(null); setEditDraft(null); setEditRecipient(null); setEditAmounts(null); }}
                                        className="px-3 py-1.5 text-xs font-semibold text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg bg-white transition-colors">
                                        Cancel
                                      </button>
                                    </div>
                                  </div>
                                )}
    </>
    );
  };


  return (
    <div>
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">{t('bills.outgoingTitle')}</h1>
          <p className="text-sm text-gray-500 mt-0.5">{t('bills.outgoingSubtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          {canViewAll && sortedBills.length > 0 && (
            <button
              onClick={handleExport}
              className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-white text-gray-600 border border-gray-300 text-sm font-semibold rounded-xl hover:bg-gray-50 transition-colors"
            >
              <FileDown size={15} />
              Export
            </button>
          )}
          {canViewAll && (
            <button
              onClick={checkPayments}
              disabled={payChecking}
              title="Look through the uploaded cash flows for payments against the outstanding invoices"
              className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-white text-blue-700 border border-blue-300 text-sm font-semibold rounded-xl hover:bg-blue-50 transition-colors disabled:opacity-50"
            >
              {payChecking ? <Loader2 size={15} className="animate-spin" /> : <Banknote size={15} />}
              {payChecking ? 'Checking…' : 'Check for payment'}
            </button>
          )}
          <button
            onClick={() => { setDocKind('invoice'); setTab('create'); }}
            className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-white text-[#1B5E20] border border-[#1B5E20] text-sm font-semibold rounded-xl hover:bg-green-50 transition-colors"
          >
            <FilePlus size={15} />
            Create Bill
          </button>
          <button
            onClick={() => { setDocKind('bewirtung'); setInputMode('adhoc'); setTab('create'); }}
            title="Bewirtungsbeleg — a receipt for an order that is already paid"
            className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-white text-violet-700 border border-violet-400 text-sm font-semibold rounded-xl hover:bg-violet-50 transition-colors"
          >
            <ReceiptText size={15} />
            Create BewBel
          </button>
          {canViewAll && (
            <button
              onClick={() => { setTab('upload'); setTimeout(() => fileInputRef.current?.click(), 100); }}
              className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 py-2 bg-[#1B5E20] text-white text-sm font-semibold rounded-xl hover:bg-[#2E7D32] transition-colors"
            >
              <Upload size={15} />
              Upload Invoice
            </button>
          )}
        </div>
      </div>

      {/* ── What the bank already paid ── */}
      {payMatches && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setPayMatches(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl max-h-[86vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="px-6 py-4 border-b border-gray-100 flex items-start justify-between">
              <div>
                <h2 className="font-bold text-gray-900">Payments found</h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  {payMatches.length === 0
                    ? 'No credit in the cash flows matches an invoice that is still open or missing its payment.'
                    : `${payMatches.length} invoice${payMatches.length === 1 ? '' : 's'} matched to a payment in the cash flows · the confident ones are ticked`}
                </p>
              </div>
              <button onClick={() => setPayMatches(null)} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
            </div>

            {payMatches.length > 0 && (
              <div className="overflow-y-auto flex-1">
                <table className="w-full text-xs">
                  <thead className="bg-gray-50 sticky top-0 border-b border-gray-200">
                    <tr>
                      <th className="px-3 py-2 w-8">
                        <input type="checkbox"
                          checked={paySel.size === payMatches.length && payMatches.length > 0}
                          onChange={e => setPaySel(e.target.checked ? new Set(payMatches.map(m => m.billId)) : new Set())}
                          className="w-4 h-4 accent-green-600" />
                      </th>
                      <th className="px-3 py-2 text-left font-semibold text-gray-500 uppercase tracking-wide">Rechnung</th>
                      <th className="px-3 py-2 text-left font-semibold text-gray-500 uppercase tracking-wide">Kunde</th>
                      <th className="px-3 py-2 text-right font-semibold text-gray-500 uppercase tracking-wide">Betrag</th>
                      <th className="px-3 py-2 text-left font-semibold text-gray-500 uppercase tracking-wide">Zahlungseingang</th>
                      <th className="px-3 py-2 text-left font-semibold text-gray-500 uppercase tracking-wide">Warum</th>
                    </tr>
                  </thead>
                  <tbody>
                    {payMatches.map(m => (
                      <tr key={m.billId} className={`border-b border-gray-50 ${paySel.has(m.billId) ? 'bg-green-50/40' : ''}`}>
                        <td className="px-3 py-2">
                          <input type="checkbox" checked={paySel.has(m.billId)}
                            onChange={e => setPaySel(sel => {
                              const n = new Set(sel);
                              if (e.target.checked) n.add(m.billId); else n.delete(m.billId);
                              return n;
                            })}
                            className="w-4 h-4 accent-green-600" />
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span className="font-semibold text-gray-800">{m.invoiceNumber ?? '—'}</span>
                          {m.alreadyPaid && (
                            <span title="Already marked paid — applying links the payment to it"
                              className="ml-1.5 text-[10px] font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded px-1">
                              bereits bezahlt
                            </span>
                          )}
                          <span className="block text-[10px] text-gray-400">{fmtDate(m.invoiceDate)}</span>
                        </td>
                        <td className="px-3 py-2 text-gray-700 max-w-[200px] truncate">{m.customerName}</td>
                        <td className="px-3 py-2 text-right tabular-nums font-semibold text-gray-900 whitespace-nowrap">
                          {fmt(m.amount)}
                          {m.paidAmount !== undefined && m.paidAmount !== m.amount && (
                            <span className="block text-[10px] font-normal text-amber-700">erhalten {fmt(m.paidAmount)}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span className="text-gray-700">{fmtDate(m.txDate)}</span>
                          <span className="text-gray-300 ml-1">
                            {m.daysAfter >= 0 ? `+${m.daysAfter}d` : `${m.daysAfter}d`}
                          </span>
                          <span className="block text-[10px] text-gray-400 max-w-[220px] truncate">{m.txCounterparty}</span>
                        </td>
                        <td className="px-3 py-2">
                          {m.confident
                            ? <span className="text-[10px] text-green-700">{m.reasons.join(' · ')}</span>
                            : <span className="text-[10px] text-amber-700">
                                {m.reasons.join(' · ')} — nothing names the invoice or the payer, so check this one
                              </span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-end gap-2">
              {payError && <span className="mr-auto text-xs text-red-600">{payError}</span>}
              <button onClick={() => setPayMatches(null)}
                className="px-4 py-2 text-xs font-semibold border border-gray-200 rounded-lg text-gray-500 hover:bg-gray-50">
                Schliessen
              </button>
              <button onClick={applyPayments} disabled={paySel.size === 0 || payApplying}
                className="flex items-center gap-2 px-5 py-2 text-xs font-bold bg-[#1B5E20] text-white rounded-lg hover:bg-[#2E7D32] disabled:opacity-40">
                {payApplying ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                Link {paySel.size} payment{paySel.size === 1 ? '' : 's'} · mark Paid
              </button>
            </div>
          </div>
        </div>
      )}

      {payError && !payMatches && (
        <div className="mb-4 px-4 py-2.5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{payError}</div>
      )}

      {/* Tabs */}
      <div className="border-b border-gray-200 mb-6">
        <nav className="flex gap-6">
          {canViewAll && (
            <button onClick={() => setTab('bills')}
              className={`flex items-center gap-2 pb-3 text-sm font-semibold border-b-2 transition-colors ${
                tab === 'bills' ? 'border-[#1B5E20] text-[#1B5E20]' : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}
            >
              <Banknote size={14} />
              All Invoices
              {bills.length > 0 && (
                <span className="bg-gray-100 text-gray-600 text-xs font-bold px-1.5 py-0.5 rounded-full">{bills.length}</span>
              )}
            </button>
          )}
          {(tab === 'upload' || tab === 'create') && (
            <button onClick={() => setTab(tab)}
              className="flex items-center gap-2 pb-3 text-sm font-semibold border-b-2 border-[#1B5E20] text-[#1B5E20]"
            >
              {tab === 'upload' ? <><Upload size={14} /> Upload{activeCount > 0 && <span className="bg-[#1B5E20] text-white text-xs font-bold px-1.5 py-0.5 rounded-full">{activeCount}</span>}</> : <><FilePlus size={14} /> Create Bill</>}
            </button>
          )}
        </nav>
      </div>

      {/* ═══════ UPLOAD TAB ═══════ */}
      {tab === 'upload' && (
        <div className="space-y-5">
          <div
            onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            className={`border-2 border-dashed rounded-xl p-10 text-center cursor-pointer transition-colors ${
              isDragging ? 'border-[#1B5E20] bg-green-50' : 'border-gray-200 bg-white hover:border-gray-300'
            }`}
          >
            <Upload className={`mx-auto mb-3 ${isDragging ? 'text-[#1B5E20]' : 'text-gray-300'}`} size={36} />
            <p className="text-sm font-semibold text-gray-600 mb-1">Drop outgoing invoice PDFs here</p>
            <p className="text-xs text-gray-400 mb-4">or click to browse — Claude will extract all fields automatically</p>
            <span className="px-5 py-2 bg-[#1B5E20] text-white rounded-lg text-xs font-bold inline-block">Browse Files</span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,application/pdf"
              multiple
              className="hidden"
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                if (files.length) processFiles(files);
                e.target.value = '';
              }}
            />
          </div>

          {queue.length > 0 && (
            <div className="space-y-3">
              {doneCount > 0 && (
                <div className="space-y-2">
                  {blockedCount > 0 && (
                    <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-2.5 text-sm text-red-700">
                      <AlertCircle size={15} className="flex-shrink-0" />
                      <span>
                        <span className="font-bold">{blockedCount} invoice{blockedCount !== 1 ? 's' : ''}</span>
                        {' '}missing <span className="font-semibold">Location</span> and/or <span className="font-semibold">Shift Type</span> — click Review to complete them before saving.
                      </span>
                    </div>
                  )}
                  <div className={`flex items-center justify-between rounded-xl px-4 py-3 border ${readyCount > 0 ? 'bg-green-50 border-green-200' : 'bg-gray-50 border-gray-200'}`}>
                    <p className="text-sm font-semibold text-green-800">
                      {readyCount > 0
                        ? <>{readyCount} invoice{readyCount !== 1 ? 's' : ''} ready to save</>
                        : <span className="text-gray-500">No invoices ready yet — fill in required fields above</span>
                      }
                      {savedCount > 0 && <span className="text-green-600 font-normal"> · {savedCount} already saved</span>}
                    </p>
                    <button onClick={saveAll} disabled={savingAll || readyCount === 0}
                      className="flex items-center gap-2 px-4 py-2 bg-[#1B5E20] text-white text-sm font-bold rounded-lg hover:bg-[#2E7D32] disabled:opacity-50 transition-colors">
                      {savingAll ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                      {savingAll ? 'Saving…' : `Save ${readyCount > 0 ? readyCount : 'All'}`}
                    </button>
                  </div>
                </div>
              )}

              {queue.map((item) => {
                const missingFields = item.status === 'done' && !item.saved && (
                  !item.data?.issuing_location || !item.data?.shift_type
                );
                const missingList = item.status === 'done' && !item.saved ? [
                  !item.data?.issuing_location && 'Location',
                  !item.data?.shift_type       && 'Shift Type',
                ].filter(Boolean).join(' & ') : '';
                return (
                <div key={item.id}
                  className={`bg-white border rounded-xl overflow-hidden shadow-sm ${
                    item.saved        ? 'border-green-200 opacity-60' :
                    missingFields     ? 'border-red-200' :
                    'border-gray-200'
                  }`}>
                  <div className="flex items-center gap-3 px-4 py-3">
                    <div className="flex-shrink-0">
                      {item.status === 'uploading'  && <Loader2      size={18} className="text-gray-400 animate-spin" />}
                      {item.status === 'waiting'    && <Clock        size={18} className="text-gray-300" />}
                      {item.status === 'extracting' && <Loader2      size={18} className="text-blue-500 animate-spin" />}
                      {item.status === 'done' && !item.saved && !missingFields && <FileCheck    size={18} className="text-green-500" />}
                      {item.status === 'done' && !item.saved &&  missingFields && <AlertCircle  size={18} className="text-red-400" />}
                      {item.status === 'done' &&  item.saved && <CheckCircle2 size={18} className="text-green-400" />}
                      {item.status === 'error'      && <AlertCircle  size={18} className="text-red-400" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-xs text-gray-400 truncate">{item.fileName}</p>
                      {item.status === 'uploading'  && <p className="text-sm text-gray-400">Uploading…</p>}
                      {item.status === 'extracting' && <p className="text-sm font-semibold text-blue-600">Claude is reading…</p>}
                      {item.status === 'waiting'    && <p className="text-sm text-gray-400">Waiting…</p>}
                      {item.status === 'done' && item.data && (
                        <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5">
                          <p className="text-sm font-semibold text-gray-900">
                            {item.data.customer_name}
                            {item.data.invoice_number && <span className="ml-2 text-xs font-mono text-gray-400">#{item.data.invoice_number}</span>}
                            <span className="ml-2 text-[#1B5E20] font-bold">{fmt(item.data.total_payable)}</span>
                          </p>
                          {item.data.event_date && <span className="text-xs text-gray-400">Event: {fmtDate(item.data.event_date)}</span>}
                          {item.data.issuing_location
                            ? <span className="text-xs text-indigo-500">· {item.data.issuing_location}</span>
                            : !item.saved && <span className="text-xs font-semibold text-red-500 bg-red-50 px-1.5 py-0.5 rounded">No Location</span>
                          }
                          {item.data.shift_type
                            ? <span className={`text-xs font-semibold px-1.5 py-0.5 rounded ${item.data.shift_type === 'lunch' ? 'bg-amber-50 text-amber-700' : 'bg-blue-50 text-blue-700'}`}>
                                {item.data.shift_type === 'lunch' ? '☀️ Lunch' : '🌙 Dinner'}
                              </span>
                            : !item.saved && <span className="text-xs font-semibold text-red-500 bg-red-50 px-1.5 py-0.5 rounded">No Shift Type</span>
                          }
                          {item.saved && <span className="text-xs text-green-500">✓ Saved</span>}
                        </div>
                      )}
                      {item.status === 'error' && <p className="text-sm text-red-500">{item.error}</p>}
                    </div>
                    <div className="flex items-center gap-2 flex-shrink-0">
                      {item.status === 'done' && !item.saved && (
                        <button
                          onClick={() => setExpandedId(expandedId === item.id ? null : item.id)}
                          className={`flex items-center gap-1 text-xs font-semibold px-2 py-1 border rounded-lg transition-colors ${
                            missingFields
                              ? 'text-red-600 border-red-300 bg-red-50 hover:bg-red-100'
                              : 'text-gray-500 border-gray-200 hover:text-gray-700'
                          }`}
                        >
                          {expandedId === item.id ? 'Hide' : missingFields ? `⚠ Fill ${missingList}` : 'Review'}
                          <ChevronDown size={12} className={`transition-transform ${expandedId === item.id ? 'rotate-180' : ''}`} />
                        </button>
                      )}
                      <button onClick={() => removeFromQueue(item.id)} className="text-gray-300 hover:text-red-400 transition-colors">
                        <X size={16} />
                      </button>
                    </div>
                  </div>

                  {/* Review form */}
                  {expandedId === item.id && item.data && (
                    <div className="border-t border-gray-100 px-4 py-4 bg-gray-50 space-y-4">

                      {/* ── REQUIRED FIELDS (top, prominent) ── */}
                      <div className={`rounded-lg border-2 p-3 space-y-3 ${
                        !item.data.issuing_location || !item.data.shift_type
                          ? 'border-red-300 bg-red-50'
                          : 'border-green-300 bg-green-50'
                      }`}>
                        <p className={`text-xs font-bold uppercase tracking-wide ${
                          !item.data.issuing_location || !item.data.shift_type ? 'text-red-600' : 'text-green-700'
                        }`}>
                          {!item.data.issuing_location || !item.data.shift_type
                            ? '⚠ Required — fill in before saving'
                            : '✓ Required fields complete'}
                        </p>
                        <div className="grid grid-cols-2 gap-3">
                          {/* Location */}
                          <div>
                            <label className="block text-xs font-semibold text-gray-600 mb-1">
                              Issuing Location <span className="text-red-500">*</span>
                            </label>
                            <div className="relative">
                              <select value={item.data.issuing_location ?? ''}
                                onChange={(e) => updateField(item.id, 'issuing_location', e.target.value || null)}
                                className={`w-full border rounded-lg px-2.5 py-1.5 text-xs text-gray-900 bg-white focus:outline-none focus:ring-2 appearance-none pr-6 ${
                                  !item.data.issuing_location
                                    ? 'border-red-300 focus:ring-red-300'
                                    : 'border-gray-200 focus:ring-[#1B5E20]/30'
                                }`}>
                                <option value="">— Select location —</option>
                                {LOCATIONS.map((l) => <option key={l}>{l}</option>)}
                              </select>
                              <ChevronDown size={12} className="absolute right-2 top-2 text-gray-400 pointer-events-none" />
                            </div>
                          </div>
                          {/* Shift Type */}
                          <div>
                            <label className="block text-xs font-semibold text-gray-600 mb-1">
                              Shift Type <span className="text-red-500">*</span>
                            </label>
                            <div className="flex gap-2">
                              {(['lunch', 'dinner'] as const).map((s) => (
                                <button key={s}
                                  onClick={() => updateField(item.id, 'shift_type', item.data!.shift_type === s ? null : s)}
                                  className={`flex-1 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                                    item.data!.shift_type === s
                                      ? s === 'lunch'
                                        ? 'bg-amber-500 text-white border-amber-500'
                                        : 'bg-blue-600 text-white border-blue-600'
                                      : 'bg-white text-gray-500 border-gray-200 hover:border-gray-400'
                                  }`}>
                                  {s === 'lunch' ? '☀️ Lunch' : '🌙 Dinner'}
                                </button>
                              ))}
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* ── Standard fields ── */}
                      <div className="grid grid-cols-4 gap-3">
                        {([
                          { label: 'Customer',       field: 'customer_name'  as keyof Extracted, type: 'text' },
                          { label: 'Invoice Number', field: 'invoice_number' as keyof Extracted, type: 'text' },
                          { label: 'Invoice Date',   field: 'invoice_date'   as keyof Extracted, type: 'date' },
                          { label: 'Event Date',     field: 'event_date'     as keyof Extracted, type: 'date' },
                        ]).map(({ label, field, type }) => (
                          <div key={field}>
                            <label className="block text-xs font-semibold text-gray-500 mb-1">{label}</label>
                            <input type={type} value={(item.data as any)[field] ?? ''}
                              onChange={(e) => updateField(item.id, field, e.target.value || null)}
                              className="w-full border border-gray-200 rounded-lg px-2.5 py-1.5 text-xs text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30" />
                          </div>
                        ))}
                      </div>
                      <div className="grid grid-cols-4 gap-3">
                        {([
                          { label: 'Net Food (€)',    field: 'net_food'    as keyof Extracted },
                          { label: 'Net Drinks (€)',  field: 'net_drinks'  as keyof Extracted },
                          { label: 'Net Total (€)',   field: 'net_total'   as keyof Extracted },
                          { label: 'VAT 7% (€)',      field: 'vat_7'       as keyof Extracted },
                        ]).map(({ label, field }) => (
                          <div key={field}>
                            <label className="block text-xs font-semibold text-gray-500 mb-1">{label}</label>
                            <input type="number" step="0.01" value={(item.data as any)[field] ?? ''}
                              onChange={(e) => updateField(item.id, field, parseFloat(e.target.value) || 0)}
                              className="w-full border border-gray-200 rounded-lg px-2.5 py-1.5 text-xs text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30" />
                          </div>
                        ))}
                      </div>
                      <div className="grid grid-cols-4 gap-3">
                        {([
                          { label: 'VAT 19% (€)',      field: 'vat_19'       as keyof Extracted },
                          { label: 'Gross Total (€)',   field: 'gross_total'  as keyof Extracted },
                          { label: 'Tips (€)',          field: 'tips'         as keyof Extracted },
                          { label: 'Total Payable (€)', field: 'total_payable'as keyof Extracted },
                        ]).map(({ label, field }) => (
                          <div key={field}>
                            <label className="block text-xs font-semibold text-gray-500 mb-1">{label}</label>
                            <input type="number" step="0.01" value={(item.data as any)[field] ?? ''}
                              onChange={(e) => updateField(item.id, field, parseFloat(e.target.value) || 0)}
                              className="w-full border border-gray-200 rounded-lg px-2.5 py-1.5 text-xs text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30" />
                          </div>
                        ))}
                      </div>
                      <div className="grid grid-cols-4 gap-3 pt-2 border-t border-gray-200">
                        <div className="col-span-4">
                          <label className="block text-xs font-semibold text-gray-500 mb-1">Customer Address</label>
                          <input type="text" value={item.data.customer_address ?? ''}
                            onChange={(e) => updateField(item.id, 'customer_address', e.target.value || null)}
                            className="w-full border border-gray-200 rounded-lg px-2.5 py-1.5 text-xs text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30" />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
              })}

              <div className="flex justify-end pt-1">
                <button onClick={() => setQueue([])} className="text-xs text-gray-400 hover:text-red-500 transition-colors underline underline-offset-2">
                  Clear all
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ═══════ CREATE BILL TAB ═══════ */}
      {tab === 'create' && (
        <div className="max-w-3xl space-y-5">

          {/* Receipt import banner */}
          <div
            onDragOver={e => { e.preventDefault(); setPasteReady(true); }}
            onDragLeave={() => setPasteReady(false)}
            onDrop={e => {
              e.preventDefault();
              setPasteReady(false);
              const file = Array.from(e.dataTransfer.files)[0];
              if (file) handleReceiptFile(file);
            }}
            className={`bg-white rounded-xl border shadow-sm p-4 flex items-center justify-between gap-4 transition-colors ${
              pasteReady ? 'border-[#1B5E20] bg-green-50' : 'border-gray-200'
            }`}
          >
            <div>
              <p className="text-sm font-semibold text-gray-800">Import from receipt</p>
              <p className="text-xs text-gray-400 mt-0.5">
                Paste a screenshot with <kbd className="px-1 py-0.5 bg-gray-100 border border-gray-200 rounded text-[10px] font-mono text-gray-500">Ctrl</kbd>
                {' '}<kbd className="px-1 py-0.5 bg-gray-100 border border-gray-200 rounded text-[10px] font-mono text-gray-500">V</kbd>,
                drop an image here, or take a photo — amounts, VAT split and date are filled in automatically
              </p>
            </div>
            <div className="flex items-center gap-3 flex-shrink-0">
              {receiptDataUrl && (
                <button
                  type="button"
                  onClick={() => setIncludeReceipt(v => !v)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors ${
                    includeReceipt
                      ? 'bg-[#1B5E20] text-white border-[#1B5E20]'
                      : 'bg-white text-gray-600 border-gray-300 hover:border-gray-400'
                  }`}
                >
                  <FileCheck size={13} />
                  {includeReceipt ? 'Receipt on bill ✓' : 'Include receipt on bill'}
                </button>
              )}
              {receiptSuccess && (
                <span className="flex items-center gap-1.5 text-xs font-semibold text-green-600">
                  <CheckCircle2 size={14} /> Filled in!
                </span>
              )}
              <button
                type="button"
                onClick={() => receiptInputRef.current?.click()}
                disabled={extractingReceipt || extractingOrderbird}
                className="flex items-center gap-2 px-4 py-2 bg-[#1B5E20] text-white text-sm font-semibold rounded-lg hover:bg-[#2E7D32] disabled:opacity-60 transition-colors"
              >
                {extractingReceipt
                  ? <><Loader2 size={14} className="animate-spin" /> Reading…</>
                  : <><Camera size={14} /> Import Receipt</>
                }
              </button>
              <input
                ref={receiptInputRef}
                type="file"
                accept="image/*,application/pdf"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleReceiptFile(file);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => orderbirdInputRef.current?.click()}
                disabled={extractingReceipt || extractingOrderbird}
                className="flex items-center gap-2 px-4 py-2 bg-white text-[#1B5E20] text-sm font-semibold rounded-lg border-2 border-[#1B5E20] hover:bg-green-50 disabled:opacity-60 transition-colors"
              >
                {extractingOrderbird
                  ? <><Loader2 size={14} className="animate-spin" /> Reading…</>
                  : <><FileUp size={14} /> Import Orderbird</>
                }
              </button>
              <input
                ref={orderbirdInputRef}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleOrderbirdPdf(file);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => { setSummaryImages([]); setSummaryText(''); setSummaryOpen(true); }}
                disabled={extractingReceipt || extractingOrderbird || summaryReading}
                className="flex items-center gap-2 px-4 py-2 bg-white text-purple-700 text-sm font-semibold rounded-lg border-2 border-purple-600 hover:bg-purple-50 disabled:opacity-60 transition-colors"
              >
                {summaryReading ? <><Loader2 size={14} className="animate-spin" /> Reading…</> : <><ClipboardList size={14} /> Import Summary</>}
              </button>
            </div>
          </div>

          {/* What the summary asked for that the form cannot hold */}
          {summaryNotes.length > 0 && (
            <div className="bg-purple-50 border border-purple-200 rounded-xl p-4 text-sm text-purple-900 relative">
              <button type="button" onClick={() => setSummaryNotes([])} className="absolute top-3 right-3 text-purple-400 hover:text-purple-700"><X size={14} /></button>
              <p className="font-semibold mb-1.5">From the summary — please check</p>
              <ul className="list-disc pl-5 space-y-0.5">{summaryNotes.map((n, i) => <li key={i}>{n}</li>)}</ul>
            </div>
          )}

          {summaryOpen && (
            <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !summaryReading && setSummaryOpen(false)}>
              <div className="bg-white rounded-2xl shadow-xl w-full max-w-xl p-6 space-y-4" onClick={e => e.stopPropagation()}
                onDragOver={e => e.preventDefault()}
                onDrop={e => { e.preventDefault(); void addSummaryFiles(Array.from(e.dataTransfer.files)); }}>
                <div className="flex items-center justify-between">
                  <h3 className="text-base font-bold text-gray-900">Import Summary</h3>
                  <button type="button" onClick={() => setSummaryOpen(false)} disabled={summaryReading} className="text-gray-400 hover:text-gray-700"><X size={18} /></button>
                </div>
                <p className="text-sm text-gray-500">Paste the summary as <strong>text</strong> into the box below — or paste screenshots with <kbd className="px-1 border rounded">Ctrl</kbd>+<kbd className="px-1 border rounded">V</kbd>, drop them here, or pick them. Everything is read together as one summary.</p>
                <textarea
                  value={summaryText}
                  onChange={e => setSummaryText(e.target.value)}
                  placeholder={'ABRECHNUNG – …\nRechnungsempfänger: …\nPositionen (netto): …'}
                  rows={8}
                  autoFocus
                  className="w-full border border-purple-200 rounded-xl p-3 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-purple-200"
                />
                <div className="flex flex-wrap gap-2 min-h-[56px] border-2 border-dashed border-purple-200 rounded-xl p-3">
                  {summaryImages.length === 0 && <span className="text-sm text-gray-400 m-auto">Screenshots (optional)</span>}
                  {summaryImages.map((im, i) => (
                    <div key={i} className="relative">
                      <img src={im.dataUrl} alt={`Screenshot ${i + 1}`} className="h-24 rounded border border-gray-200" />
                      <button type="button" onClick={() => setSummaryImages(prev => prev.filter((_, j) => j !== i))}
                        className="absolute -top-2 -right-2 bg-white rounded-full border border-gray-300 p-0.5 text-gray-500 hover:text-red-600"><X size={12} /></button>
                    </div>
                  ))}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <button type="button" onClick={() => summaryInputRef.current?.click()} className="text-sm font-semibold text-purple-700 hover:underline">Choose files…</button>
                  <input ref={summaryInputRef} type="file" accept="image/*" multiple className="hidden"
                    onChange={e => { void addSummaryFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
                  <button type="button" onClick={readSummary} disabled={(!summaryImages.length && !summaryText.trim()) || summaryReading}
                    className="flex items-center gap-2 px-4 py-2 bg-purple-600 text-white text-sm font-semibold rounded-lg hover:bg-purple-700 disabled:opacity-50">
                    {summaryReading ? <><Loader2 size={14} className="animate-spin" /> Reading…</> : <>Read and fill in</>}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Bill type */}
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
            <p className={labelCls}>Bill Type</p>
            <div className="flex gap-3">
              {(['dinner', 'monthly'] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => handleBillTypeChange(t)}
                  className={`flex-1 py-2.5 rounded-lg text-sm font-medium border transition-colors ${
                    billType === t
                      ? 'bg-[#1B5E20] text-white border-[#1B5E20]'
                      : 'bg-white text-gray-600 border-gray-200 hover:border-[#1B5E20]'
                  }`}
                >
                  {t === 'dinner' ? 'Dinner / Event' : 'Monthly Orders'}
                </button>
              ))}
              <button
                onClick={() => setStornoModal(true)}
                className={`flex-1 py-2.5 rounded-lg text-sm font-medium border transition-colors ${
                  billType === 'storno'
                    ? 'bg-red-600 text-white border-red-600'
                    : 'bg-white text-gray-600 border-gray-200 hover:border-red-400'
                }`}
              >
                Stornorechnung
              </button>
            </div>
            {billType === 'storno' && stornoSourceBill && (
              <div className="mt-3 flex items-center justify-between bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                <div>
                  <p className="text-xs font-semibold text-red-700">Cancelling invoice #{stornoSourceBill.invoice_number}</p>
                  <p className="text-xs text-red-500">{stornoSourceBill.customer_name} · {fmtDate(stornoSourceBill.invoice_date)}</p>
                </div>
                <button onClick={() => setStornoModal(true)} className="text-xs text-red-600 hover:underline ml-3 flex-shrink-0">
                  Change
                </button>
              </div>
            )}
          </div>

          {/* Invoice details */}
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
            <p className="text-sm font-bold text-gray-800 mb-4 pb-3 border-b border-gray-100">Invoice Details</p>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className={labelCls}>Invoice Number</label>
                <div className="flex items-center gap-2">
                  <input
                    className={invoiceNumberLocked
                      ? `${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-600 cursor-not-allowed select-none flex-1`
                      : `${inputCls} flex-1`}
                    readOnly={invoiceNumberLocked}
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => setInvoiceNumberLocked((l) => !l)}
                    className={`flex-shrink-0 px-3 py-2.5 text-xs font-semibold rounded-lg border transition-colors ${
                      invoiceNumberLocked
                        ? 'border-gray-300 text-gray-500 bg-white hover:bg-gray-50 hover:text-gray-700'
                        : 'border-[#1B5E20] text-[#1B5E20] bg-green-50 hover:bg-green-100'
                    }`}
                  >
                    {invoiceNumberLocked ? 'Edit' : 'Lock'}
                  </button>
                </div>
              </div>
              <div>
                <label className={labelCls}>Invoice Date (DD.MM.YYYY)</label>
                <input className={inputCls} placeholder={today()}
                  value={billDate} onChange={(e) => setBillDate(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>Event Date (DD.MM.YYYY)</label>
                <input className={inputCls} placeholder="e.g. 27.01.2026"
                  value={billEventDate} onChange={(e) => setBillEventDate(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>Event Location</label>
                <div className="relative">
                  <select
                    className={`${inputCls} appearance-none pr-8`}
                    value={billIssuingLoc}
                    onChange={(e) => setBillIssuingLoc(e.target.value)}
                  >
                    <option value="">— Select location —</option>
                    {LOCATIONS.map((l) => <option key={l}>{l}</option>)}
                  </select>
                  <ChevronDown size={14} className="absolute right-3 top-2.5 text-gray-400 pointer-events-none" />
                </div>
              </div>
            </div>
          </div>

          {/* Recipient */}
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
            <p className="text-sm font-bold text-gray-800 mb-4 pb-3 border-b border-gray-100">Recipient</p>
            <div className="space-y-3">

              {/* CRM customer search */}
              <div ref={crmRef} className="relative">
                <div className="flex items-center justify-between mb-1">
                  <label className={labelCls} style={{marginBottom:0}}>Search Saved Customers</label>
                  <button type="button" onClick={openRegistry}
                    className="flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-800 transition-colors">
                    <BookOpen size={13} />
                    Client Registry
                  </button>
                </div>
                <div className="relative">
                  <input
                    className={`${inputCls} pl-8`}
                    placeholder="Type company name to search…"
                    value={customerQuery}
                    onChange={(e) => { setCustomerQuery(e.target.value); setShowSuggestions(true); }}
                    onFocus={() => { if (customerSuggestions.length) setShowSuggestions(true); }}
                  />
                  <svg className="absolute left-2.5 top-3 text-gray-400 pointer-events-none" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
                </div>
                {showSuggestions && customerSuggestions.length > 0 && (
                  <div className="absolute z-50 top-full mt-1 left-0 right-0 bg-white border border-gray-200 rounded-xl shadow-lg overflow-hidden">
                    {customerSuggestions.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onMouseDown={() => applyCustomer(c)}
                        className="w-full text-left px-4 py-2.5 hover:bg-gray-50 border-b border-gray-100 last:border-0 transition-colors"
                      >
                        <p className="text-sm font-semibold text-gray-800">{c.company_name}</p>
                        <p className="text-xs text-gray-400 mt-0.5">
                          {[c.street, c.postcode, c.city].filter(Boolean).join(', ')}
                        </p>
                      </button>
                    ))}
                  </div>
                )}
                {showSuggestions && customerQuery.length >= 2 && customerSuggestions.length === 0 && (
                  <div className="absolute z-50 top-full mt-1 left-0 right-0 bg-white border border-gray-200 rounded-xl shadow-lg px-4 py-3 text-xs text-gray-400">
                    No saved customers match — fill in details below to save on generate.
                  </div>
                )}
              </div>

              <div>
                <label className={labelCls}>Rechnungsempfänger *</label>
                <input className={inputCls} placeholder="e.g. KIA Europe GmbH"
                  value={company} onChange={(e) => setCompany(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>Contact Name (optional)</label>
                <input className={inputCls} placeholder="e.g. Bimal Sahoo"
                  value={contactName} onChange={(e) => setContactName(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>Street Address *</label>
                <input className={inputCls} placeholder="e.g. Theodor-Heuss-Allee 11"
                  value={street} onChange={(e) => setStreet(e.target.value)} />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className={labelCls}>Postcode *</label>
                  <input className={inputCls} placeholder="60486"
                    value={postcode} onChange={(e) => setPostcode(e.target.value)} />
                </div>
                <div className="col-span-2">
                  <label className={labelCls}>City *</label>
                  <input className={inputCls} placeholder="Frankfurt am Main"
                    value={city} onChange={(e) => setCity(e.target.value)} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelCls}>PO Number (optional)</label>
                  <input className={inputCls} placeholder="e.g. 2700061132"
                    value={poNumber} onChange={(e) => setPoNumber(e.target.value)} />
                </div>
                <div>
                  <label className={labelCls}>Att: (optional)</label>
                  <input className={inputCls} placeholder="e.g. Zara Hajiali"
                    value={att} onChange={(e) => setAtt(e.target.value)} />
                </div>
              </div>

              {/* Leistungsempfänger toggle */}
              {!showLeist ? (
                <button
                  type="button"
                  onClick={() => setShowLeist(true)}
                  className="text-xs text-[#1B5E20] hover:underline font-medium mt-1 text-left"
                >
                  + Add Leistungsempfänger
                </button>
              ) : (
                <div className="border border-dashed border-gray-300 rounded-xl p-4 space-y-3">
                  <div className="flex items-center justify-between mb-1">
                    <p className="text-xs font-semibold text-gray-600 uppercase tracking-wide">Leistungsempfänger</p>
                    <button
                      type="button"
                      onClick={() => { setShowLeist(false); setExtra(''); setLeistStreet(''); setLeistPostcode(''); setLeistCity(''); }}
                      className="text-xs text-gray-400 hover:text-red-500"
                    >
                      Remove
                    </button>
                  </div>
                  <div>
                    <label className={labelCls}>Company Name *</label>
                    <input className={inputCls} placeholder="e.g. GBT Deutschland GmbH"
                      value={extra} onChange={(e) => setExtra(e.target.value)} />
                  </div>
                  <div>
                    <label className={labelCls}>Street Address (optional)</label>
                    <input className={inputCls} placeholder="e.g. Solmsstraße 73"
                      value={leistStreet} onChange={(e) => setLeistStreet(e.target.value)} />
                  </div>
                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className={labelCls}>Postcode</label>
                      <input className={inputCls} placeholder="60486"
                        value={leistPostcode} onChange={(e) => setLeistPostcode(e.target.value)} />
                    </div>
                    <div className="col-span-2">
                      <label className={labelCls}>City</label>
                      <input className={inputCls} placeholder="Frankfurt am Main"
                        value={leistCity} onChange={(e) => setLeistCity(e.target.value)} />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Intro text */}
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
            <label className={labelCls}>Intro Text</label>
            <textarea
              className={`${inputCls} resize-none`}
              rows={3}
              value={introText}
              onChange={(e) => setIntroText(e.target.value)}
            />
          </div>

          {/* Monthly: line items */}
          {billType === 'monthly' && (
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
              <div className="flex items-center justify-between mb-4">
                <p className="text-sm font-bold text-gray-700">Line Items</p>
                <button onClick={addLineItem}
                  className="flex items-center gap-1.5 text-sm text-[#1B5E20] font-medium hover:underline">
                  <Plus size={14} /> Add row
                </button>
              </div>
              <div className="grid grid-cols-[50px_1fr_120px_90px_32px] gap-2 mb-2">
                {['Qty','Item','Unit Price €','Total',''].map((h) => (
                  <p key={h} className="text-xs font-semibold text-gray-400 uppercase">{h}</p>
                ))}
              </div>
              {lineItems.map((row, i) => (
                <div key={i} className="grid grid-cols-[50px_1fr_120px_90px_32px] gap-2 mb-2 items-center">
                  <input type="number" min="1" className={inputCls} value={row.qty}
                    onChange={(e) => updateLineItem(i, 'qty', e.target.value)} />
                  <input type="text" className={inputCls} placeholder="e.g. Chicken Burrito"
                    value={row.item} onChange={(e) => updateLineItem(i, 'item', e.target.value)} />
                  <input type="number" step="0.01" className={inputCls} placeholder="12.62"
                    value={row.unitPrice || ''} onChange={(e) => updateLineItem(i, 'unitPrice', e.target.value)} />
                  <div className={`${inputCls} bg-gray-50 text-right text-gray-700`}>
                    {fmtEur(row.qty * row.unitPrice)}
                  </div>
                  <button onClick={() => removeLineItem(i)} className="text-gray-300 hover:text-red-400">
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Dinner / Storno: amounts */}
          {(billType === 'dinner' || billType === 'storno') && (
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
              {/* Header + mode toggle */}
              <div className="flex items-center justify-between mb-4 pb-3 border-b border-gray-100">
                <div className="flex items-center gap-3">
                  <p className="text-sm font-bold text-gray-800">Amounts</p>
                  {receiptLineItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setValueDetailsOpen(true)}
                      className="text-xs font-semibold text-[#1B5E20] border border-[#1B5E20] px-2.5 py-1 rounded-lg hover:bg-green-50 transition-colors"
                    >
                      Value Details
                    </button>
                  )}
                </div>
                <div className="flex rounded-lg border border-gray-200 overflow-hidden text-xs font-semibold">
                  <button
                    type="button"
                    onClick={() => setInputMode('brutto')}
                    className={`px-3 py-1.5 transition-colors ${inputMode === 'brutto' ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                  >
                    Brutto → Netto
                  </button>
                  <button
                    type="button"
                    onClick={() => setInputMode('netto')}
                    className={`px-3 py-1.5 transition-colors border-l border-gray-200 ${inputMode === 'netto' ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                  >
                    Netto → Brutto
                  </button>
                  <button
                    type="button"
                    onClick={() => setInputMode('pauschale')}
                    className={`px-3 py-1.5 transition-colors border-l border-gray-200 ${inputMode === 'pauschale' ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                  >
                    Pauschale
                  </button>
                  <button
                    type="button"
                    onClick={() => setInputMode('catering')}
                    className={`px-3 py-1.5 transition-colors border-l border-gray-200 ${inputMode === 'catering' ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                  >
                    Catering
                  </button>
                  <button
                    type="button"
                    onClick={() => setInputMode('adhoc')}
                    className={`px-3 py-1.5 transition-colors border-l border-gray-200 ${inputMode === 'adhoc' ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                  >
                    Ad Hoc
                  </button>
                </div>
              </div>

              {/* Pauschale: single total input with brutto/netto sub-toggle */}
              {inputMode === 'pauschale' && (
                <div className="mb-4 p-3 bg-emerald-50 rounded-lg border border-emerald-200">
                  <div className="flex items-end gap-3">
                    <div className="flex-1">
                      <label className={labelCls}>Gesamtbetrag {pauschaleIsNetto ? 'Netto' : 'Brutto'} (€)</label>
                      <input
                        type={focusedField === 'pauschaleTotal' ? 'number' : 'text'}
                        step="0.01" min="0" className={inputCls} placeholder="0,00 €"
                        value={focusedField === 'pauschaleTotal' ? pauschaleTotal : (pauschaleN > 0 ? fmtEur(pauschaleN) : '')}
                        onFocus={() => setFocusedField('pauschaleTotal')}
                        onBlur={() => setFocusedField(null)}
                        onChange={(e) => setPauschaleTotal(e.target.value)}
                      />
                    </div>
                    <div className="flex rounded-lg border border-gray-200 overflow-hidden text-xs font-semibold mb-px">
                      <button type="button" onClick={() => setPauschaleIsNetto(false)}
                        className={`px-3 py-1.5 transition-colors ${!pauschaleIsNetto ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}>
                        Brutto
                      </button>
                      <button type="button" onClick={() => setPauschaleIsNetto(true)}
                        className={`px-3 py-1.5 transition-colors border-l border-gray-200 ${pauschaleIsNetto ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}>
                        Netto
                      </button>
                    </div>
                  </div>
                  <p className="text-xs text-emerald-700 mt-1.5">70% Essen (7% MwSt) · 30% Getränke (19% MwSt) — alle Felder werden automatisch berechnet</p>
                </div>
              )}

              {/* Catering: line items + description + calculated totals */}
              {inputMode === 'catering' && (
                <div className="mb-4 p-3 bg-blue-50 rounded-lg border border-blue-200 space-y-4">

                  {/* Line items */}
                  <div>
                    <label className={labelCls}>
                      Positionen (erscheinen auf der Rechnung)
                      {docKind === 'bewirtung' && <span className="ml-2 font-normal text-violet-700">— Beträge brutto, wie auf dem Beleg</span>}
                    </label>
                    <div className="space-y-2 mt-1">
                      {cateringLines.map((line, idx) => (
                        <div key={line.id} className="flex gap-2 items-center">
                          <input
                            type="text"
                            className={`${inputCls} flex-1 min-w-0`}
                            style={{ width: 'auto' }}
                            placeholder="Beschreibung…"
                            value={line.description}
                            onChange={e => setCateringLines(ls => ls.map(l => l.id === line.id ? { ...l, description: e.target.value } : l))}
                          />
                          <input
                            type="number"
                            step="0.01"
                            className="flex-shrink-0 w-32 bg-white border border-gray-300 rounded-lg px-3 py-2.5 text-sm text-gray-900 text-right placeholder:text-gray-400 shadow-sm focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/40 focus:border-[#1B5E20] transition-colors"
                            placeholder="0,00"
                            value={line.amount}
                            onChange={e => setCateringLines(ls => ls.map(l => l.id === line.id ? { ...l, amount: e.target.value } : l))}
                          />
                          {cateringLines.length > 1 && (
                            <button
                              onClick={() => setCateringLines(ls => ls.filter(l => l.id !== line.id))}
                              className="text-gray-400 hover:text-red-500 flex-shrink-0 p-1"
                            >
                              <X size={15} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                    <button
                      onClick={() => setCateringLines(ls => [...ls, { id: uid(), description: '', amount: '' }])}
                      className="mt-2 flex items-center gap-1.5 text-xs text-blue-700 hover:text-blue-900"
                    >
                      <Plus size={13} /> Zeile hinzufügen
                    </button>
                  </div>

                  {/* Totals row */}
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className={labelCls}>Catering Netto (€) — berechnet</label>
                      <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                        {fmtEur(cateringNettoN)}
                      </div>
                    </div>
                    <div>
                      <label className={labelCls}>Catering Brutto (7% MwSt) — berechnet</label>
                      <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                        {fmtEur(cateringBruttoN)}
                      </div>
                    </div>
                  </div>

                  {/* Event description */}
                  <div>
                    <label className={labelCls}>Event Beschreibung (erscheint auf der Rechnung)</label>
                    <textarea
                      rows={3}
                      className={`${inputCls} resize-none`}
                      placeholder="z.B. Catering für Firmenfeier am 15.07.2026, inkl. Auf- und Abbau…"
                      value={cateringDesc}
                      onChange={(e) => setCateringDesc(e.target.value)}
                    />
                  </div>
                  <p className="text-xs text-blue-700">Catering: immer 7% MwSt · Brutto wird automatisch berechnet · Negative Beträge = Rabatte</p>
                </div>
              )}

              {/* Ad Hoc: per-line VAT rate */}
              {inputMode === 'adhoc' && (
                <div className="mb-4 p-3 bg-violet-50 rounded-lg border border-violet-200 space-y-4">
                  <div>
                    <div className="flex items-center justify-between gap-3">
                      <label className={labelCls}>Positionen (erscheinen auf der Rechnung)</label>
                      <div className="flex rounded-lg border border-gray-300 overflow-hidden text-xs font-semibold flex-shrink-0">
                        <button
                          type="button"
                          onClick={() => setAdHocGross(false)}
                          className={`px-2.5 py-1.5 transition-colors ${!adHocGross ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                        >Netto</button>
                        <button
                          type="button"
                          onClick={() => setAdHocGross(true)}
                          className={`px-2.5 py-1.5 transition-colors border-l border-gray-300 ${adHocGross ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                        >Brutto</button>
                      </div>
                    </div>
                    <div className="space-y-2 mt-1">
                      {adHocLines.map((line, idx) => (
                        <div key={line.id} className="flex gap-2 items-center">
                          <input
                            type="text"
                            className={`${inputCls} flex-1 min-w-0`}
                            placeholder="Beschreibung…"
                            value={line.description}
                            onChange={e => setAdHocLines(ls => ls.map(l => l.id === line.id ? { ...l, description: e.target.value } : l))}
                          />
                          <input
                            type="number"
                            step="0.01"
                            className="flex-shrink-0 w-32 bg-white border border-gray-300 rounded-lg px-3 py-2.5 text-sm text-gray-900 text-right placeholder:text-gray-400 shadow-sm focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/40 focus:border-[#1B5E20] transition-colors"
                            placeholder={adHocGross ? '0,00 Brutto' : '0,00 Netto'}
                            value={line.amount}
                            onChange={e => setAdHocLines(ls => ls.map(l => l.id === line.id ? { ...l, amount: e.target.value } : l))}
                          />
                          {/* VAT toggle */}
                          <div className="flex rounded-lg border border-gray-300 overflow-hidden text-xs font-semibold flex-shrink-0">
                            <button
                              type="button"
                              title="Ohne MwSt"
                              onClick={() => setAdHocLines(ls => ls.map(l => l.id === line.id ? { ...l, vat: 0 } : l))}
                              className={`px-2.5 py-1.5 transition-colors ${line.vat === 0 ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                            >0%</button>
                            <button
                              type="button"
                              onClick={() => setAdHocLines(ls => ls.map(l => l.id === line.id ? { ...l, vat: 7 } : l))}
                              className={`px-2.5 py-1.5 transition-colors border-l border-gray-300 ${line.vat === 7 ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                            >7%</button>
                            <button
                              type="button"
                              onClick={() => setAdHocLines(ls => ls.map(l => l.id === line.id ? { ...l, vat: 19 } : l))}
                              className={`px-2.5 py-1.5 transition-colors border-l border-gray-300 ${line.vat === 19 ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                            >19%</button>
                            <button
                              type="button"
                              title="Event-Pauschale — 70% Essen (7% MwSt), 30% Getränke (19% MwSt)"
                              onClick={() => setAdHocLines(ls => ls.map(l => l.id === line.id ? { ...l, vat: 'event' } : l))}
                              className={`px-2.5 py-1.5 transition-colors border-l border-gray-300 ${line.vat === 'event' ? 'bg-[#1B5E20] text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                            >Event</button>
                          </div>
                          {adHocLines.length > 1 && (
                            <button
                              onClick={() => setAdHocLines(ls => ls.filter(l => l.id !== line.id))}
                              className="text-gray-400 hover:text-red-500 flex-shrink-0 p-1"
                            >
                              <X size={15} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                    <button
                      onClick={() => setAdHocLines(ls => [...ls, { id: uid(), description: '', amount: '', vat: 7 }])}
                      className="mt-2 flex items-center gap-1.5 text-xs text-violet-700 hover:text-violet-900"
                    >
                      <Plus size={13} /> Zeile hinzufügen
                    </button>
                  </div>
                  {/* Live totals */}
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className={labelCls}>Gesamt Netto (€) — berechnet</label>
                      <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                        {fmtEur(ahTotalNetto)}
                      </div>
                    </div>
                    <div>
                      <label className={labelCls}>Gesamt Brutto (€) — berechnet</label>
                      <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                        {fmtEur(ahTotalBrutto)}
                      </div>
                    </div>
                    {ahMwst7 > 0 && (
                      <div>
                        <label className={labelCls}>MwSt 7% — berechnet</label>
                        <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                          {fmtEur(ahMwst7)}
                        </div>
                      </div>
                    )}
                    {ahMwst19 > 0 && (
                      <div>
                        <label className={labelCls}>MwSt 19% — berechnet</label>
                        <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                          {fmtEur(ahMwst19)}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="w-48">
                    <label className={labelCls}>Trinkgeld (€) — optional</label>
                    <input
                      type="number"
                      step="0.01"
                      className={inputCls}
                      placeholder="0,00"
                      value={trinkgeld}
                      onChange={(e) => setTrinkgeld(e.target.value)}
                    />
                  </div>
                  <p className="text-xs text-violet-700">
                    {adHocGross
                      ? 'Brutto-Beträge eingeben · Netto und MwSt werden automatisch berechnet'
                      : 'Netto-Beträge eingeben · MwSt wird automatisch berechnet'} · Negative Beträge = Rabatte
                  </p>
                  <p className="text-xs text-violet-700 mt-0.5">
                    0% = ohne MwSt · Event = Pauschale 70% Essen (7%) / 30% Getränke (19%) ={' '}
                    {(EVENT_EFFECTIVE_RATE * 100).toFixed(1).replace('.', ',')}% effektiv
                  </p>
                </div>
              )}

              {/* Row 1: Brutto — hidden in catering / adhoc mode */}
              {inputMode !== 'catering' && inputMode !== 'adhoc' && <div className="grid grid-cols-3 gap-4 mb-4">
                <div>
                  <label className={labelCls}>Essen Brutto (€)</label>
                  {inputMode === 'brutto' ? (
                    <input
                      type={focusedField === 'essenBrutto' ? 'number' : 'text'}
                      step="0.01" min="0" className={inputCls} placeholder="0,00 €"
                      value={focusedField === 'essenBrutto' ? essenBrutto : (essenBruttoN > 0 ? fmtEur(essenBruttoN) : '')}
                      onFocus={() => setFocusedField('essenBrutto')}
                      onBlur={() => setFocusedField(null)}
                      onChange={(e) => setEssenBrutto(e.target.value)} />
                  ) : (
                    <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                      {essenBruttoN > 0 ? fmtEur(essenBruttoN) : '0,00 €'}
                    </div>
                  )}
                </div>
                <div>
                  <label className={labelCls}>Getränke Brutto (€)</label>
                  {inputMode === 'brutto' ? (
                    <input
                      type={focusedField === 'getraenkeBrutto' ? 'number' : 'text'}
                      step="0.01" min="0" className={inputCls} placeholder="0,00 €"
                      value={focusedField === 'getraenkeBrutto' ? getraenkeBrutto : (getraenkeBruttoN > 0 ? fmtEur(getraenkeBruttoN) : '')}
                      onFocus={() => setFocusedField('getraenkeBrutto')}
                      onBlur={() => setFocusedField(null)}
                      onChange={(e) => setGetraenkeBrutto(e.target.value)} />
                  ) : (
                    <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                      {getraenkeBruttoN > 0 ? fmtEur(getraenkeBruttoN) : '0,00 €'}
                    </div>
                  )}
                </div>
                <div>
                  <label className={labelCls}>Brutto Gesamt (€)</label>
                  <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                    {fmtEur(bruttoGesamt)}
                  </div>
                </div>
              </div>}

              {/* Row 2: MwSt rate inputs — hidden in catering / adhoc mode */}
              {inputMode !== 'catering' && inputMode !== 'adhoc' && <div className="grid grid-cols-3 gap-4 mb-4">
                <div>
                  <label className={labelCls}>MwSt Essen (%)</label>
                  {inputMode === 'pauschale' ? (
                    <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>7 %</div>
                  ) : (
                    <input type="number" step="0.1" min="0" max="100" className={inputCls}
                      value={mwstEssen} onChange={(e) => setMwstEssen(e.target.value)} />
                  )}
                </div>
                <div>
                  <label className={labelCls}>MwSt Getränke (%)</label>
                  {inputMode === 'pauschale' ? (
                    <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>19 %</div>
                  ) : (
                    <input type="number" step="0.1" min="0" max="100" className={inputCls}
                      value={mwstGetraenke} onChange={(e) => setMwstGetraenke(e.target.value)} />
                  )}
                </div>
                <div>
                  <label className={labelCls}>MwSt Gesamt (%)</label>
                  <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                    {mwstGesamtPct > 0 ? mwstGesamtPct.toFixed(2) + ' %' : '—'}
                  </div>
                </div>
              </div>}

              {/* Row 3: Netto (editable in netto mode, calculated in brutto mode) + Trinkgeld — hidden in catering / adhoc mode */}
              {inputMode !== 'catering' && inputMode !== 'adhoc' && <div className="grid grid-cols-3 gap-4">
                <div>
                  <label className={labelCls}>Essen Netto (€)</label>
                  {inputMode === 'netto' ? (
                    <input
                      type={focusedField === 'essenNetto' ? 'number' : 'text'}
                      step="0.01" min="0" className={inputCls} placeholder="0,00 €"
                      value={focusedField === 'essenNetto' ? essenNettoInput : (essenN > 0 ? fmtEur(essenN) : '')}
                      onFocus={() => setFocusedField('essenNetto')}
                      onBlur={() => setFocusedField(null)}
                      onChange={(e) => setEssenNettoInput(e.target.value)} />
                  ) : (
                    <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                      {fmtEur(essenN)}
                    </div>
                  )}
                </div>
                <div>
                  <label className={labelCls}>Getränke Netto (€)</label>
                  {inputMode === 'netto' ? (
                    <input
                      type={focusedField === 'getraenkeNetto' ? 'number' : 'text'}
                      step="0.01" min="0" className={inputCls} placeholder="0,00 €"
                      value={focusedField === 'getraenkeNetto' ? getraenkeNettoInput : (getraenkeN > 0 ? fmtEur(getraenkeN) : '')}
                      onFocus={() => setFocusedField('getraenkeNetto')}
                      onBlur={() => setFocusedField(null)}
                      onChange={(e) => setGetraenkeNettoInput(e.target.value)} />
                  ) : (
                    <div className={`${inputCls} !bg-gray-200 !border-gray-300 !shadow-none text-gray-500 cursor-not-allowed select-none`}>
                      {fmtEur(getraenkeN)}
                    </div>
                  )}
                </div>
                <div>
                  <label className={labelCls}>Trinkgeld (€) — optional</label>
                  <input
                    type={focusedField === 'trinkgeld' ? 'number' : 'text'}
                    step="0.01" min="0"
                    className={inputCls}
                    placeholder="0,00 €"
                    value={focusedField === 'trinkgeld'
                      ? trinkgeld
                      : (trinkgeldN > 0 ? fmtEur(trinkgeldN) : '')}
                    onFocus={() => setFocusedField('trinkgeld')}
                    onBlur={() => setFocusedField(null)}
                    onChange={(e) => setTrinkgeld(e.target.value)} />
                </div>
              </div>}
            </div>
          )}

          {/* Abzüge: Anzahlung + Ermässigung */}
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
            <p className="text-sm font-bold text-gray-800 mb-4 pb-3 border-b border-gray-100">Abzüge (optional)</p>
            <div className="space-y-4">

              {/* Anzahlung */}
              <div>
                <label className={labelCls}>Anzahlung (Deposit) — select a previous bill</label>
                {anzahlungBill ? (
                  <div className="flex items-center gap-3 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-gray-800 truncate">
                        {anzahlungBill.invoice_number ? `#${anzahlungBill.invoice_number} — ` : ''}{anzahlungBill.customer_name}
                      </p>
                      <p className="text-xs text-gray-500 mt-0.5">
                        Brutto (abziehen): <span className="font-semibold text-gray-800">{fmtEur(anzahlungBill.total_payable)}</span>
                        &nbsp;·&nbsp;Netto (MwSt-Ref): <span className="font-semibold text-gray-800">{fmtEur(anzahlungBill.net_total)}</span>
                      </p>
                    </div>
                    <button type="button" onClick={() => { setAnzahlungBillId(null); setAnzahlungSearch(''); }}
                      className="text-gray-400 hover:text-red-500 transition-colors flex-shrink-0">
                      <X size={16} />
                    </button>
                  </div>
                ) : (
                  <div ref={anzahlungPickerRef} className="relative">
                    <input
                      className={inputCls}
                      placeholder="Search by invoice # or customer name…"
                      value={anzahlungSearch}
                      onChange={(e) => { setAnzahlungSearch(e.target.value); setShowAnzahlungPicker(true); }}
                      onFocus={() => setShowAnzahlungPicker(true)}
                    />
                    {showAnzahlungPicker && (
                      <div className="absolute z-50 top-full mt-1 left-0 right-0 bg-white border border-gray-200 rounded-xl shadow-lg overflow-hidden max-h-52 overflow-y-auto">
                        {anzahlungFilteredBills.length === 0 ? (
                          <p className="px-4 py-3 text-xs text-gray-400">No matching bills found</p>
                        ) : (
                          anzahlungFilteredBills.slice(0, 20).map((b) => (
                            <button key={b.id} type="button"
                              onMouseDown={() => { setAnzahlungBillId(b.id); setAnzahlungSearch(''); setShowAnzahlungPicker(false); }}
                              className="w-full text-left px-4 py-2.5 hover:bg-gray-50 border-b border-gray-100 last:border-0 transition-colors">
                              <p className="text-sm font-semibold text-gray-800">
                                {b.invoice_number ? `#${b.invoice_number} — ` : ''}{b.customer_name}
                              </p>
                              <p className="text-xs text-gray-400 mt-0.5">
                                {fmtDate(b.event_date ?? b.invoice_date)} · {fmtEur(b.total_payable)}
                              </p>
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Already paid at the till */}
              {docKind !== 'bewirtung' && (
              <div>
                <label className={labelCls}>Already paid at the till — upload the Orderbird receipt</label>
                <div className="space-y-2">
                  {tillReceipts.map(r => {
                    const setR = (patch: Partial<typeof r>) => setTillReceipts(prev => prev.map(x => x.id === r.id ? { ...x, ...patch } : x));
                    const otherDay = !!r.date && !!billEventDate && toIsoDate(billEventDate) !== r.date;
                    return (
                      <div key={r.id} className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                        <div className="flex items-start gap-3">
                          <div className="flex-1 min-w-0 grid grid-cols-2 sm:grid-cols-4 gap-2">
                            <label className="text-xs text-gray-500">Receipt no.
                              <input className={inputCls} value={r.ref} onChange={e => setR({ ref: e.target.value })} /></label>
                            <label className="text-xs text-gray-500">Date
                              <input type="date" className={inputCls} value={r.date} onChange={e => setR({ date: e.target.value })} /></label>
                            <label className="text-xs text-gray-500">Drinks, gross (19%)
                              <input type="number" step="0.01" min="0" className={inputCls} value={r.b19} onChange={e => setR({ b19: e.target.value })} /></label>
                            <label className="text-xs text-gray-500">Food, gross (7%)
                              <input type="number" step="0.01" min="0" className={inputCls} value={r.b7} onChange={e => setR({ b7: e.target.value })} /></label>
                          </div>
                          <button type="button" aria-label="Remove receipt" onClick={() => setTillReceipts(prev => prev.filter(x => x.id !== r.id))}
                            className="text-gray-400 hover:text-red-500 transition-colors flex-shrink-0">
                            <X size={16} />
                          </button>
                        </div>
                        {r.file && <p className="text-xs text-gray-500 mt-2">The receipt is attached behind the bill.</p>}
                        {otherDay && <p className="text-xs text-red-600 mt-2">The receipt is from {fmtDate(r.date)}, the event on this bill was on {billEventDate}.</p>}
                      </div>
                    );
                  })}
                  <input ref={tillInputRef} type="file" accept="application/pdf,image/*" className="hidden"
                    onChange={e => { const f = e.target.files?.[0]; if (f) void addTillReceipt(f); e.target.value = ''; }} />
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" disabled={readingTill} onClick={() => tillInputRef.current?.click()}
                      onDragOver={e => e.preventDefault()}
                      onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f && !readingTill) void addTillReceipt(f); }}
                      className="inline-flex items-center gap-2 px-3 py-2 text-sm font-semibold rounded-lg border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-50">
                      {readingTill ? <Loader2 size={15} className="animate-spin" /> : <ReceiptText size={15} />}
                      {readingTill ? 'Reading the receipt…' : tillReceipts.length ? 'Add another receipt' : 'Upload receipt (PDF or photo)'}
                    </button>
                    <button type="button" onClick={() => setTillReceipts(prev => [...prev, { id: uid(), ref: '', date: toIsoDate(billEventDate) ?? '', b7: '', b19: '' }])}
                      className="px-2 py-2 text-xs font-semibold text-gray-500 hover:text-gray-800">
                      Enter by hand
                    </button>
                  </div>
                  {tillNote && <p className="text-xs text-gray-500">{tillNote}</p>}
                  {tillExceeds
                    ? <p className="text-xs font-semibold text-red-600">The receipt covers more {tillPaidN.vat19 > mwst19 + 0.02 ? 'drinks' : 'food'} than this bill lists. Add what was paid at the till to the bill first, otherwise the customer gets it deducted twice.</p>
                    : tillReceipts.length > 0 && <p className="text-xs text-gray-500">The bill must list the whole evening, including what was paid at the till. Only the rest counts as sales here; the till has already reported this part.</p>}
                </div>
              </div>
              )}

              {/* Ermässigung */}
              <div>
                <label className={labelCls}>Ermässigung (Discount) (€)</label>
                <input
                  type={focusedErmaessigung ? 'number' : 'text'}
                  step="0.01" min="0"
                  className={inputCls}
                  placeholder="0,00 €"
                  value={focusedErmaessigung ? ermaessigung : (ermaessigungN > 0 ? fmtEur(ermaessigungN) : '')}
                  onFocus={() => setFocusedErmaessigung(true)}
                  onBlur={() => setFocusedErmaessigung(false)}
                  onChange={(e) => setErmaessigung(e.target.value)}
                />
              </div>

            </div>
          </div>

          {/* Live totals */}
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
            <div className="flex items-center justify-between gap-3 mb-4 pb-3 border-b border-gray-100">
              <p className="text-sm font-bold text-gray-800">Totals Preview</p>
              {(billType === 'dinner' || billType === 'storno') && (
                <button
                  type="button"
                  onClick={() => setCompactTotals(v => !v)}
                  title={compactTotals
                    ? 'Show the Essen / Getränke breakdown on the bill'
                    : 'Hide the Essen / Getränke rows — show only Gesamt lines on the bill'}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg border transition-colors ${
                    compactTotals
                      ? 'bg-[#1B5E20] border-[#1B5E20] text-white hover:bg-[#2E7D32]'
                      : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                  }`}
                >
                  {compactTotals ? <EyeOff size={13} /> : <Eye size={13} />}
                  {compactTotals ? 'Split hidden' : 'Hide split'}
                </button>
              )}
            </div>
            <table className="w-full text-sm border-collapse">
              <tbody>
                {/* ── Brutto block ── */}
                {(billType === 'dinner' || billType === 'storno') && (<>
                  {/* When the split is hidden the Gesamt row becomes the first row of
                      its block, so it must keep its own top border. */}
                  {!compactTotals && (<>
                    <tr className="border-b border-gray-100">
                      <td className="py-2 px-3 text-gray-600 bg-gray-50 border border-gray-200 rounded-tl">Essen Brutto (€)</td>
                      <td className="py-2 px-3 text-right tabular-nums text-gray-800 bg-gray-50 border border-gray-200 rounded-tr">{fmtEur(essenBruttoN)}</td>
                    </tr>
                    <tr className="border-b border-gray-100">
                      <td className="py-2 px-3 text-gray-600 border border-gray-200 border-t-0">Getränke Brutto (€)</td>
                      <td className="py-2 px-3 text-right tabular-nums text-gray-800 border border-gray-200 border-t-0">{fmtEur(getraenkeBruttoN)}</td>
                    </tr>
                  </>)}
                  <tr>
                    <td className={`py-2 px-3 font-semibold text-gray-700 bg-gray-50 border border-gray-200 ${compactTotals ? 'rounded-tl' : 'border-t-0'}`}>Gesamt Brutto (€)</td>
                    <td className={`py-2 px-3 text-right tabular-nums font-semibold text-gray-900 bg-gray-50 border border-gray-200 ${compactTotals ? 'rounded-tr' : 'border-t-0'}`}>{fmtEur(bruttoGesamt)}</td>
                  </tr>

                  {/* ── MwSt block ── */}
                  {!compactTotals && (<>
                    <tr className="border-t-2 border-gray-300">
                      <td className="py-2 px-3 text-gray-600 bg-gray-50 border border-gray-200">MwSt Essen ({mwstEssen || 7}%)</td>
                      <td className="py-2 px-3 text-right tabular-nums text-gray-800 bg-gray-50 border border-gray-200">{fmtEur(mwstVatEssen)}</td>
                    </tr>
                    <tr>
                      <td className="py-2 px-3 text-gray-600 border border-gray-200 border-t-0">MwSt Getränke ({mwstGetraenke || 19}%)</td>
                      <td className="py-2 px-3 text-right tabular-nums text-gray-800 border border-gray-200 border-t-0">{fmtEur(mwstVatGetraenke)}</td>
                    </tr>
                  </>)}
                  <tr className={compactTotals ? 'border-t-2 border-gray-300' : ''}>
                    <td className={`py-2 px-3 font-semibold text-gray-700 bg-gray-50 border border-gray-200 ${compactTotals ? '' : 'border-t-0'}`}>MwSt Gesamt</td>
                    <td className={`py-2 px-3 text-right tabular-nums font-semibold text-gray-900 bg-gray-50 border border-gray-200 ${compactTotals ? '' : 'border-t-0'}`}>{fmtEur(mwstVatEssen + mwstVatGetraenke)}</td>
                  </tr>

                  {/* ── Netto block ── */}
                  {!compactTotals && (<>
                    <tr className="border-t-2 border-gray-300">
                      <td className="py-2 px-3 text-gray-600 bg-gray-50 border border-gray-200">Essen Netto (€)</td>
                      <td className="py-2 px-3 text-right tabular-nums text-gray-800 bg-gray-50 border border-gray-200">{fmtEur(essenN)}</td>
                    </tr>
                    <tr>
                      <td className="py-2 px-3 text-gray-600 border border-gray-200 border-t-0">Getränke Netto (€)</td>
                      <td className="py-2 px-3 text-right tabular-nums text-gray-800 border border-gray-200 border-t-0">{fmtEur(getraenkeN)}</td>
                    </tr>
                  </>)}
                  <tr className={compactTotals ? 'border-t-2 border-gray-300' : ''}>
                    <td className={`py-2 px-3 font-semibold text-gray-700 bg-gray-50 border border-gray-200 ${compactTotals ? '' : 'border-t-0'}`}>Gesamt Netto (€)</td>
                    <td className={`py-2 px-3 text-right tabular-nums font-semibold text-gray-900 bg-gray-50 border border-gray-200 ${compactTotals ? '' : 'border-t-0'}`}>{fmtEur(netto)}</td>
                  </tr>

                  {/* ── Trinkgeld ── */}
                  <tr className="border-t-2 border-gray-300">
                    <td className="py-2 px-3 text-gray-600 border border-gray-200">Trinkgeld (€)</td>
                    <td className="py-2 px-3 text-right tabular-nums text-gray-800 border border-gray-200">{trinkgeldN > 0 ? fmtEur(trinkgeldN) : <span className="text-gray-300">—</span>}</td>
                  </tr>
                </>)}

                {billType === 'monthly' && (<>
                  <tr>
                    <td className="py-2 px-3 text-gray-600 bg-gray-50 border border-gray-200 rounded-t">Gesamt Netto (€)</td>
                    <td className="py-2 px-3 text-right tabular-nums text-gray-800 bg-gray-50 border border-gray-200">{fmtEur(netto)}</td>
                  </tr>
                  <tr>
                    <td className="py-2 px-3 text-gray-600 border border-gray-200 border-t-0">MwSt (7%)</td>
                    <td className="py-2 px-3 text-right tabular-nums text-gray-800 border border-gray-200 border-t-0">{fmtEur(mwst7)}</td>
                  </tr>
                  <tr>
                    <td className="py-2 px-3 font-semibold text-gray-700 bg-gray-50 border border-gray-200 border-t-0">Gesamt Brutto (€)</td>
                    <td className="py-2 px-3 text-right tabular-nums font-semibold text-gray-900 bg-gray-50 border border-gray-200 border-t-0">{fmtEur(brutto)}</td>
                  </tr>
                </>)}

                {/* ── Grand total / deductions ── */}
                {hasDeductions ? (<>
                  <tr className="border-t-2 border-gray-400">
                    <td className="py-2.5 px-3 font-semibold text-gray-700 border border-gray-300 bg-gray-50">Gesamtbetrag (€)</td>
                    <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-gray-700 border border-gray-300 bg-gray-50">{fmtEur(billTotal)}</td>
                  </tr>
                  {anzahlungBruttoN > 0 && (<>
                    <tr>
                      <td className="py-2 px-3 text-gray-600 border border-gray-200 border-t-0" colSpan={2}>
                        <span className="font-semibold">abzgl. Anzahlung</span>
                        {anzahlungBill?.invoice_number && <span className="text-gray-400 ml-1">(Rg.-Nr. {anzahlungBill.invoice_number})</span>}
                      </td>
                    </tr>
                    {anzahlungNettoN > 0 && (
                      <tr>
                        <td className="py-1 px-3 pl-8 text-gray-500 text-xs border border-gray-200 border-t-0">Netto</td>
                        <td className="py-1 px-3 text-right tabular-nums text-xs text-gray-500 border border-gray-200 border-t-0">{fmtEur(anzahlungNettoN)}</td>
                      </tr>
                    )}
                    {(anzahlungBill?.vat_7 ?? 0) > 0 && (
                      <tr>
                        <td className="py-1 px-3 pl-8 text-gray-500 text-xs border border-gray-200 border-t-0">MwSt 7%</td>
                        <td className="py-1 px-3 text-right tabular-nums text-xs text-gray-500 border border-gray-200 border-t-0">{fmtEur(anzahlungBill!.vat_7)}</td>
                      </tr>
                    )}
                    {(anzahlungBill?.vat_19 ?? 0) > 0 && (
                      <tr>
                        <td className="py-1 px-3 pl-8 text-gray-500 text-xs border border-gray-200 border-t-0">MwSt 19%</td>
                        <td className="py-1 px-3 text-right tabular-nums text-xs text-gray-500 border border-gray-200 border-t-0">{fmtEur(anzahlungBill!.vat_19)}</td>
                      </tr>
                    )}
                    <tr>
                      <td className="py-1 px-3 pl-8 text-gray-600 text-xs border border-gray-200 border-t-0">Brutto (abziehen)</td>
                      <td className="py-1 px-3 text-right tabular-nums text-xs text-red-600 border border-gray-200 border-t-0">− {fmtEur(anzahlungBruttoN)}</td>
                    </tr>
                  </>)}
                  {tillPaidN.brutto > 0 && (
                    <tr>
                      <td className="py-2 px-3 text-gray-600 border border-gray-200 border-t-0">
                        abzgl. an der Kasse bezahlt
                        <span className="block text-xs text-gray-400">Netto {fmtEur(tillPaidN.netto)} · MwSt {fmtEur(tillPaidN.vat7 + tillPaidN.vat19)}</span>
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums text-red-600 border border-gray-200 border-t-0">− {fmtEur(tillPaidN.brutto)}</td>
                    </tr>
                  )}
                  {ermaessigungN > 0 && (
                    <tr>
                      <td className="py-2 px-3 text-gray-600 border border-gray-200 border-t-0">abzgl. Ermässigung</td>
                      <td className="py-2 px-3 text-right tabular-nums text-red-600 border border-gray-200 border-t-0">− {fmtEur(ermaessigungN)}</td>
                    </tr>
                  )}
                  <tr>
                    <td className="py-2.5 px-3 font-bold text-gray-900 border border-gray-300 bg-gray-100">Restbetrag (€, zu zahlen)</td>
                    <td className="py-2.5 px-3 text-right tabular-nums font-bold text-gray-900 border border-gray-300 bg-gray-100">{fmtEur(finalTotal)}</td>
                  </tr>
                </>) : (
                  <tr className="border-t-2 border-gray-400">
                    <td className="py-2.5 px-3 font-bold text-gray-900 border border-gray-300 bg-gray-100">Gesamtbetrag (€, zu zahlen)</td>
                    <td className="py-2.5 px-3 text-right tabular-nums font-bold text-gray-900 border border-gray-300 bg-gray-100">{fmtEur(billTotal)}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Generate button */}
          <button
            onClick={handleGenerate}
            disabled={generating || readingTill}
            className="w-full flex items-center justify-center gap-2 bg-[#1B5E20] text-white py-3 rounded-lg text-sm font-bold hover:bg-[#2E7D32] transition-colors disabled:opacity-50"
          >
            <FileDown size={16} />
            {generating ? 'Generating PDF…' : 'Generate, Approve and Send PDF'}
          </button>

        </div>
      )}

      {/* ═══════ BILLS TAB ═══════ */}
      {tab === 'bills' && (
        <div>
          {/* Summary cards */}
          {bills.length > 0 && (
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-5">
              {[
                { label: 'Net Total',      value: fmt(totals.net),     color: 'text-blue-700' },
                { label: 'Gross Total',    value: fmt(totals.gross),   color: 'text-gray-900' },
                { label: 'Tips Total',     value: fmt(totals.tips),    color: 'text-amber-700' },
                { label: 'Total Payable',  value: fmt(totals.total),   color: 'text-[#1B5E20]' },
                { label: 'Total Pending',  value: fmt(totals.pending), color: 'text-orange-600' },
              ].map((s) => (
                <div key={s.label} className="bg-white border border-gray-100 rounded-xl p-3 shadow-sm">
                  <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-1">{s.label}</p>
                  <p className={`text-base sm:text-xl font-bold ${s.color}`}>{s.value}</p>
                </div>
              ))}
            </div>
          )}

          {/* Which run — invoices and Bewirtungsbelege never share a list or a total */}
          <div className="flex items-center gap-2 mb-4">
            {([
              ['invoice',   'Rechnungen',       (b: OutgoingBill) => !isBewirtung(b)],
              ['bewirtung', 'Bewirtungsbelege', (b: OutgoingBill) =>  isBewirtung(b)],
            ] as const).map(([kind, label, pred]) => (
              <button key={kind} onClick={() => setListKind(kind)}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold border transition-colors ${
                  listKind === kind
                    ? (kind === 'bewirtung' ? 'bg-violet-700 text-white border-violet-700' : 'bg-[#1B5E20] text-white border-[#1B5E20]')
                    : 'bg-white text-gray-600 border-gray-200 hover:border-gray-400'
                }`}>
                {label}
                <span className={`text-xs font-bold px-1.5 py-0.5 rounded-full ${listKind === kind ? 'bg-white/20' : 'bg-gray-100 text-gray-500'}`}>
                  {bills.filter(pred).length}
                </span>
              </button>
            ))}
          </div>

          {/* Filters */}
          <div className="flex items-center gap-2 mb-4 flex-wrap">
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}
              className="flex-1 sm:flex-none border border-gray-200 rounded-lg px-3 py-1.5 text-xs font-semibold text-gray-600 focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30">
              <option value="all">All statuses</option>
              <option value="pending">Pending</option>
              <option value="paid">Paid</option>
              <option value="cancelled">Cancelled</option>
            </select>
            <select value={filterLocation} onChange={(e) => setFilterLocation(e.target.value)}
              className="flex-1 sm:flex-none border border-gray-200 rounded-lg px-3 py-1.5 text-xs font-semibold text-gray-600 focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30">
              <option value="all">All locations</option>
              {LOCATIONS.map((l) => <option key={l}>{l}</option>)}
            </select>
            <select value={filterMonth} onChange={(e) => setFilterMonth(e.target.value)}
              className="w-full sm:w-auto border border-gray-200 rounded-lg px-3 py-1.5 text-xs font-semibold text-gray-600 focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30">
              <option value="all">All dates</option>
              {uniqueMonths.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
            <span className="text-xs text-gray-400 sm:ml-auto w-full sm:w-auto">{filtered.length} invoice{filtered.length !== 1 ? 's' : ''}</span>
          </div>

          {/* Table */}
          {isLoading ? (
            <div className="flex items-center justify-center h-40">
              <Loader2 size={24} className="text-gray-300 animate-spin" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-48 border border-dashed border-gray-200 rounded-xl gap-3">
              <Banknote size={36} className="text-gray-200" />
              <p className="text-sm text-gray-400">No outgoing invoices yet</p>
              <div className="flex gap-2">
                <button onClick={() => setTab('create')}
                  className="px-4 py-2 bg-white text-[#1B5E20] border border-[#1B5E20] text-xs font-bold rounded-lg hover:bg-green-50 transition-colors">
                  Create Bill
                </button>
                <button onClick={() => setTab('upload')}
                  className="px-4 py-2 bg-[#1B5E20] text-white text-xs font-bold rounded-lg hover:bg-[#2E7D32] transition-colors">
                  Upload Invoice
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* ── Mobile card list (< sm) ──────────────────────────────── */}
              <div className="sm:hidden space-y-2">
                {sortedBills.map((bill) => (
                  <div key={bill.id} className="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden">
                    <div className="px-4 py-3">
                      {/* Row 1: customer + invoice # + status */}
                      <div className="flex items-start justify-between gap-2 mb-1.5">
                        <div className="flex-1 min-w-0">
                          <p className="font-semibold text-gray-900 text-sm truncate">{bill.customer_name}</p>
                          {bill.invoice_number && (
                            <p className="text-xs font-mono text-gray-400">#{bill.invoice_number}</p>
                          )}
                        </div>
                        <button
                          type="button"
                          title={bill.paid_in_store
                            ? 'Paid at the till — already in a Z-report, so the P&L Bills row skips it. Click to undo.'
                            : 'Mark as paid at the till: the amount is in a Z-report, so the P&L should not count it twice.'}
                          onClick={() => updatePaidInStore(bill.id, !bill.paid_in_store)}
                          className={`mr-2 px-2 py-1 rounded-lg text-[11px] font-semibold border transition-colors ${
                            bill.paid_in_store
                              ? 'bg-amber-100 border-amber-300 text-amber-800'
                              : 'bg-white border-gray-200 text-gray-400 hover:border-gray-300'
                          }`}
                        >
                          {bill.paid_in_store ? 'In Z-report' : 'In Z-report?'}
                        </button>
                        <select value={bill.status} onChange={(e) => updateStatus(bill.id, e.target.value)}
                          className={`flex-shrink-0 text-xs font-semibold px-2 py-1 rounded-full border cursor-pointer focus:outline-none ${STATUS_STYLES[bill.status] ?? ''}`}>
                          <option value="pending">Pending</option>
                          <option value="paid">Paid</option>
                          <option value="cancelled">Cancelled</option>
                        </select>
                      </div>

                      {/* Row 2: event date + location + shift */}
                      <div className="flex items-center flex-wrap gap-x-2 gap-y-1 mb-2">
                        {bill.event_date && (
                          <span className="text-xs text-gray-500">{fmtDate(bill.event_date)}</span>
                        )}
                        {bill.issuing_location && (
                          <span className="text-xs px-1.5 py-0.5 bg-indigo-50 text-indigo-700 rounded-full">{bill.issuing_location}</span>
                        )}
                        {bill.shift_type && (
                          <span className={`text-xs px-1.5 py-0.5 rounded-full font-semibold ${bill.shift_type === 'lunch' ? 'bg-amber-50 text-amber-700' : 'bg-blue-50 text-blue-700'}`}>
                            {bill.shift_type === 'lunch' ? '☀️ Lunch' : '🌙 Dinner'}
                          </span>
                        )}
                      </div>

                      {/* Row 3: total + actions */}
                      <div className="flex items-center justify-between">
                        <div>
                          <p className="text-base font-bold text-[#1B5E20] tabular-nums">{fmt(bill.total_payable)}</p>
                          {tillPaidTotals(bill.bill_data?.tillPaid).brutto > 0 && (
                            <p className="text-xs text-gray-400">{fmt(tillPaidTotals(bill.bill_data?.tillPaid).brutto)} paid at the till</p>
                          )}
                          {bill.tips > 0 && (
                            <p className="text-xs text-amber-600">incl. {fmt(bill.tips)} tips</p>
                          )}
                        </div>
                        <div className="flex items-center gap-3">
                          {bill.file_path && (
                            <>
                              <button type="button" onClick={() => viewBillPdf(bill)}
                                className="text-gray-400 hover:text-blue-500 transition-colors" title="View PDF (new window)">
                                <Eye size={16} />
                              </button>
                              <button type="button" onClick={() => downloadBillPdf(bill)}
                                className="text-gray-400 hover:text-green-500 transition-colors" title="Download PDF">
                                <Download size={16} />
                              </button>
                            </>
                          )}
                          <button
                            onClick={() => editingId === bill.id ? setEditingId(null) : startEdit(bill)}
                            className={`transition-colors ${editingId === bill.id ? 'text-indigo-500' : 'text-gray-400 hover:text-indigo-500'}`}
                          >
                            <Pencil size={16} />
                          </button>
                          <button onClick={() => deleteBill(bill.id)} className="text-gray-400 hover:text-red-500 transition-colors">
                            <Trash2 size={16} />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Inline edit (mobile) */}
                    {editingId === bill.id && editDraft && (
                       <div className="border-t border-indigo-100 bg-indigo-50/60 px-4 py-4">
                         {renderEditForm(bill)}
                       </div>
                    )}
                  </div>
                ))}

                {/* Mobile totals bar */}
                <div className="bg-gray-50 border border-gray-200 rounded-xl px-4 py-3 flex items-center justify-between">
                  <span className="text-xs text-gray-500 font-semibold">{filtered.length} invoices</span>
                  <span className="text-sm font-bold text-[#1B5E20] tabular-nums">{fmt(totals.total)}</span>
                </div>
              </div>

              {/* ── Desktop table (≥ sm) ─────────────────────────────────── */}
              <div className="hidden sm:block bg-white border border-gray-200 rounded-xl overflow-hidden shadow-sm">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-200">
                      <th className="px-2 py-2 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Customer</th>
                      <th className="px-2 py-2 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Invoice #</th>
                      <th className="px-2 py-2 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Issue Date</th>
                      <th className="px-2 py-2 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Event Date</th>
                      <th className="px-2 py-2 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Location</th>
                      <th className="px-2 py-2 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Shift</th>
                      <th className="px-2 py-2 text-right text-xs font-semibold text-gray-500 uppercase tracking-wide">Net</th>
                      <th className="px-2 py-2 text-right text-xs font-semibold text-gray-500 uppercase tracking-wide">Gross</th>
                      <th className="px-2 py-2 text-right text-xs font-semibold text-gray-500 uppercase tracking-wide">Tips</th>
                      <th className="px-2 py-2 text-right text-xs font-semibold text-gray-500 uppercase tracking-wide">Total Payable</th>
                      <th className="px-2 py-2 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Status</th>
                      <th className="px-2 py-2 w-16"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {sortedBills.map((bill) => (
                      <React.Fragment key={bill.id}>
                        <tr className="hover:bg-gray-50 transition-colors">
                          <td className="px-2 py-2 font-semibold text-gray-900">{bill.customer_name}</td>
                          <td className="px-2 py-2 text-gray-500 font-mono text-xs">{bill.invoice_number ?? '—'}</td>
                          <td className="px-2 py-2 text-gray-600 whitespace-nowrap text-xs">{fmtDate(bill.invoice_date)}</td>
                          <td className="px-2 py-2 text-gray-600 whitespace-nowrap text-xs">{fmtDate(bill.event_date)}</td>
                          <td className="px-2 py-2">
                            {bill.issuing_location
                              ? <span className="inline-flex items-center px-2 py-0.5 bg-indigo-50 text-indigo-700 text-xs rounded-full">{bill.issuing_location}</span>
                              : <span className="text-xs text-red-400">—</span>
                            }
                          </td>
                          <td className="px-2 py-2">
                            {bill.shift_type
                              ? <span className={`inline-flex items-center px-2 py-0.5 text-xs rounded-full font-semibold ${bill.shift_type === 'lunch' ? 'bg-amber-50 text-amber-700' : 'bg-blue-50 text-blue-700'}`}>
                                  {bill.shift_type === 'lunch' ? '☀️ Lunch' : '🌙 Dinner'}
                                </span>
                              : <span className="text-xs text-red-400">—</span>
                            }
                          </td>
                          <td className="px-2 py-2 text-right tabular-nums text-gray-700">{fmt(bill.net_total)}</td>
                          <td className="px-2 py-2 text-right tabular-nums text-gray-900">{fmt(bill.gross_total)}</td>
                          <td className="px-2 py-2 text-right tabular-nums text-amber-700">{bill.tips > 0 ? fmt(bill.tips) : '—'}</td>
                          <td className="px-2 py-2 text-right font-bold text-[#1B5E20] tabular-nums">
                            {fmt(bill.total_payable)}
                            {tillPaidTotals(bill.bill_data?.tillPaid).brutto > 0 && (
                              <span className="block text-[10px] font-normal text-gray-400" title="Paid at the till and deducted; Net and Gross show the rest">+ {fmt(tillPaidTotals(bill.bill_data?.tillPaid).brutto)} Kasse</span>
                            )}
                          </td>
                          <td className="px-2 py-2">
                            <select value={bill.status} onChange={(e) => updateStatus(bill.id, e.target.value)}
                              className={`text-xs font-semibold px-2 py-1 rounded-full border cursor-pointer focus:outline-none ${STATUS_STYLES[bill.status] ?? ''}`}>
                              <option value="pending">Pending</option>
                              <option value="paid">Paid</option>
                              <option value="cancelled">Cancelled</option>
                            </select>
                          </td>
                          <td className="px-2 py-2">
                            <div className="flex items-center gap-2">
                              {bill.file_path && (
                                <>
                                  <button type="button" onClick={() => viewBillPdf(bill)}
                                    className="text-gray-300 hover:text-blue-500 transition-colors" title="View PDF (new window)">
                                    <Eye size={14} />
                                  </button>
                                  <button type="button" onClick={() => downloadBillPdf(bill)}
                                    className="text-gray-300 hover:text-green-500 transition-colors" title="Download PDF">
                                    <Download size={14} />
                                  </button>
                                </>
                              )}
                              <button
                                onClick={() => editingId === bill.id ? setEditingId(null) : startEdit(bill)}
                                className={`transition-colors ${editingId === bill.id ? 'text-indigo-500' : 'text-gray-300 hover:text-indigo-500'}`}
                                title="Edit"
                              >
                                <Pencil size={14} />
                              </button>
                              <button onClick={() => deleteBill(bill.id)} className="text-gray-300 hover:text-red-500 transition-colors">
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </td>
                        </tr>

                        {/* Inline edit row */}
                        {editingId === bill.id && editDraft && (
                          <tr className="bg-indigo-50/60">
                            <td colSpan={12} className="px-4 py-4">
                              {renderEditForm(bill)}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-gray-50 border-t-2 border-gray-200">
                      <td colSpan={6} className="px-4 py-3 text-xs font-semibold text-gray-500">{filtered.length} invoices</td>
                      <td className="px-2 py-2 text-right font-bold text-gray-700 tabular-nums">{fmt(totals.net)}</td>
                      <td className="px-2 py-2 text-right font-bold text-gray-900 tabular-nums">{fmt(totals.gross)}</td>
                      <td className="px-2 py-2 text-right font-bold text-amber-700 tabular-nums">{fmt(totals.tips)}</td>
                      <td className="px-2 py-2 text-right font-bold text-[#1B5E20] tabular-nums">{fmt(totals.total)}</td>
                      <td colSpan={2} />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* ═══════ VALUE DETAILS MODAL ═══════ */}
      {valueDetailsOpen && receiptLineItems.length > 0 && (() => {
        const essenItems     = receiptLineItems.map((item, idx) => ({ ...item, idx })).filter((i) => i.taxCode === 'B');
        const getraenkeItems = receiptLineItems.map((item, idx) => ({ ...item, idx })).filter((i) => i.taxCode === 'A');
        const essenSum       = essenItems.reduce((s, i) => s + i.total, 0);
        const getraenkeSum   = getraenkeItems.reduce((s, i) => s + i.total, 0);
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[80vh] flex flex-col">
              <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-gray-100">
                <h2 className="text-base font-bold text-gray-900">Value Details</h2>
                <button type="button" onClick={() => setValueDetailsOpen(false)}
                  className="p-1.5 rounded-lg hover:bg-gray-100 transition-colors">
                  <X size={16} className="text-gray-500" />
                </button>
              </div>
              <div className="px-6 py-5 overflow-y-auto space-y-5 flex-1">

                {([
                  { code: 'B' as const, title: 'Essen (B · 7% MwSt)',     items: essenItems,     sum: essenSum,     totalLabel: 'Total Essen Brutto',    totalCls: 'bg-green-50', sumCls: 'text-[#1B5E20]', moveTo: 'A' as const, moveTitle: 'Move to Getränke', arrow: '↓', arrowCls: 'text-blue-500 hover:text-blue-700 hover:bg-blue-50' },
                  { code: 'A' as const, title: 'Getränke (A · 19% MwSt)', items: getraenkeItems, sum: getraenkeSum, totalLabel: 'Total Getränke Brutto', totalCls: 'bg-blue-50',  sumCls: 'text-blue-700',  moveTo: 'B' as const, moveTitle: 'Move to Essen',    arrow: '↑', arrowCls: 'text-green-600 hover:text-green-800 hover:bg-green-50' },
                ]).map(sec => (
                  <div key={sec.code}>
                    <div className="flex items-center justify-between mb-2">
                      <p className="text-xs font-bold text-gray-500 uppercase tracking-wider">{sec.title}</p>
                      <p className="text-sm font-bold text-gray-800">{fmtEur(sec.sum)}</p>
                    </div>
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-gray-50">
                          <th className="text-left px-2 py-1.5 font-semibold text-gray-500 border border-gray-200">Item</th>
                          <th className="text-center px-2 py-1.5 font-semibold text-gray-500 border border-gray-200 w-14">Qty</th>
                          <th className="text-right px-2 py-1.5 font-semibold text-gray-500 border border-gray-200 w-24">Total €</th>
                          <th className="border border-gray-200 w-14"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {sec.items.map(item => (
                          <tr key={item.idx} className="border-b border-gray-100 last:border-0">
                            {/* Every cell is a field: the reader gets names, counts and
                                totals wrong, and moving a line between the two blocks
                                is not enough to fix any of those. */}
                            <td className="border border-gray-200 p-0">
                              <input type="text" value={item.name}
                                onChange={e => updateReceiptItem(item.idx, { name: e.target.value })}
                                className="w-full px-2 py-1.5 text-gray-700 bg-transparent outline-none focus:bg-amber-50" />
                            </td>
                            <td className="border border-gray-200 p-0">
                              <input type="number" min="0" step="1" value={item.qty}
                                onChange={e => updateReceiptItem(item.idx, { qty: Math.max(0, parseInt(e.target.value, 10) || 0) })}
                                className="w-full px-1 py-1.5 text-center text-gray-600 bg-transparent outline-none focus:bg-amber-50 tabular-nums" />
                            </td>
                            <td className="border border-gray-200 p-0">
                              <input type="number" min="0" step="0.01" value={item.total}
                                onChange={e => updateReceiptItem(item.idx, { total: Math.max(0, parseFloat(e.target.value) || 0) })}
                                className="w-full px-2 py-1.5 text-right text-gray-800 bg-transparent outline-none focus:bg-amber-50 tabular-nums" />
                            </td>
                            <td className="px-1 py-1 text-center border border-gray-200 whitespace-nowrap">
                              <button type="button" title={sec.moveTitle}
                                onClick={() => moveReceiptItem(item.idx, sec.moveTo)}
                                className={`rounded px-1 py-0.5 transition-colors ${sec.arrowCls}`}>{sec.arrow}</button>
                              <button type="button" title="Remove line"
                                onClick={() => removeReceiptItem(item.idx)}
                                className="ml-1 rounded px-1 py-0.5 text-gray-300 hover:text-red-500 hover:bg-red-50 transition-colors">✕</button>
                            </td>
                          </tr>
                        ))}
                        <tr className={`${sec.totalCls} font-semibold`}>
                          <td className="px-2 py-1.5 text-gray-700 border border-gray-200" colSpan={2}>{sec.totalLabel}</td>
                          <td className={`px-2 py-1.5 text-right tabular-nums border border-gray-200 ${sec.sumCls}`}>{fmtEur(sec.sum)}</td>
                          <td className="border border-gray-200 text-center">
                            <button type="button" title="Add a line"
                              onClick={() => addReceiptItem(sec.code)}
                              className="text-gray-400 hover:text-[#1B5E20] font-bold px-1 transition-colors">+</button>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                ))}
                <p className="text-[11px] text-gray-400">
                  Changing a quantity re-prices the line from its unit price; type a total to set it directly.
                  The form's Essen and Getränke figures follow every edit.
                </p>

                {/* Grand total */}
                <div className="border-t-2 border-gray-200 pt-3 flex items-center justify-between">
                  <p className="text-sm font-bold text-gray-700">Gesamt Brutto</p>
                  <p className="text-base font-bold text-gray-900">{fmtEur(essenSum + getraenkeSum)}</p>
                </div>
              </div>

              <div className="px-6 pb-5">
                <button type="button" onClick={() => setValueDetailsOpen(false)}
                  className="w-full py-2.5 rounded-lg border border-gray-300 text-sm font-semibold text-gray-600 hover:bg-gray-50 transition-colors">
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ═══════ STORNO BILL PICKER MODAL ═══════ */}
      {stornoModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg flex flex-col max-h-[80vh]">
            <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-gray-100 flex-shrink-0">
              <h2 className="text-base font-bold text-gray-900">Select Invoice to Cancel</h2>
              <button type="button" onClick={() => setStornoModal(false)}
                className="p-1.5 rounded-lg hover:bg-gray-100 transition-colors">
                <X size={16} className="text-gray-500" />
              </button>
            </div>
            <div className="px-6 py-3 border-b border-gray-100 flex-shrink-0">
              <input
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400/40 focus:border-red-400"
                placeholder="Search by invoice number or customer…"
                value={stornoSearch}
                onChange={(e) => setStornoSearch(e.target.value)}
                autoFocus
              />
            </div>
            <div className="overflow-y-auto flex-1 px-3 py-2">
              {bills
                .filter((b) => b.status !== 'cancelled' && (
                  stornoSearch.trim().length === 0 ||
                  (b.invoice_number ?? '').toLowerCase().includes(stornoSearch.toLowerCase()) ||
                  b.customer_name.toLowerCase().includes(stornoSearch.toLowerCase())
                ))
                .sort((a, b) => {
                  const parse = (inv: string | null) => {
                    const m = inv?.match(/^(\d+)-(\d+)$/);
                    return m ? parseInt(m[2], 10) * 100000 + parseInt(m[1], 10) : -1;
                  };
                  return parse(b.invoice_number) - parse(a.invoice_number);
                })
                .map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => applyStornoBill(b)}
                    className="w-full text-left px-4 py-3 rounded-xl hover:bg-red-50 border border-transparent hover:border-red-200 transition-colors mb-1"
                  >
                    <div className="flex items-center justify-between">
                      <p className="text-sm font-semibold text-gray-800">
                        #{b.invoice_number} — {b.customer_name}
                      </p>
                      <span className={`text-xs font-semibold px-2 py-0.5 rounded-full border ${STATUS_STYLES[b.status] ?? ''}`}>
                        {b.status}
                      </span>
                    </div>
                    <p className="text-xs text-gray-400 mt-0.5">
                      {fmtDate(b.invoice_date)} · {b.issuing_location ?? '—'} · {fmt(b.total_payable)}
                    </p>
                  </button>
                ))}
              {bills.filter((b) => b.status !== 'cancelled').length === 0 && (
                <p className="text-sm text-gray-400 text-center py-8">No invoices found</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ═══════ APPROVE & SEND MODAL ═══════ */}
      {sendModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md">
            {/* Header */}
            <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-gray-100">
              <h2 className="text-base font-bold text-gray-900">Invoice Ready</h2>
              <button type="button" onClick={() => setSendModal(false)}
                className="p-1.5 rounded-lg hover:bg-gray-100 transition-colors">
                <X size={16} className="text-gray-500" />
              </button>
            </div>

            <div className="px-6 py-5 space-y-4">
              {/* Invoice info */}
              <div className="bg-gray-50 rounded-xl px-4 py-3 text-sm text-gray-700">
                <span className="font-semibold">{invoiceNumber}</span>
                {company && <> · {company}</>}
                {billTotal > 0 && <> · <span className="font-semibold">{fmtEur(billTotal)}</span></>}
              </div>

              {/* View PDF */}
              <button
                type="button"
                onClick={() => pendingPdfUrl && window.open(pendingPdfUrl, '_blank')}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 border border-gray-300 rounded-lg text-sm font-semibold text-gray-700 hover:bg-gray-50 transition-colors"
              >
                <Eye size={15} /> View PDF
              </button>

              {/* Divider */}
              <div className="border-t border-gray-100" />

              {/* Send by email (optional) */}
              <div>
                <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">
                  Send by email <span className="normal-case font-normal text-gray-400">(optional)</span>
                </label>
                <div className="flex gap-2">
                  <input
                    type="email"
                    className="flex-1 border border-gray-200 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-200 focus:border-blue-400"
                    placeholder="customer@company.com"
                    value={sendEmail}
                    onChange={(e) => setSendEmail(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && !sending && sendEmail.trim() && handleSend()}
                  />
                  <button
                    type="button"
                    onClick={handleSend}
                    disabled={sending || approving || !sendEmail.trim()}
                    className="flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-40 transition-colors whitespace-nowrap"
                  >
                    {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                    {sending ? 'Sending…' : 'Send'}
                  </button>
                </div>
              </div>

              {/* Error */}
              {sendError && (
                <p className="text-xs text-red-600 bg-red-50 rounded-lg px-3 py-2">{sendError}</p>
              )}
            </div>

            {/* Footer */}
            <div className="px-6 pb-5 flex gap-3">
              <button type="button" onClick={() => setSendModal(false)}
                className="flex-1 py-2.5 rounded-lg border border-gray-300 text-sm font-semibold text-gray-600 hover:bg-gray-50 transition-colors">
                Cancel
              </button>
              <button
                type="button"
                onClick={handleApprove}
                disabled={approving || sending}
                className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-lg bg-[#1B5E20] text-white text-sm font-bold hover:bg-[#2E7D32] disabled:opacity-50 transition-colors"
              >
                {approving ? <><Loader2 size={14} className="animate-spin" /> Approving…</> : <><CheckCircle2 size={14} /> Approve</>}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Client Registry Modal ─────────────────────────────────────── */}
      {registryOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[80vh] flex flex-col">
            {/* Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
              <div className="flex items-center gap-2">
                <BookOpen size={18} className="text-indigo-600" />
                <h2 className="text-base font-bold text-gray-900">Client Registry</h2>
                <span className="text-xs text-gray-400 font-normal ml-1">({registryCustomers.length} customers)</span>
              </div>
              <button onClick={() => { setRegistryOpen(false); setRegistrySearch(''); }}
                className="text-gray-400 hover:text-gray-700 transition-colors">
                <X size={18} />
              </button>
            </div>

            {/* Search */}
            <div className="px-6 py-3 border-b border-gray-100">
              <div className="relative">
                <input
                  className="w-full pl-8 pr-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-300"
                  placeholder="Filter by company name…"
                  value={registrySearch}
                  onChange={(e) => setRegistrySearch(e.target.value)}
                  autoFocus
                />
                <svg className="absolute left-2.5 top-2.5 text-gray-400 pointer-events-none" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
              </div>
            </div>

            {/* Table */}
            <div className="overflow-y-auto flex-1">
              {registryLoading ? (
                <div className="flex items-center justify-center py-12 text-gray-400 text-sm gap-2">
                  <Loader2 size={16} className="animate-spin" /> Loading…
                </div>
              ) : filteredRegistry.length === 0 ? (
                <p className="text-center text-sm text-gray-400 py-12">No customers found.</p>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-gray-50 text-xs font-semibold text-gray-500 uppercase tracking-wide">
                      <th className="px-4 py-2 text-left">Company</th>
                      <th className="px-4 py-2 text-left">Address</th>
                      <th className="px-4 py-2 text-left">Contact</th>
                      <th className="px-4 py-2 text-left">PO / Att</th>
                      <th className="px-2 py-2"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRegistry.map((c) => (
                      <tr key={c.id} className="border-t border-gray-100 hover:bg-indigo-50/40 transition-colors group">
                        <td className="px-4 py-2.5">
                          <p className="font-semibold text-gray-900">{c.company_name}</p>
                          {c.extra_line && <p className="text-xs text-gray-400">{c.extra_line}</p>}
                        </td>
                        <td className="px-4 py-2.5 text-gray-600">
                          {[c.street, c.postcode, c.city].filter(Boolean).join(', ') || <span className="text-gray-300">—</span>}
                        </td>
                        <td className="px-4 py-2.5 text-gray-600">
                          {c.contact_name || <span className="text-gray-300">—</span>}
                        </td>
                        <td className="px-4 py-2.5 text-gray-600 text-xs">
                          {c.po_number && <div>PO: {c.po_number}</div>}
                          {c.att && <div>Att: {c.att}</div>}
                          {!c.po_number && !c.att && <span className="text-gray-300">—</span>}
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              type="button"
                              onClick={() => { applyCustomer(c); setRegistryOpen(false); setRegistrySearch(''); }}
                              className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 transition-colors whitespace-nowrap"
                              title="Use this customer">
                              Select
                            </button>
                            <button
                              type="button"
                              onClick={() => deleteCustomer(c.id)}
                              className="text-gray-300 hover:text-red-500 transition-colors"
                              title="Delete">
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
