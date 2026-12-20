'use client';

import { useState, useMemo, useCallback, useRef, useEffect, Fragment } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { monthBalances, type StatementRow } from '@/lib/statement-chain';
import { CASH_LINES, STAFF_GROUPS, VAT_LINE, cashLineClassifier, staffGroupOf, type CashBill, type CashLink, type CashTx } from '@/lib/cashflow-lines';
import { supabase } from '@/lib/supabase-browser';
import { DEPOSIT_COLUMNS, supersededDeposits, type DepositRow } from '@/lib/deposit-invoices';
import { useActiveLocations, restaurantsOnly } from '@/lib/use-locations';
import { loadCustomers, forecastCustomers } from '@/lib/customer-data';
import { parseOpenTableCsv, summariseOpenTable, OpenTableParseError } from '@/lib/opentable-csv';
import { parseShiftCSV, parseNum, parseDate, SECTION_NAMES } from '@/lib/orderbird-shift-csv';
import type { ShiftCat, ShiftProduct, ShiftParseResult } from '@/lib/orderbird-shift-csv';
import { OrderbirdSyncBar } from '@/components/orderbird-sync-bar';
import { SalesCharts } from '@/components/sales-charts';
import { ForecastChanges } from '@/components/forecast-changes';
import { parseGdpduZip, GdpduParseError } from '@/lib/gdpdu';
import { isoWeek, isoWeekYear, isoWeekRange, isoWeeksInYear, currentISOWeek } from '@/lib/iso-week';
import { shiftClosedCheckerFor } from '@/lib/opening-hours';
import type { GdpduShift, GdpduSummary } from '@/lib/gdpdu';
import type { OpenTableSummary } from '@/lib/opentable-csv';
import type { WoltInvoiceData } from '@/lib/wolt-invoice';
import type { WoltShiftBreakdown } from '@/lib/wolt-sales-report';
import type { WoltServicesData } from '@/lib/wolt-services';
import type { WoltSetResult, WoltCoverageIssue } from '@/lib/wolt-set';
import type { LieferandoSetResult } from '@/lib/lieferando-statement';

/** What the Wolt purchases import reports back. */
interface WoltPurchaseSummary {
  orders: number; lines: number; rejected: number; products: number;
  grossCents: number; from: string; to: string; venues: string[];
  check: {
    daysCompared: number; daysMatching: number; daysUnchecked: number;
    differing: { date: string; exportGross: number; woltGross: number | null; diff: number | null }[];
  };
}

/** What the webshop import reports back about a file. */
interface WebshopImportSummary {
  total: number; counted: number; skipped: number;
  netCents: number; grossCents: number;
  from: string; to: string; reassigned: number;
}
import { findCoverageIssues } from '@/lib/wolt-set';

/** A row of wolt_shift_sales, as stored. */
interface WoltShiftRowDb {
  sale_date:       string;
  shift:           'lunch' | 'dinner';
  orders:          number;
  net_sales:       number;
  refund_est:      number;
  /** Lieferando only: stamp-card redemptions, negative. Absent on Wolt rows. */
  stamp_card_est?: number | null;
  commission:      number;
  net_pre_ads:     number;
  advertising_est: number;
  net_final:       number;
}

/** Webshop lines: order count and net sales, each as dateKey → amount. */
interface WebshopLineMaps {
  orders: Record<string, number>;
  net:    Record<string, number>;
}

/** The five Wolt P&L lines, each as dateKey → amount. */
interface WoltLineMaps {
  /** Order net before refunds are taken off. */
  preRefunds:  Record<string, number>;
  /** Refunds, held positive so the row can print its own minus sign. */
  refunds:     Record<string, number>;
  /** Stamp-card redemptions (Lieferando), held positive. Empty on Wolt. */
  stampCards:  Record<string, number>;
  preCom:      Record<string, number>;
  commission:  Record<string, number>;
  preAds:      Record<string, number>;
  advertising: Record<string, number>;
  net:         Record<string, number>;
  /** Orders delivered, for the count and the net-per-order line. */
  orders:      Record<string, number>;
}
import {
  Upload, FileCheck, AlertCircle, DatabaseZap, Info,
  MapPin, CalendarDays, BarChart3, TableProperties,
  ChevronLeft, ChevronRight, TrendingUp, Receipt, Percent, Euro,
  Loader2, SlidersHorizontal, Ban, FileText,
} from 'lucide-react';
import { useT } from '@/lib/i18n';

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

type Location = { id: string; name: string };

/** Catering sold out of no particular store, kept beside the restaurants. */
const CATERING_KEY = '__catering';

/**
 * Catering events paid at a store's till rather than invoiced.
 *
 * The till books them as that store's sales; they are catering, not the
 * store's business. Each one is taken out of the store's Z-report in
 * shift_reports (the comment there says so) and added back here, under the
 * Catering line, so the group total is unchanged and the store is not
 * flattered. Net amounts.
 */
const TILL_CATERING: { date: string; net: number; note: string }[] = [
  { date: '2026-12-10', net: 4670.09, note: 'Catering-Event, bezahlt in Eschborn (Bon 9-12820, Visa, 5.141,00 € brutto)' },
];

/**
 * Catering forecast, net per month and year (agreed 17.12.2026: 15.000 € for 2027,
 * about what was invoiced in 2026). Spread evenly over the days, so only the days
 * still to come count, as with the restaurants' forecast.
 */
const CATERING_FORECAST: Record<string, number> = { '2027': 1250 };

/**
 * The first month whose incoming bills are complete enough to cost.
 *
 * Before this the inbox was missing whole runs of supplier invoices — Metro,
 * Leleithner, FFD and Fruveg all have gaps through July and August — so a
 * COGS line for those months would understate cost and flatter the margin.
 * The line is left empty rather than wrong.
 */
const COGS_FROM = '2026-09';

/** The bill categories that are cost of goods, and the line each one feeds. */
const COGS_CATEGORIES = {
  'Food Cost':   'food',
  'Drinks Cost': 'drinks',
  'Packaging':   'packaging',
} as const;

/** Cost of goods for one month, split the way the bills are categorised. */
type CogsBucket = { food: number; drinks: number; packaging: number; total: number };

/**
 * SG&A — the cost of running the business, in the order the block shows it.
 *
 * Read from the bills by invoice date, exactly as COGS is, so the two halves of
 * the margin are measured the same way. Several bill categories can feed one
 * line where the distinction does not earn a row of its own.
 *
 * A line shows blank rather than zero when no bill carries its category that
 * month. Most of these costs are still paid without an invoice ever reaching
 * the inbox — rent above all — and a confident 0 would read as "nothing was
 * spent" when it means "nothing was filed".
 */
const SGA_LINES: { key: string; label: string; categories: string[] }[] = [
  { key: 'rent',      label: 'Rent',                   categories: ['Rent'] },
  { key: 'utilities', label: 'Utilities & energy',     categories: ['Utilities', 'Fuel & Energy', 'Fuel Cost'] },
  { key: 'software',  label: 'Software & technology',  categories: ['Software & Technology'] },
  { key: 'delivery',  label: 'Delivery platform fees', categories: ['Delivery Platform Fees'] },
  /**
   * What the card and wallet providers charge.
   *
   * Sales are recorded gross — the till rings the full amount and the webshop
   * records what the customer paid — so the provider's cut is a cost and has
   * to appear here or the margin is overstated. It cannot come from the bills:
   * PayPal and Amex net their fee off before paying out, so no invoice exists
   * to upload. The figures come from the statements instead, which is why this
   * line names no bill category.
   */
  { key: 'payment_fees', label: 'Payment provider fees', categories: [] },
  { key: 'cleaning',  label: 'Cleaning & hygiene',     categories: ['Cleaning Services'] },
  { key: 'marketing', label: 'Marketing',              categories: ['Marketing'] },
  { key: 'repairs',   label: 'Repairs & maintenance',  categories: ['Repairs & Maintenance'] },
  { key: 'other',     label: 'Other operating costs',  categories: ['Other'] },
];

/**
 * A supplier whose cost is already counted from its own statement.
 *
 * Kept narrow on purpose: each pattern is the provider's own name and nothing
 * a food supplier could share. See groupOpex for why it matters.
 */
/**
 * Bills whose P&L cost is not their invoice net.
 *
 * G + K Automobile Eschborn, RE 633071843 (30.09.2026): a vehicle invoice of
 * 23.484,92 € gross. Yumas paid 4.049,69 € on 30.10 — the VAT of 3.749,69 €,
 * which is reclaimable, plus 300 € net; the rest was not paid by Yumas. Only
 * the 300 € is a cost of the business, so the 19.735 € net would have
 * overstated October's repairs line roughly twentyfold.
 */
const PL_NET_OVERRIDE: Record<string, number> = {
  '49addac9-9898-4549-a687-43cbf250b00b': 300,
};

const PAYMENT_PROVIDER = /\bnexi\b|\bpaypal\b|american\s+express|\bamex\b|\bstripe\b/i;

/** Platforms whose charges are already deducted inside their own sales figure. */
const NETTED_IN_SALES = /\bwolt\b/i;

/**
 * The providers that keep their fee out of the payout, so it never reaches the
 * bank and exists only on their own monthly statement.
 *
 * Nexi is not among them: it invoices and debits separately, so its fee is read
 * from nexi_statements instead. These are keys of month_documents.
 */
const WITHHELD_FEES = ['paypal', 'amex', 'stripe', 'pluxee'];

/** How each of those reads in the fold-out under the fee line. */
const FEE_LABEL: Record<string, string> = {
  paypal: 'PayPal — Gebühren, vom Auszahlungsbetrag einbehalten',
  amex:   'Amex — Gebühren, vom Auszahlungsbetrag einbehalten',
  stripe: 'Stripe — Gebühren, vom Auszahlungsbetrag einbehalten',
  pluxee: 'Pluxee — Gebühren, von der Auszahlung einbehalten',
};

/**
 * Staff costs are deliberately not read from the bills.
 *
 * Wages leave the account as transfers, not invoices, and the few bills marked
 * Labour (an agency, the Edenred benefit cards) are a sliver of the real figure
 * — 2.918 € against the ~104.000 € a month the payroll actually costs. Showing
 * the sliver would be worse than showing nothing, so the row stays blank until
 * the payroll data is wired in.
 */
const STAFF_FROM_BILLS = false;

/**
 * The bill category that belongs to staff costs rather than SG&A.
 *
 * No SG&A line claims it, so before this these bills fell out of the P&L
 * entirely — 6.853 € of September's staff cost among them. They now sit on the
 * staff line, which is where the money went.
 */
const STAFF_CATEGORY = 'Labour';

/**
 * Levies on the payroll that are in no FiBu-Journal and arrive as no bill, by
 * the month they are for (agreed 15.12.2026). `from` is the first month a rate
 * applies to; the next entry of the same name replaces it.
 *
 * Added only to months with a journal filed: a typed or forecast staff cost is
 * a statement about the whole figure.
 */
const STAFF_LEVIES: { name: string; from: string; monthly: number }[] = [
  /* The Vorschuss is debited every two months: 1.663,06 € to March, 2.004,56 €
     since. May's 3.925,22 € also carried the remainder for 2025. */
  { name: 'Berufsgenossenschaft',   from: '2026-01', monthly: 1663.06 / 2 },
  { name: 'Berufsgenossenschaft',   from: '2026-05', monthly: 2004.56 / 2 },
  /* Paid once a year for the year before. Estimate for 2026: what 2025 cost,
     11.160 € (paid 08.05.2026). Update when the 2026 notice arrives. */
  { name: 'Ausgleichsabgabe (ca.)', from: '2026-01', monthly: 11160 / 12 },
];
const staffLeviesFor = (month: string): { name: string; net: number }[] => {
  const by = new Map<string, number>();
  for (const l of STAFF_LEVIES) if (month >= l.from) by.set(l.name, l.monthly);
  return [...by].map(([name, net]) => ({ name, net }));
};
/** Counted from STAFF_LEVIES; a notice filed as a bill must not count again. */
const LEVY_PAYEE = /berufsgenossenschaft|\bBGN\b|landeswohlfahrtsverband|integrationsamt/i;

/**
 * Staff cost standing in until the payroll is wired in.
 *
 * Shown in red, the colour this house uses for a figure somebody put in and
 * will replace — as against a measured one. Nothing else in the block is red,
 * so the one assumption EBITDA rests on is visible at a glance rather than
 * hiding inside a total.
 */
/** The twelve months of 2027, for the cost forecast below. */
const MONTHS_2027 = Array.from({ length: 12 }, (_, i) => `2027-${String(i + 1).padStart(2, '0')}`);

/** Months set one by one (agreed 20.12.2026): shown as they stand, outside the band. */
const STAFF_SET: Record<string, number> = {
  '2026-12': 112500,
  '2027-01': 114000, '2027-02': 115000, '2027-03': 116000,
};

const STAFF_PLACEHOLDER: Record<string, number> = {
  '2026-09': 110000,
  '2026-10': 103000,
  '2026-11': 113000,
  /* 2027: the year's expected average, every month — then held between the
     bounds in STAFF_BAND_2027 against that month's sales. Includes the levies
     and the invoiced staff. */
  ...Object.fromEntries(MONTHS_2027.map(m => [m, 104650])),
  ...STAFF_SET,
};

/**
 * Staff costs in a forecast month stay between these shares of its net sales
 * (agreed 10.11.2026): a strong month needs more people, so never under 45 %;
 * a weak one — August, December — is managed down, so never over 50 %.
 */
/* …and never under 100.000 € in any month: there is only so far a team can be
   cut back, which the 50 % cap would overrun in December. */
/* Lowered by 2,65 % on 15.12.2026, with the 107.500 € average: all four were
   agreed while the P&L took the journal's control total for the cost. May to
   October 2026 that was 4.776 € a month too high, less 1.932 € for the levies
   it left out: 2.844 € net. Before: 45 %, 50 %, 100.000 €. */
const STAFF_BAND_2027 = { floor: 0.438, cap: 0.487, minEur: 97350 };

/**
 * SG&A figures standing in until the real ones arrive, keyed line|month.
 *
 * Shown red like the staff placeholder, and they replace what the bills say for
 * that line and month rather than adding to it — an entered figure is a
 * statement about the whole cost, not a top-up of the part that was invoiced.
 * Energy is the case in point: Süwag and schwarzwald energy are collected by
 * direct debit and send no invoice we file, so the bills show nothing.
 */
/**
 * The 2027 cost forecast per SG&A line, per month (agreed 10.11.2026).
 * Rent is 2026's monthly net — Strabag, Wohnraum, Patricia, Laura Klein, less
 * the central kitchen's sublet, 28.886,02 € — plus 3 %. Software drops as
 * Gastromatic is replaced. Cleaning has no figure yet.
 */
const SGA_FORECAST_2027: Record<string, number> = {
  rent:      Math.round(28886.02 * 1.03 * 100) / 100,
  utilities: 5000,
  software:  1500,
  delivery:  750,
  marketing: 1500,
  repairs:   4000,
  other:     2000,
};

const SGA_PLACEHOLDER: Record<string, number> = {
  'utilities|2026-09': 5000,
  'utilities|2026-10': 5000,
  /* November 2026 (agreed 02.12.2026): rent as in Sep/Oct, utilities 5k. */
  'rent|2026-11':      28886.02,
  'utilities|2026-11': 5000,
  /* December 2026 (20.12.2026): the same. */
  'rent|2026-12':      28886.02,
  'utilities|2026-12': 5000,
  ...Object.fromEntries(MONTHS_2027.flatMap(m => Object.entries(SGA_FORECAST_2027).map(([k, v]) => [`${k}|${m}`, v]))),
};

/**
 * Months whose payment fees are set at the share of net sales the given months
 * ran at, until that month's Nexi statement is in. November 2026: the Sep/Oct
 * rate (agreed 02.12.2026) — only Amex's statement had arrived, which would
 * have shown a fraction of the month's fees as if it were all of them.
 */
const PAYMENT_FEE_RATE_FROM: Record<string, string[]> = {
  '2026-11': ['2026-09', '2026-10'],
  '2026-12': ['2026-09', '2026-10'],
};

/** Payment provider fees forecast as a share of net sales, in %, per month. */
const PAYMENT_FEE_FORECAST_PCT: Record<string, number> = Object.fromEntries(MONTHS_2027.map(m => [m, 1]));

/**
 * Gross margin assumed for months still to come, in % of net sales.
 *
 * The driver of the cost forecast: COGS for such a month is its net sales ×
 * (1 − margin), and gross profit what is left. Red, as a figure somebody set;
 * the COGS and gross profit worked out from it are orange, like the sales
 * forecast they rest on. The supplier bills take over once the month is over,
 * not with its first bill: a drinks contract spread over ten months had made
 * 2027 show 792 € of COGS a month and a 99.7 % margin.
 * No split into food, drinks and packaging yet (agreed 09.11.2026).
 *
 * 2027 (agreed 20.12.2026): 70 % in January, then a quarter point more every
 * month, up to 72.75 % in December, for the initiatives planned.
 */
const GM_FORECAST: Record<string, number> = {
  '2026-12': 69, // October 69.0 %, November 69.4 %
  ...Object.fromEntries(MONTHS_2027.map((m, i) => [m, 70 + i * 0.25])),
};

/** How a forecast month's COGS divide, where we say so: the bills of September to November 2026. */
const COGS_SPLIT: Record<string, { food: number; drinks: number; packaging: number }> = {
  '2026-12': { food: 0.845, drinks: 0.125, packaging: 0.03 },
};

/**
 * SG&A expected for a month whose bills are still coming in, keyed line|month.
 *
 * The line shows this or what is booked, whichever is more, until the month is
 * closed; from then on the bills alone. December 2026 (20.12.2026), from
 * September to November without one-offs: software without September's hardware,
 * repairs without the Lufttechnik Wartung and the G + K vehicle; other is the
 * usual 1.7k plus Gothaer's 3.7k insurance, booked already.
 */
const SGA_EXPECTED: Record<string, number> = {
  'software|2026-12':  2700,
  'delivery|2026-12':  650,
  'cleaning|2026-12':  2000,
  'marketing|2026-12': 2400,
  'repairs|2026-12':   4000,
  'other|2026-12':     5400,
};

/** A month stays open to the 10th of the next one: its last bills arrive in those days. */
const firstOpenMonth = () => new Date(Date.now() - 10 * 864e5)
  .toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' }).slice(0, 7);

/** What SG&A came to in one month, split by line. */
type OpexBucket = { lines: Record<string, number>; total: number };

/** Net sales for one restaurant in one month, split by shift. */
type GroupBucket = { lunch: number; dinner: number; total: number };

type WeekData = {
  week_start:       string;
  week_end:         string | null;
  total_revenue:    number;
  gross_food:       number;
  gross_drinks:     number;
  net_revenue:      number;
  tax_total:        number;
  tips:             number;
  inhouse_revenue:  number;
  takeaway_revenue: number;
};

type ShiftRow = {
  id:                  string;
  report_date:         string;
  z_report_number:     string;
  shift_type:          'lunch' | 'dinner' | null;
  gross_total:         number;
  gross_food:          number;
  gross_beverages:     number;
  net_total:           number;
  vat_total:           number;
  tips:                number;
  inhouse_total:       number;
  takeaway_total:      number;
  cancellations_count: number;
  cancellations_total: number;
  /** A note on the shift — an event, a problem, why the number looks odd. */
  comment?:            string | null;
};

type DayAgg = {
  shiftCount:          number;
  grossTotal:          number;
  grossFood:           number;
  grossDrinks:         number;
  netTotal:            number;
  vatTotal:            number;
  tips:                number;
  inhouseTotal:        number;
  takeawayTotal:       number;
  cancellationsCount:  number;
  cancellationsTotal:  number;
};

type ProductRow = {
  item_name:        string;
  category:         string | null;
  quantity:         number;
  unit_price:       number;
  total_price:      number;
  inhouse_revenue:  number;
  takeaway_revenue: number;
};

type WeeklySummary = {
  weekStart:     string | null;
  weekEnd:       string | null;
  grossTotal:    number;
  grossFood:     number;
  grossDrinks:   number;
  netTotal:      number;
  taxTotal:      number;
  tips:          number;
  inhouseTotal:  number;
  takeawayTotal: number;
};

type WeeklyParseResult = {
  rows:            ProductRow[];
  summary:         WeeklySummary | null;
  categoryRevenue: Record<string, number>;
  error?:          string;
};

type MonthlyParseResult = {
  year:               number;
  month:              number;
  fromZ:              string;
  toZ:                string;
  grossTotal:         number;
  grossFood:          number;
  grossDrinks:        number;
  netTotal:           number;
  vatTotal:           number;
  tips:               number;
  inhouseTotal:       number;
  takeawayTotal:      number;
  cancellationsCount: number;
  cancellationsTotal: number;
  error?:             string;
};

type QShiftProduct = {
  product_name: string;
  quantity:     number;
  gross_sales:  number;
  report_date:  string;
  shift_type:   'lunch' | 'dinner' | null;
};

type WeeklyBatchItem = {
  fileName: string;
  result:   WeeklyParseResult;
  status:   'pending' | 'saving' | 'saved' | 'error';
  errorMsg?: string;
};

type ShiftConfidence = 'high' | 'medium' | 'low';

type ShiftBatchItem = {
  fileName:          string;
  result:            ShiftParseResult;
  detectedType:      'lunch' | 'dinner';
  confidence:        ShiftConfidence;
  manualOverride?:   'lunch' | 'dinner';
  dateOverride?:     string; // YYYY-MM-DD — overrides parsed date before saving
  status:            'pending' | 'saving' | 'saved' | 'error';
  errorMsg?:         string;
};

type ForecastSettings = {
  shift_type:             'lunch' | 'dinner';
  week_base_net:          number;
  growth_rate:            number;
  weight_mon:             number; weight_tue: number; weight_wed: number; weight_thu: number;
  weight_fri:             number; weight_sat: number; weight_sun: number;
  closed_weekdays?:       string[]; // e.g. ['mon', 'sun']
  default_spend_per_guest: number | null;
  guests_mon: number | null; guests_tue: number | null; guests_wed: number | null;
  guests_thu: number | null; guests_fri: number | null; guests_sat: number | null;
  guests_sun: number | null;
};

// Draft: weights stored as pct strings; closedDays lists days the store is shut
type DraftSettings = {
  weekBaseNet: string;
  growthRate:  string;
  mon: string; tue: string; wed: string; thu: string; fri: string; sat: string;
  closedDays: string[]; // days of week the store is closed for this shift
  defaultSpendPerGuest: string;
  guestsMon: string; guestsTue: string; guestsWed: string; guestsThu: string;
  guestsFri: string; guestsSat: string; guestsSun: string;
};

type ClosureDay = {
  id:           string;
  closure_date: string;
  shift_type:   'lunch' | 'dinner' | 'all';
  reason:       string | null;
  /** 'closed' shuts the shift that day; 'open' opens one the weekly pattern shuts. */
  kind:         'closed' | 'open';
};

type ForecastOverride = {
  id:            string;
  forecast_date: string;
  shift_type:    'lunch' | 'dinner';
  net_revenue:   number;
  note:          string | null;
};

type DailyForecastRow = {
  forecast_date:   string;
  shift_type:      'lunch' | 'dinner';
  est_guests:      number | null;
  spend_per_guest: number | null;
};

const DEFAULT_DRAFT: DraftSettings = {
  weekBaseNet:'0', growthRate:'0',
  mon:'14.3', tue:'14.3', wed:'14.3', thu:'14.3', fri:'14.3', sat:'14.3',
  closedDays: [],
  defaultSpendPerGuest: '',
  guestsMon: '', guestsTue: '', guestsWed: '', guestsThu: '',
  guestsFri: '', guestsSat: '', guestsSun: '',
};

type RowType   = 'section' | 'bold' | 'normal' | 'pct';
type RowFormat = 'currency' | 'pct' | 'pct_delta' | 'count';

type WRow = {
  type:      RowType;
  label:     string;
  format?:   RowFormat;
  color?:    'blue' | 'black';
  getValue?: (w: WeekData | null, pw: WeekData | null) => number | null;
};

type DRow = {
  type:      RowType;
  label:     string;
  format?:   RowFormat;
  color?:    'blue' | 'black';
  getValue?: (d: DayAgg | null) => number | null;
};

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate(); // month is 1-based
}

const safeNum = (n: any): number | null =>
  n !== null && n !== undefined && !isNaN(Number(n)) ? Number(n) : null;

const pct = (num: any, denom: any): number | null => {
  const n = safeNum(num), d = safeNum(denom);
  if (n === null || d === null || d === 0) return null;
  return (n / d) * 100;
};

const growth = (curr: any, prev: any): number | null => {
  const c = safeNum(curr), p = safeNum(prev);
  if (c === null || p === null || p === 0) return null;
  return ((c - p) / Math.abs(p)) * 100;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** "2026-08-21" → "21.08.2026" */
const toDe = (iso: string) => iso.split('-').reverse().join('.');

const fmt = (n: number) =>
  new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(n);

const fmtNum = (n: number) =>
  new Intl.NumberFormat('de-DE', { minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(n);

const fmtDate = (d: string | null) =>
  d ? new Date(d + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';

const MONTHS  = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const DOW_SHORT = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const QUARTER_MONTHS: [number,number,number][] = [[1,2,3],[4,5,6],[7,8,9],[10,11,12]];

type DayCol  = { type: 'day';  dateKey: string; day: number; month: number; dow: string };
type WeekCol = { type: 'week'; label: string; wDateKeys: string[] };
type DailyCol = DayCol | WeekCol;
const PAGE_SIZE = 30;
// ─────────────────────────────────────────────────────────────────────────────
// SHIFT AGGREGATION HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function shiftToAgg(sr: ShiftRow): DayAgg {
  return {
    shiftCount:          1,
    grossTotal:          sr.gross_total         ?? 0,
    grossFood:           sr.gross_food          ?? 0,
    grossDrinks:         sr.gross_beverages     ?? 0,
    netTotal:            sr.net_total           ?? 0,
    vatTotal:            sr.vat_total           ?? 0,
    tips:                sr.tips                ?? 0,
    inhouseTotal:        sr.inhouse_total       ?? 0,
    takeawayTotal:       sr.takeaway_total      ?? 0,
    cancellationsCount:  sr.cancellations_count ?? 0,
    cancellationsTotal:  sr.cancellations_total ?? 0,
  };
}

function addAgg(a: DayAgg, b: DayAgg): DayAgg {
  return {
    shiftCount:          a.shiftCount          + b.shiftCount,
    grossTotal:          a.grossTotal          + b.grossTotal,
    grossFood:           a.grossFood           + b.grossFood,
    grossDrinks:         a.grossDrinks         + b.grossDrinks,
    netTotal:            a.netTotal            + b.netTotal,
    vatTotal:            a.vatTotal            + b.vatTotal,
    tips:                a.tips                + b.tips,
    inhouseTotal:        a.inhouseTotal        + b.inhouseTotal,
    takeawayTotal:       a.takeawayTotal       + b.takeawayTotal,
    cancellationsCount:  a.cancellationsCount  + b.cancellationsCount,
    cancellationsTotal:  a.cancellationsTotal  + b.cancellationsTotal,
  };
}

const EMPTY_AGG: DayAgg = { shiftCount:0, grossTotal:0, grossFood:0, grossDrinks:0, netTotal:0, vatTotal:0, tips:0, inhouseTotal:0, takeawayTotal:0, cancellationsCount:0, cancellationsTotal:0 };

function sumMap(map: Record<string, DayAgg>): DayAgg | null {
  const vals = Object.values(map);
  if (!vals.length) return null;
  return vals.reduce<DayAgg>((acc, d) => addAgg(acc, d), { ...EMPTY_AGG });
}

// ─────────────────────────────────────────────────────────────────────────────
// CSV PARSERS
// ─────────────────────────────────────────────────────────────────────────────

function parseWeeklyCSV(raw: string): WeeklyParseResult {
  const content = raw.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').replace(/\r/g,'\n');
  const lines   = content.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length < 5) return { rows:[], summary:null, categoryRevenue:{}, error:'File appears to be empty.' };

  const split = (line: string) => line.split(';').map(v => v.replace(/^"|"$/g,'').trim());

  // Weekly CSVs: [label, Mon, Tue, Wed, Thu, Fri, Sat, Sun, WeekTotal, %share, (trailing empties)]
  // The grand total is always the largest value in the row (total = sum of days > any single day,
  // and is always larger than the %-share column which maxes out at 100).
  const lastNum = (cols: string[]): number => {
    let max = 0;
    for (let i = 1; i < cols.length; i++) {
      const n = parseNum(cols[i]);
      if (n > max) max = n;
    }
    return max;
  };

  let weekStart: string | null = null, weekEnd: string | null = null;
  for (let i = 0; i < Math.min(10, lines.length); i++) {
    const cols = split(lines[i]);
    if (cols[0].toLowerCase().startsWith('date')) {
      weekStart = parseDate(cols[1] ?? '');
      weekEnd   = parseDate(cols[2] ?? '');
      break;
    }
  }

  let section = '';
  const rows: ProductRow[] = [];
  const categoryRevenue: Record<string,number> = {};
  let grossFood = 0, grossDrinks = 0, grossTotal = 0;
  let netTotal  = 0, taxTotal    = 0, tips       = 0;
  let inhouseTotal = 0, takeawayTotal = 0;

  for (const line of lines) {
    const cols  = split(line);
    const first = cols[0].toLowerCase();
    if (cols.every(c => c === '')) { section = ''; continue; }
    if (SECTION_NAMES.has(first))  { section = first; continue; }
    if (first === 'date:' || first === 'z report:') continue;

    switch (section) {
      case 'turnover':
        if (first === 'tip') tips = lastNum(cols);
        break;
      case 'gross turnover':
        if      (first.startsWith('7.'))  grossFood   = lastNum(cols);
        else if (first.startsWith('19.')) grossDrinks = lastNum(cols);
        else if (first === 'total')       grossTotal  = lastNum(cols);
        break;
      case 'net turnover':
        if (first === 'total') netTotal = lastNum(cols);
        break;
      case 'taxes':
        if (first === 'total') taxTotal = lastNum(cols);
        break;
      case 'main categories':
        if (cols[0]) { inhouseTotal += lastNum(cols.slice(0, 9)); takeawayTotal += lastNum(cols.slice(9)); }
        break;
      case 'categories':
        if (cols[0]) { const v = lastNum(cols); if (v > 0) categoryRevenue[cols[0]] = v; }
        break;
      case 'products': {
        if (!cols[0]) break;
        const qty = parseNum(cols[2]), rev = lastNum(cols);
        if (rev > 0 || qty > 0) rows.push({ item_name:cols[0], category:null, quantity:qty, unit_price:qty>0?Math.round((rev/qty)*100)/100:0, total_price:rev, inhouse_revenue:0, takeaway_revenue:0 });
        break;
      }
    }
  }

  if (rows.length === 0 && grossTotal === 0)
    return { rows:[], summary:null, categoryRevenue:{}, error:'Could not parse this file as an Orderbird Z-report.' };

  if (grossTotal === 0) grossTotal = grossFood + grossDrinks;
  // Fallback: derive net from gross minus VAT if parser still missed it
  if (netTotal === 0 && grossTotal > 0 && taxTotal > 0) netTotal = grossTotal - taxTotal;

  return { rows, summary:{ weekStart, weekEnd, grossTotal, grossFood, grossDrinks, netTotal, taxTotal, tips, inhouseTotal, takeawayTotal }, categoryRevenue };
}

function parseMonthlyCSV(raw: string): MonthlyParseResult {
  const empty: MonthlyParseResult = { year:0, month:0, fromZ:'', toZ:'', grossTotal:0, grossFood:0, grossDrinks:0, netTotal:0, vatTotal:0, tips:0, inhouseTotal:0, takeawayTotal:0, cancellationsCount:0, cancellationsTotal:0 };

  const content = raw.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').replace(/\r/g,'\n');
  const lines   = content.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length < 5) return { ...empty, error:'File appears to be empty.' };

  const split = (line: string) => line.split(';').map(v => v.replace(/^"|"$/g,'').trim());

  let year = 0, month = 0, fromZ = '', toZ = '';
  for (let i = 0; i < Math.min(10, lines.length); i++) {
    const cols = split(lines[i]);
    if (cols[0].toLowerCase().startsWith('date')) {
      const d = parseDate(cols[1] ?? '');
      if (d) { year = parseInt(d.slice(0,4), 10); month = parseInt(d.slice(5,7), 10); }
    }
    if (cols[0].toLowerCase().includes('z report')) { fromZ = cols[1] ?? ''; toZ = cols[2] ?? ''; }
  }

  let section = '';
  let grossTotal = 0, grossFood = 0, grossDrinks = 0;
  let netTotal = 0, vatTotal = 0, tips = 0;
  let inhouseTotal = 0, takeawayTotal = 0;
  let cancellationsCount = 0, cancellationsTotal = 0;

  for (const line of lines) {
    const cols  = split(line);
    const first = cols[0].toLowerCase();
    if (cols.every(c => c === '')) { section = ''; continue; }
    if (SECTION_NAMES.has(first))  { section = first; continue; }
    if (first === 'date:' || first === 'z report:') continue;

    switch (section) {
      case 'turnover':
        if (first === 'tip') tips = parseNum(cols[3]);
        break;
      case 'gross turnover':
        if      (first.startsWith('7.'))  grossFood   = parseNum(cols[3]);
        else if (first.startsWith('19.')) grossDrinks = parseNum(cols[3]);
        else if (first === 'total')       grossTotal  = parseNum(cols[3]);
        break;
      case 'net turnover':
        if (first === 'total') netTotal = parseNum(cols[3]);
        break;
      case 'taxes':
        if (first === 'total') vatTotal = parseNum(cols[3]);
        break;
      case 'cancellations':
        if (first === 'total') { cancellationsCount = Math.round(parseNum(cols[2])); cancellationsTotal = parseNum(cols[3]); }
        break;
      case 'main categories': {
        if (!cols[0] || first === 'total') break;
        inhouseTotal  += parseNum(cols[7]);
        takeawayTotal += parseNum(cols[10]);
        break;
      }
    }
  }

  if (grossTotal === 0 && year === 0)
    return { ...empty, error:'Could not parse this file as an Orderbird monthly report. Make sure the date range spans a full month.' };

  return { year, month, fromZ, toZ, grossTotal, grossFood, grossDrinks, netTotal, vatTotal, tips, inhouseTotal, takeawayTotal, cancellationsCount, cancellationsTotal };
}

// ─────────────────────────────────────────────────────────────────────────────
// SHIFT AUTO-CLASSIFIER
// ─────────────────────────────────────────────────────────────────────────────

const LUNCH_KEYWORDS  = /burrito|bowl|taco|enchilada|nacho|quesadilla/i;
const DINNER_KEYWORDS = /cocktail|beer|bier|wine|wein|gin|rum|tequila|vodka|whisky|whiskey|spirit|prosecco|sekt|shot|aperol|campari|margarita|mojito|negroni/i;

function classifyShiftType(
  r: ShiftParseResult,
  /**
   * Whether a shift is closed on a date. The scores below read the sales mix
   * alone, so a quiet evening with little at the bar looks like a lunch — which
   * is how a Saturday dinner Z-report at Taunus was once filed as lunch, on a
   * day Taunus serves no lunch. A Z-report is one shift, so a report on a day
   * that shift is shut can only be the other one.
   */
  isShiftClosed?: (date: string, shift: 'lunch' | 'dinner') => boolean,
): { type: 'lunch' | 'dinner'; confidence: ShiftConfidence } {
  const byHours = (type: 'lunch' | 'dinner', confidence: ShiftConfidence) => {
    if (!isShiftClosed || !r.date) return { type, confidence };
    const other: 'lunch' | 'dinner' = type === 'lunch' ? 'dinner' : 'lunch';
    if (isShiftClosed(r.date, type) && !isShiftClosed(r.date, other)) return { type: other, confidence: 'high' as ShiftConfidence };
    return { type, confidence };
  };

  if (r.grossTotal === 0) return byHours('dinner', 'low');

  let lunchScore  = 0;
  let dinnerScore = 0;

  // Signal 1 — drinks share (19% VAT): strongest signal; no alcohol at lunch
  const drinksShare = r.grossDrinks / r.grossTotal;
  if      (drinksShare < 0.03) lunchScore  += 3;
  else if (drinksShare < 0.08) lunchScore  += 1;
  else if (drinksShare > 0.20) dinnerScore += 3;
  else if (drinksShare > 0.12) dinnerScore += 1;

  // Signal 2 — food share (7% VAT): lunch is almost pure food
  const foodShare = r.grossFood / r.grossTotal;
  if (foodShare > 0.92) lunchScore += 1;

  // Signal 3 — category keyword scan
  for (const cat of r.categories) {
    if (LUNCH_KEYWORDS.test(cat.name))  { lunchScore  += 2; break; }
    if (DINNER_KEYWORDS.test(cat.name)) { dinnerScore += 2; break; }
  }

  // Signal 4 — tips share: evening guests tip more
  const tipsShare = r.grossTotal > 0 ? r.tips / r.grossTotal : 0;
  if      (tipsShare < 0.015) lunchScore  += 1;
  else if (tipsShare > 0.04)  dinnerScore += 1;

  const type = lunchScore >= dinnerScore ? 'lunch' : 'dinner';
  const diff = Math.abs(lunchScore - dinnerScore);
  const confidence: ShiftConfidence = diff >= 3 ? 'high' : diff >= 1 ? 'medium' : 'low';

  return byHours(type, confidence);
}

// ─────────────────────────────────────────────────────────────────────────────
// FORECAST ENGINE
// ─────────────────────────────────────────────────────────────────────────────

// DOW_KEYS indexed by JS getUTCDay() (0=Sun … 6=Sat)
const DOW_WEIGHT_KEYS = [
  'weight_sun','weight_mon','weight_tue','weight_wed',
  'weight_thu','weight_fri','weight_sat',
] as const;
const DOW_GUEST_KEYS = [
  'guests_sun','guests_mon','guests_tue','guests_wed',
  'guests_thu','guests_fri','guests_sat',
] as const;

function computeDailyForecast(dateKey: string, s: ForecastSettings): number {
  if (!s.week_base_net) return 0;
  const d       = new Date(dateKey + 'T12:00:00Z');
  const today   = new Date();
  const refMs   = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const weeksAhead = Math.round((d.getTime() - refMs) / (7 * 24 * 3600 * 1000));
  const growth  = (1 + s.growth_rate / 100) ** Math.max(0, weeksAhead);
  const weight  = s[DOW_WEIGHT_KEYS[d.getUTCDay()]] as number;
  return s.week_base_net * weight * growth;
}

function settingsToDraft(s: ForecastSettings): DraftSettings {
  return {
    weekBaseNet: s.week_base_net.toString(),
    growthRate:  s.growth_rate.toString(),
    mon: (s.weight_mon * 100).toFixed(1),
    tue: (s.weight_tue * 100).toFixed(1),
    wed: (s.weight_wed * 100).toFixed(1),
    thu: (s.weight_thu * 100).toFixed(1),
    fri: (s.weight_fri * 100).toFixed(1),
    sat: (s.weight_sat * 100).toFixed(1),
    closedDays: s.closed_weekdays ?? [],
    defaultSpendPerGuest: s.default_spend_per_guest != null ? String(s.default_spend_per_guest) : '',
    guestsMon: s.guests_mon != null ? String(s.guests_mon) : '',
    guestsTue: s.guests_tue != null ? String(s.guests_tue) : '',
    guestsWed: s.guests_wed != null ? String(s.guests_wed) : '',
    guestsThu: s.guests_thu != null ? String(s.guests_thu) : '',
    guestsFri: s.guests_fri != null ? String(s.guests_fri) : '',
    guestsSat: s.guests_sat != null ? String(s.guests_sat) : '',
    guestsSun: s.guests_sun != null ? String(s.guests_sun) : '',
  };
}

function draftToPayload(d: DraftSettings, type: 'lunch'|'dinner', locationId: string) {
  const closed = new Set(d.closedDays);
  const mon = closed.has('mon') ? 0 : Math.max(0, parseFloat(d.mon) || 0);
  const tue = closed.has('tue') ? 0 : Math.max(0, parseFloat(d.tue) || 0);
  const wed = closed.has('wed') ? 0 : Math.max(0, parseFloat(d.wed) || 0);
  const thu = closed.has('thu') ? 0 : Math.max(0, parseFloat(d.thu) || 0);
  const fri = closed.has('fri') ? 0 : Math.max(0, parseFloat(d.fri) || 0);
  const sat = closed.has('sat') ? 0 : Math.max(0, parseFloat(d.sat) || 0);
  const sun = closed.has('sun') ? 0 : Math.max(0, 100 - mon - tue - wed - thu - fri - sat);
  const total = mon + tue + wed + thu + fri + sat + sun || 100;
  return {
    location_id:      locationId,
    shift_type:       type,
    week_base_net:    parseFloat(d.weekBaseNet) || 0,
    growth_rate:      parseFloat(d.growthRate)  || 0,
    weight_mon: mon/total, weight_tue: tue/total, weight_wed: wed/total,
    weight_thu: thu/total, weight_fri: fri/total, weight_sat: sat/total,
    weight_sun: sun/total,
    closed_weekdays:         [...closed],
    default_spend_per_guest: parseFloat(d.defaultSpendPerGuest) || null,
    guests_mon: parseInt(d.guestsMon) || null,
    guests_tue: parseInt(d.guestsTue) || null,
    guests_wed: parseInt(d.guestsWed) || null,
    guests_thu: parseInt(d.guestsThu) || null,
    guests_fri: parseInt(d.guestsFri) || null,
    guests_sat: parseInt(d.guestsSat) || null,
    guests_sun: parseInt(d.guestsSun) || null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// ROW DEFINITIONS
// ─────────────────────────────────────────────────────────────────────────────

const WEEKLY_ROWS: WRow[] = [
  { type:'section', label:'REVENUE' },
  { type:'bold',   label:'Total Gross Revenue',     color:'blue',  format:'currency',  getValue:(w)=>safeNum(w?.total_revenue) },
  { type:'pct',    label:'Revenue growth (%)',       color:'black', format:'pct_delta', getValue:(w,pw)=>growth(safeNum(w?.total_revenue), safeNum(pw?.total_revenue)) },
  { type:'normal', label:'Food Revenue (7% VAT)',    color:'blue',  format:'currency',  getValue:(w)=>safeNum(w?.gross_food) },
  { type:'pct',    label:'Food share (%)',           color:'black', format:'pct',       getValue:(w)=>pct(safeNum(w?.gross_food), safeNum(w?.total_revenue)) },
  { type:'normal', label:'Drinks Revenue (19% VAT)', color:'blue',  format:'currency',  getValue:(w)=>safeNum(w?.gross_drinks) },
  { type:'pct',    label:'Drinks share (%)',         color:'black', format:'pct',       getValue:(w)=>pct(safeNum(w?.gross_drinks), safeNum(w?.total_revenue)) },
  { type:'normal', label:'Tips',                     color:'blue',  format:'currency',  getValue:(w)=>safeNum(w?.tips) },
  { type:'section', label:'NET REVENUE' },
  { type:'bold',   label:'Net Revenue',              color:'blue',  format:'currency',  getValue:(w)=>safeNum(w?.net_revenue) },
  { type:'pct',    label:'Net growth (%)',           color:'black', format:'pct_delta', getValue:(w,pw)=>growth(safeNum(w?.net_revenue), safeNum(pw?.net_revenue)) },
  { type:'normal', label:'VAT',                      color:'blue',  format:'currency',  getValue:(w)=>safeNum(w?.tax_total) },
  { type:'pct',    label:'Effective VAT rate (%)',   color:'black', format:'pct',       getValue:(w)=>pct(safeNum(w?.tax_total), safeNum(w?.net_revenue)) },
  { type:'section', label:'CHANNEL MIX' },
  { type:'normal', label:'In-house Revenue',         color:'blue',  format:'currency',  getValue:(w)=>safeNum(w?.inhouse_revenue) },
  { type:'pct',    label:'In-house share (%)',       color:'black', format:'pct',       getValue:(w)=>pct(safeNum(w?.inhouse_revenue), safeNum(w?.total_revenue)) },
  { type:'normal', label:'Takeaway Revenue',         color:'blue',  format:'currency',  getValue:(w)=>safeNum(w?.takeaway_revenue) },
  { type:'pct',    label:'Takeaway share (%)',       color:'black', format:'pct',       getValue:(w)=>pct(safeNum(w?.takeaway_revenue), safeNum(w?.total_revenue)) },
  { type:'section', label:'COSTS' },
  { type:'normal', label:'Food Cost',                color:'black', format:'currency',  getValue:()=>null },
  { type:'pct',    label:'Food cost (%)',            color:'black', format:'pct',       getValue:()=>null },
  { type:'normal', label:'Drinks Cost',              color:'black', format:'currency',  getValue:()=>null },
  { type:'pct',    label:'Drinks cost (%)',          color:'black', format:'pct',       getValue:()=>null },
  { type:'normal', label:'Labour Cost',              color:'black', format:'currency',  getValue:()=>null },
  { type:'pct',    label:'Labour cost (%)',          color:'black', format:'pct',       getValue:()=>null },
  { type:'section', label:'PROFITABILITY' },
  { type:'bold',   label:'Gross Profit',             color:'black', format:'currency',  getValue:()=>null },
  { type:'pct',    label:'Gross margin (%)',         color:'black', format:'pct',       getValue:()=>null },
  { type:'bold',   label:'EBITDA',                   color:'black', format:'currency',  getValue:()=>null },
  { type:'pct',    label:'EBITDA margin (%)',        color:'black', format:'pct',       getValue:()=>null },
];

const DAILY_ROWS: DRow[] = [
  { type:'section', label:'REVENUE' },
  { type:'bold',   label:'Total Gross Revenue',     color:'blue',  format:'currency', getValue:(d)=>safeNum(d?.grossTotal) },
  { type:'normal', label:'Food (7% VAT)',            color:'blue',  format:'currency', getValue:(d)=>safeNum(d?.grossFood) },
  { type:'pct',    label:'Food share (%)',           color:'black', format:'pct',      getValue:(d)=>pct(d?.grossFood, d?.grossTotal) },
  { type:'normal', label:'Beverages (19% VAT)',      color:'blue',  format:'currency', getValue:(d)=>safeNum(d?.grossDrinks) },
  { type:'pct',    label:'Beverages share (%)',      color:'black', format:'pct',      getValue:(d)=>pct(d?.grossDrinks, d?.grossTotal) },
  { type:'normal', label:'Tips',                     color:'blue',  format:'currency', getValue:(d)=>safeNum(d?.tips) },
  { type:'section', label:'NET REVENUE' },
  { type:'bold',   label:'Net Revenue',              color:'blue',  format:'currency', getValue:(d)=>safeNum(d?.netTotal) },
  { type:'normal', label:'VAT',                      color:'blue',  format:'currency', getValue:(d)=>safeNum(d?.vatTotal) },
  { type:'pct',    label:'Effective VAT rate (%)',   color:'black', format:'pct',      getValue:(d)=>pct(d?.vatTotal, d?.netTotal) },
  { type:'section', label:'CHANNEL MIX' },
  { type:'normal', label:'In-house Revenue',         color:'blue',  format:'currency', getValue:(d)=>safeNum(d?.inhouseTotal) },
  { type:'pct',    label:'In-house share (%)',       color:'black', format:'pct',      getValue:(d)=>pct(d?.inhouseTotal, d?.grossTotal) },
  { type:'normal', label:'Takeaway Revenue',         color:'blue',  format:'currency', getValue:(d)=>safeNum(d?.takeawayTotal) },
  { type:'pct',    label:'Takeaway share (%)',       color:'black', format:'pct',      getValue:(d)=>pct(d?.takeawayTotal, d?.grossTotal) },
  { type:'section', label:'SHIFTS & CANCELLATIONS' },
  { type:'normal', label:'Shifts uploaded',          color:'black', format:'count',    getValue:(d)=>safeNum(d?.shiftCount) },
  { type:'normal', label:'Cancellation count',       color:'black', format:'count',    getValue:(d)=>safeNum(d?.cancellationsCount) },
  { type:'normal', label:'Cancellation value (€)',   color:'black', format:'currency', getValue:(d)=>safeNum(d?.cancellationsTotal) },
];

// ─────────────────────────────────────────────────────────────────────────────
// MONTHLY P&L TYPES + ROWS
// ─────────────────────────────────────────────────────────────────────────────

type MonthlyReportData = {
  report_month:        number;
  report_year:         number;
  gross_total:         number | null;
  gross_food:          number | null;
  gross_beverages:     number | null;
  net_total:           number | null;
  vat_total:           number | null;
  tips:                number | null;
  inhouse_total:       number | null;
  takeaway_total:      number | null;
  cancellations_count: number | null;
  cancellations_total: number | null;
};

type MRow = {
  type:      RowType;
  label:     string;
  color?:    string;
  format?:   RowFormat;
  getValue?: (m: MonthlyReportData | null, pm: MonthlyReportData | null) => number | null;
};

const MONTHLY_ROWS: MRow[] = [
  { type:'section', label:'REVENUE' },
  { type:'bold',   label:'Total Gross Revenue',      color:'blue',  format:'currency',  getValue:(m)=>safeNum(m?.gross_total) },
  { type:'pct',    label:'Y/Y Sales growth (%)',       color:'black', format:'pct_delta', getValue:(m,pm)=>growth(safeNum(m?.gross_total), safeNum(pm?.gross_total)) },
  { type:'normal', label:'Food Revenue (7% VAT)',     color:'blue',  format:'currency',  getValue:(m)=>safeNum(m?.gross_food) },
  { type:'pct',    label:'Food share (%)',            color:'black', format:'pct',       getValue:(m)=>pct(safeNum(m?.gross_food), safeNum(m?.gross_total)) },
  { type:'normal', label:'Drinks Revenue (19% VAT)',  color:'blue',  format:'currency',  getValue:(m)=>safeNum(m?.gross_beverages) },
  { type:'pct',    label:'Drinks share (%)',          color:'black', format:'pct',       getValue:(m)=>pct(safeNum(m?.gross_beverages), safeNum(m?.gross_total)) },
  { type:'normal', label:'Tips',                      color:'blue',  format:'currency',  getValue:(m)=>safeNum(m?.tips) },
  { type:'section', label:'NET REVENUE' },
  { type:'bold',   label:'Net Revenue',               color:'blue',  format:'currency',  getValue:(m)=>safeNum(m?.net_total) },
  { type:'pct',    label:'Y/Y Net growth (%)',        color:'black', format:'pct_delta', getValue:(m,pm)=>growth(safeNum(m?.net_total), safeNum(pm?.net_total)) },
  { type:'normal', label:'VAT',                       color:'blue',  format:'currency',  getValue:(m)=>safeNum(m?.vat_total) },
  { type:'pct',    label:'Effective VAT rate (%)',    color:'black', format:'pct',       getValue:(m)=>pct(safeNum(m?.vat_total), safeNum(m?.net_total)) },
  { type:'section', label:'CHANNEL MIX' },
  { type:'normal', label:'In-house Revenue',          color:'blue',  format:'currency',  getValue:(m)=>safeNum(m?.inhouse_total) },
  { type:'pct',    label:'In-house share (%)',        color:'black', format:'pct',       getValue:(m)=>pct(safeNum(m?.inhouse_total), safeNum(m?.gross_total)) },
  { type:'normal', label:'Takeaway Revenue',          color:'blue',  format:'currency',  getValue:(m)=>safeNum(m?.takeaway_total) },
  { type:'pct',    label:'Takeaway share (%)',        color:'black', format:'pct',       getValue:(m)=>pct(safeNum(m?.takeaway_total), safeNum(m?.gross_total)) },
  { type:'section', label:'CANCELLATIONS' },
  { type:'normal', label:'Cancellation count',        color:'black', format:'count',     getValue:(m)=>safeNum(m?.cancellations_count) },
  { type:'normal', label:'Cancellation value (€)',    color:'black', format:'currency',  getValue:(m)=>safeNum(m?.cancellations_total) },
  { type:'section', label:'COSTS' },
  { type:'normal', label:'Food Cost',                 color:'black', format:'currency',  getValue:()=>null },
  { type:'pct',    label:'Food cost (%)',             color:'black', format:'pct',       getValue:()=>null },
  { type:'normal', label:'Labour Cost',               color:'black', format:'currency',  getValue:()=>null },
  { type:'pct',    label:'Labour cost (%)',           color:'black', format:'pct',       getValue:()=>null },
  { type:'section', label:'PROFITABILITY' },
  { type:'bold',   label:'Gross Profit',              color:'black', format:'currency',  getValue:()=>null },
  { type:'pct',    label:'Gross margin (%)',          color:'black', format:'pct',       getValue:()=>null },
  { type:'bold',   label:'EBITDA',                    color:'black', format:'currency',  getValue:()=>null },
  { type:'pct',    label:'EBITDA margin (%)',         color:'black', format:'pct',       getValue:()=>null },
];

// ─────────────────────────────────────────────────────────────────────────────
// PAGE
// ─────────────────────────────────────────────────────────────────────────────

export default function SalesReportsPage() {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { t } = useT();

  // Tab / sub-tab
  const [activeTab,   setActiveTab]   = useState<'upload'|'daily'|'forecast'|'charts'>('daily');
  const [subTab,      setSubTab]      = useState<'daily'|'weekly'|'monthly'>('daily');
  /**
   * Which numbered section of the daily P&L is on screen. They used to run one
   * under the other, which meant scrolling past a hundred rows to reach Wolt.
   */
  const [plSection, setPlSection] = useState<'summary'|'orderbird'|'wolt'|'webshop'|'lieferando'>('summary');
  const [reportType,  setReportType]  = useState<'weekly'|'shift'|'monthly'|'manual'|'wolt'|'webshop'|'opentable'|'gdpdu'|'lieferando'>('shift');

  /* ── Webshop: one CSV export holding every order ── */
  const [webshopRows,    setWebshopRows]    = useState<Record<string, unknown>[]>([]);
  const [webshopSummary, setWebshopSummary] = useState<WebshopImportSummary | null>(null);
  const [webshopError,   setWebshopError]   = useState<string | null>(null);
  const [webshopParsing, setWebshopParsing] = useState(false);
  const [webshopSaved,   setWebshopSaved]   = useState<number | null>(null);
  /* OpenTable reservations. The export names no restaurant, so the rows are
     filed against whichever location is selected above. */
  const [otRows,    setOtRows]    = useState<Record<string, unknown>[]>([]);
  const [otSummary, setOtSummary] = useState<OpenTableSummary | null>(null);
  const [otError,   setOtError]   = useState<string | null>(null);
  const [otSaved,   setOtSaved]   = useState<number | null>(null);
  /* The Orderbird GDPdU archive — a whole year of bills, rebuilt into shifts. */
  const [gdShifts,  setGdShifts]  = useState<GdpduShift[]>([]);
  const [gdSummary, setGdSummary] = useState<GdpduSummary | null>(null);
  const [gdError,   setGdError]   = useState<string | null>(null);
  const [gdParsing, setGdParsing] = useState(false);
  const [gdSaved,   setGdSaved]   = useState<number | null>(null);
  /** Days already held for this location that the archive would replace. */
  const [gdExisting, setGdExisting] = useState<{ days: number; shifts: number } | null>(null);

  /* ── Wolt: a five-day document set (invoice + netting + sales report) ──
     Only the self-billing invoice carries the period totals; the other two are
     posted along with it so the upload stays traceable. Parsing happens
     server-side because the PDFs need a real PDF reader. */
  const [woltSets,    setWoltSets]    = useState<WoltSetResult[]>([]);
  const [woltError,   setWoltError]   = useState<string | null>(null);
  const [woltParsing, setWoltParsing] = useState(false);
  /** "3 of 12" while a folder of zips is being read. */
  const [woltProgress, setWoltProgress] = useState<{ done: number; total: number } | null>(null);
  const [woltSaved,   setWoltSaved]    = useState<number | null>(null);
  // Lieferando — one statement PDF per week, read the same way
  const [lfSets,    setLfSets]    = useState<LieferandoSetResult[]>([]);
  const [lfError,   setLfError]   = useState<string | null>(null);
  const [lfParsing, setLfParsing] = useState(false);
  const [lfSaved,   setLfSaved]   = useState<number | null>(null);
  /* The purchases export — order items, uploaded through the same Wolt card. */
  const [woltItemRows,    setWoltItemRows]    = useState<Record<string, unknown>[]>([]);
  const [woltItemSummary, setWoltItemSummary] = useState<WoltPurchaseSummary | null>(null);
  const [woltItemsSaved,  setWoltItemsSaved]  = useState<number | null>(null);

  // Manual entry form state
  const blankManual = () => ({
    date: new Date().toISOString().slice(0, 10),
    shiftType: 'dinner' as 'lunch' | 'dinner',
    zNumber: '',
    grossTotal: '', grossFood: '', grossDrinks: '',
    netTotal: '', vatTotal: '', tips: '',
    inhouseTotal: '', takeawayTotal: '',
    cancellationsCount: '', cancellationsTotal: '',
  });
  const [manualForm, setManualForm] = useState(blankManual);
  const setMF = (k: string, v: string) => setManualForm(p => ({ ...p, [k]: v }));

  const handleAddManual = useCallback(() => {
    const f = manualForm;
    if (!f.date) return;
    const result: ShiftParseResult = {
      date:               f.date,
      zReportNumber:      f.zNumber,
      grossTotal:         parseFloat(f.grossTotal)         || 0,
      grossFood:          parseFloat(f.grossFood)          || 0,
      grossDrinks:        parseFloat(f.grossDrinks)        || 0,
      netTotal:           parseFloat(f.netTotal)           || 0,
      vatTotal:           parseFloat(f.vatTotal)           || 0,
      tips:               parseFloat(f.tips)               || 0,
      inhouseTotal:       parseFloat(f.inhouseTotal)       || 0,
      takeawayTotal:      parseFloat(f.takeawayTotal)      || 0,
      cancellationsCount: parseInt(f.cancellationsCount)   || 0,
      cancellationsTotal: parseFloat(f.cancellationsTotal) || 0,
      categories: [],
      products:   [],
    };
    setShiftBatch(prev => [...prev, {
      fileName:     `Manual entry · ${f.date}`,
      result,
      detectedType: f.shiftType,
      confidence:   'high',
      manualOverride: f.shiftType,
      status:       'pending',
    }]);
    setManualForm(blankManual());
  }, [manualForm]);

  // Shared controls
  const [location, setLocation] = useState<Location | null>(null);

  /**
   * "Group" is not a location: it stands for every restaurant added together.
   *
   * The daily maps already sum rows that share a date, so dropping the location
   * filter turns each query into a company-wide one without touching the
   * aggregation. Only the Summary section is offered — the detail sections
   * describe one restaurant's shifts and would not mean anything combined.
   */
  const GROUP_ID = 'group';
  const isGroup  = location?.id === GROUP_ID;
  const [year,     setYear]     = useState(new Date().getFullYear());
  const [quarter,  setQuarter]  = useState<number>(Math.ceil((new Date().getMonth() + 1) / 3));

  /* Which COGS cell has been opened out, if any. A cost line answers 'how
     much'; the question straight after is always 'to whom', so a cell opens
     into the suppliers behind it. */
  const [cogsDrill, setCogsDrill] = useState<{ part: string; colKey: string } | null>(null);
  /** Cash flow staff costs opened into its four groups. */
  const [staffSplit, setStaffSplit] = useState(false);
  /* The note under the group P&L explains how every line is built, which is
     worth having but not worth 140px of table every time the page opens. */
  const [showPnlNote, setShowPnlNote] = useState(false);
  /** The month (or FY) whose caterings are listed in the pop-up. */
  const [cateringDetail, setCateringDetail] = useState<string | null>(null);

  // Ref for daily table — scroll handled after yearShiftRows is declared below
  const dailyScrollRef = useRef<HTMLDivElement>(null);

  // Inline booking-cell editor state
  const [editingBookingCell, setEditingBookingCell] = useState<{
    date: string; shift: 'lunch' | 'dinner'; field: 'bookings' | 'walk_ins'; draft: string;
  } | null>(null);

  /**
   * Overriding the sales forecast for one shift, straight in the daily sheet.
   * Saved into sales_forecasts, so it is the forecast from then on — the
   * Forecast changes tab compares the day against it ("last forecast").
   */
  const [salesFcstEdit, setSalesFcstEdit] = useState<{ date: string; shift: 'lunch' | 'dinner'; draft: string } | null>(null);
  const saveSalesFcst = async (date: string, shift: 'lunch' | 'dinner', draft: string) => {
    setSalesFcstEdit(null);
    const v = Number(String(draft).replace(/\./g, '').replace(',', '.'));
    if (!location || isGroup || !Number.isFinite(v) || v < 0) return;
    const { error } = await supabase.from('sales_forecasts').upsert(
      { location_id: location.id, forecast_date: date, shift_type: shift, net_total: Math.round(v * 100) / 100, source: 'manual override' },
      { onConflict: 'location_id,forecast_date,shift_type' });
    if (error) { alert(`Forecast not saved: ${error.message}`); return; }
    queryClient.invalidateQueries({ queryKey: ['sales-forecasts'] });
    queryClient.invalidateQueries({ queryKey: ['sales-forecasts-month'] });
  };

  const [editingFcstCell, setEditingFcstCell] = useState<{
    date: string; shift: 'lunch' | 'dinner'; field: 'est_guests' | 'spend_per_guest'; draft: string;
  } | null>(null);

  // Upload state
  const [fileName,       setFileName]       = useState<string | null>(null);
  const [weeklyResult,   setWeeklyResult]   = useState<WeeklyParseResult | null>(null);
  const [weeklyBatch,    setWeeklyBatch]    = useState<WeeklyBatchItem[]>([]);
  const [shiftBatch,     setShiftBatch]     = useState<ShiftBatchItem[]>([]);
  const [monthlyResult,  setMonthlyResult]  = useState<MonthlyParseResult | null>(null);
  const [parseError,     setParseError]     = useState<string | null>(null);
  const [importing,     setImporting]     = useState(false);
  const [isDragging,    setIsDragging]    = useState(false);
  const [weeklyPage,    setWeeklyPage]    = useState(0);

  // Day modal (edit / delete)
  const [activeDayKey,       setActiveDayKey]       = useState<string | null>(null);
  const [editingShiftId,     setEditingShiftId]     = useState<string | null>(null);
  const [editDraft,          setEditDraft]          = useState<Record<string, string>>({});
  const [savingEdit,         setSavingEdit]         = useState(false);
  const [confirmDeleteId,    setConfirmDeleteId]    = useState<string | null>(null);
  const [reassignId,         setReassignId]         = useState<string | null>(null);
  // Shift comments — written in the day pop-up, flagged on the summary
  const [commentEditId,      setCommentEditId]      = useState<string | null>(null);
  const [commentDraft,       setCommentDraft]       = useState('');
  const [savingComment,      setSavingComment]      = useState(false);
  const [reassignDate,       setReassignDate]       = useState('');
  const [savingReassign,     setSavingReassign]     = useState(false);
  const [confirmDelDelivery,    setConfirmDelDelivery]    = useState(false);
  const [editingForecastKey,    setEditingForecastKey]    = useState<string | null>(null); // "lunch:dateKey" | "dinner:dateKey"
  const [forecastDraft,         setForecastDraft]         = useState<{ netRevenue: string; note: string }>({ netRevenue: '', note: '' });
  const [savingForecastOverride,setSavingForecastOverride]= useState(false);
  const [confirmDelOverrideKey, setConfirmDelOverrideKey] = useState<string | null>(null);
  const [dayFcstDraft, setDayFcstDraft] = useState<{
    lunchGuests: string; lunchSpend: string;
    dinnerGuests: string; dinnerSpend: string;
  } | null>(null);
  const [savingDayFcst, setSavingDayFcst] = useState(false);
  const [confirmResetDayFcst, setConfirmResetDayFcst] = useState(false);
  const [resettingDayFcst,    setResettingDayFcst]    = useState(false);

  // Forecast
  const [showForecastPanel, setShowForecastPanel] = useState(false);
  const [lunchDraft,  setLunchDraft]  = useState<DraftSettings>(DEFAULT_DRAFT);
  const [dinnerDraft, setDinnerDraft] = useState<DraftSettings>(DEFAULT_DRAFT);
  const [savingForecast, setSavingForecast] = useState(false);

  // Closures
  const [showClosuresPanel, setShowClosuresPanel] = useState(false);
  const [closureForm, setClosureForm] = useState<{ date: string; shiftType: 'lunch'|'dinner'|'all'; reason: string }>
    ({ date: '', shiftType: 'all', reason: '' });
  const [addingClosure, setAddingClosure] = useState(false);

  // ── Queries ────────────────────────────────────────────────────────────────

  // ZK is a production site, not a restaurant, so it is not offered here.
  const { data: allLocations = [] } = useActiveLocations();
  const locations: Location[] = useMemo(() => restaurantsOnly(allLocations), [allLocations]);

  // Weekly imports
  /**
   * Uploaded weekly Z-reports — one restaurant's, never the group's.
   *
   * There are nine of them, all Westend, all from the spring. A single
   * restaurant's statement cannot stand in for the group's week, so in group
   * mode this is not read at all and the week is derived from the shifts of
   * every restaurant instead. See weekMap.
   */
  const { data: weeklyImports = [] } = useQuery({
    queryKey: ['weekly-sales', location?.id, year],
    enabled: !!location && !isGroup,
    queryFn: async () => {
      const { data } = await supabase
        .from('sales_imports')
        .select('week_start,week_end,total_revenue,gross_food,gross_drinks,net_revenue,tax_total,tips,inhouse_revenue,takeaway_revenue')
        .eq('location_id', location!.id)
        .gte('week_start', `${year}-01-01`)
        .lte('week_start', `${year}-12-31`)
        .order('week_start', { ascending: true });
      return (data ?? []) as WeekData[];
    },
  });

  // Monthly reports
  // Bills for the selected location — used to populate cost rows in monthly P&L
  type BillRecord = {
    id: string; net_amount: number; category: string | null;
    location_label: string | null; period_type: string | null;
    period_start: string | null; period_end: string | null;
  };
  const { data: locationBills = [] } = useQuery<BillRecord[]>({
    queryKey: ['bills-monthly', location?.name, year],
    enabled: !!location && activeTab === 'daily',
    queryFn: async () => {
      const { data } = await supabase
        .from('bills')
        .select('id,net_amount,category,location_label,period_type,period_start,period_end')
        .eq('location_label', location!.name);
      return (data ?? []) as BillRecord[];
    },
  });

  // Shift reports for daily view — fetch the full quarter at once
  const { data: shiftRows = [] } = useQuery({
    queryKey: ['shift-reports', location?.id, year, quarter],
    enabled: !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      let q = supabase
        .from('shift_reports')
        .select('id,report_date,z_report_number,shift_type,gross_total,gross_food,gross_beverages,net_total,vat_total,tips,inhouse_total,takeaway_total,cancellations_count,cancellations_total,comment')
        .gte('report_date', qStart)
        .lte('report_date', qEnd)
        .order('report_date', { ascending: true });
      // Group covers every restaurant; the day maps sum rows sharing a date.
      if (!isGroup) q = q.eq('location_id', location!.id);
      const { data } = await q;
      return (data ?? []) as ShiftRow[];
    },
  });

  /**
   * Every shift this location has ever recorded, for the monthly view.
   *
   * The monthly P&L reads as a continuous history rather than a year at a
   * time: a restaurant's trend is the thing being looked at, and a year
   * dropdown cuts it exactly where the comparison matters.
   */
  /* The monthly and weekly summaries read every year, and so do the weekday
     charts under the daily table, so all three need the unbounded queries below. */
  const monthlyTabOn = !!location && activeTab === 'daily';

  /**
   * Which restaurants a query covers.
   *
   * One id for a single restaurant, every restaurant for the group — and the
   * restaurants only, so the weekly and monthly group totals are the same set.
   * ZK is a production site and sells nothing over a till.
   *
   * The six "all" queries below each filtered on location!.id outright, which
   * is why the whole weekly sheet was blank for the group: it asked for a
   * location id that is not a location.
   */
  const scopeIds = useMemo(
    () => (isGroup ? locations.map(l => l.id) : location ? [location.id] : []),
    [isGroup, locations, location],
  );
  const scopeKey = scopeIds.join(',');

  const { data: allShiftRows = [] } = useQuery({
    /* Keyed on the scope, not the location: the group is many ids and they are
       what decides the answer. */
    queryKey: ['shift-reports-all', scopeKey],
    /* Was gated to the monthly sub-tab alone, so the weekly Orderbird row sat
       empty even for a single restaurant. */
    enabled: monthlyTabOn && scopeIds.length > 0,
    queryFn: async () => {
      const all: ShiftRow[] = [];
      for (let pg = 0; ; pg++) {
        const { data, error } = await supabase
          .from('shift_reports')
          .select('report_date,shift_type,gross_total,gross_food,gross_beverages,net_total,vat_total,tips,inhouse_total,takeaway_total,cancellations_count,cancellations_total')
          .in('location_id', scopeIds)
          .order('report_date')
          .range(pg * 1000, (pg + 1) * 1000 - 1);
        if (error) throw error;
        if (!data?.length) break;
        all.push(...(data as ShiftRow[]));
        if (data.length < 1000) break;
      }
      return all;
    },
  });

  /**
   * The sales forecast — total net sales per restaurant, day and shift, all
   * channels together (supabase/add_sales_forecasts.sql). Only days from today
   * on are shown as forecast; a day that has passed is reported, or empty.
   * Summed over the scope, so the group shows the three restaurants together.
   */
  const { data: rawForecastRows = [] } = useQuery({
    queryKey: ['sales-forecasts', scopeKey],
    enabled: !!location && activeTab === 'daily' && scopeIds.length > 0,
    queryFn: async () => {
      /* Paged: the forecast runs a year ahead, well past PostgREST's 1000-row
         cap — read in one go, the last restaurant written fell off the sheet. */
      type Row = { location_id: string; forecast_date: string; shift_type: 'lunch' | 'dinner'; net_total: number };
      const out: Row[] = [];
      for (let p = 0; ; p++) {
        const { data, error } = await supabase.from('sales_forecasts')
          .select('location_id,forecast_date,shift_type,net_total').in('location_id', scopeIds)
          .order('id').range(p * 1000, p * 1000 + 999);
        if (error) return out; // the table arrives with supabase/add_sales_forecasts.sql
        out.push(...((data ?? []) as Row[]));
        if ((data ?? []).length < 1000) return out;
      }
    },
  });
  /**
   * Shifts already closed at the till from today on. Once Orderbird has a
   * shift, its forecast stands down: today's lunch, closed at 15:00, was shown
   * as Orderbird and forecast at once — counted twice in the day's total.
   */
  const { data: reportedFromToday = [] } = useQuery({
    queryKey: ['shift-reports-from-today', scopeKey],
    enabled: !!location && activeTab === 'daily' && scopeIds.length > 0,
    queryFn: async () => {
      const _now = new Date();
      const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
      const { data } = await supabase.from('shift_reports')
        .select('location_id,report_date,shift_type').in('location_id', scopeIds).gte('report_date', today);
      return (data ?? []) as { location_id: string; report_date: string; shift_type: string }[];
    },
  });
  /** The forecast still to count: days from today on, shifts not yet reported. */
  const salesForecastRows = useMemo(() => {
    const done = new Set(reportedFromToday.map(r => `${r.location_id}|${r.report_date}|${r.shift_type}`));
    return rawForecastRows.filter(r => !done.has(`${r.location_id}|${r.forecast_date}|${r.shift_type}`));
  }, [rawForecastRows, reportedFromToday]);
  const salesFcst = useMemo(() => {
    const _now = new Date();
    const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
    const out = { lunch: {} as Record<string, number>, dinner: {} as Record<string, number>, day: {} as Record<string, number> };
    for (const r of salesForecastRows) {
      if (r.forecast_date < today) continue;
      const v = Number(r.net_total ?? 0);
      out[r.shift_type][r.forecast_date] = (out[r.shift_type][r.forecast_date] ?? 0) + v;
      out.day[r.forecast_date] = (out.day[r.forecast_date] ?? 0) + v;
    }
    return out;
  }, [salesForecastRows]);

  /**
   * The delivery and event channels across every year, for the monthly
   * summary. Each is the same table and the same filters the daily summary
   * reads for a quarter; only the date bounds differ.
   */
  const { data: allWoltRows = [] } = useQuery({
    queryKey: ['wolt-shift-sales-all', scopeKey],
    enabled: monthlyTabOn && scopeIds.length > 0,
    queryFn: async () => {
      const all: { location_id: string; sale_date: string; shift: 'lunch' | 'dinner'; net_sales: number; net_final: number | null }[] = [];
      for (let pg = 0; ; pg++) {
        const { data } = await supabase.from('wolt_shift_sales')
          .select('location_id,sale_date,shift,net_sales,net_final').in('location_id', scopeIds)
          .order('sale_date').range(pg * 1000, (pg + 1) * 1000 - 1);
        if (!data?.length) break;
        all.push(...(data as typeof all));
        if (data.length < 1000) break;
      }
      return all;
    },
  });

  const { data: allLieferandoRows = [] } = useQuery({
    queryKey: ['lieferando-shift-sales-all', scopeKey],
    enabled: monthlyTabOn && scopeIds.length > 0,
    queryFn: async () => {
      const all: { sale_date: string; shift: 'lunch' | 'dinner'; net_final: number | null }[] = [];
      for (let pg = 0; ; pg++) {
        const { data } = await supabase.from('lieferando_shift_sales')
          .select('sale_date,shift,net_final').in('location_id', scopeIds)
          .order('sale_date').range(pg * 1000, (pg + 1) * 1000 - 1);
        if (!data?.length) break;
        all.push(...(data as typeof all));
        if (data.length < 1000) break;
      }
      return all;
    },
  });

  /* Too Good To Go bag sales, spread over the open days on import (supabase/add_tgtg_sales.sql). */
  const { data: allTgtgRows = [] } = useQuery({
    queryKey: ['tgtg-sales-all', scopeKey],
    enabled: monthlyTabOn && scopeIds.length > 0,
    queryFn: async () => {
      const all: { sale_date: string; shift: 'lunch' | 'dinner'; net: number }[] = [];
      for (let pg = 0; ; pg++) {
        const { data, error } = await supabase.from('tgtg_sales')
          .select('sale_date,shift,net').in('location_id', scopeIds)
          .order('sale_date').range(pg * 1000, (pg + 1) * 1000 - 1);
        if (error || !data?.length) break;
        all.push(...(data as typeof all));
        if (data.length < 1000) break;
      }
      return all;
    },
  });

  const { data: allWoltCredits = [] } = useQuery({
    queryKey: ['wolt-month-credits-all', scopeKey],
    enabled: monthlyTabOn && scopeIds.length > 0,
    queryFn: async () => {
      const { data } = await supabase.from('wolt_month_credits')
        .select('location_id,month,net').in('location_id', scopeIds);
      return (data ?? []) as { location_id: string; month: string; net: number }[];
    },
  });

  const { data: allWebshopRows = [] } = useQuery({
    queryKey: ['webshop-orders-all', scopeKey],
    enabled: monthlyTabOn && scopeIds.length > 0,
    queryFn: async () => {
      const all: { sale_date: string; shift: 'lunch' | 'dinner'; net_cents: number }[] = [];
      for (let pg = 0; ; pg++) {
        const { data } = await supabase.from('webshop_orders')
          .select('sale_date,shift,net_cents').in('location_id', scopeIds).eq('counts', true)
          .order('sale_date').range(pg * 1000, (pg + 1) * 1000 - 1);
        if (!data?.length) break;
        all.push(...(data as typeof all));
        if (data.length < 1000) break;
      }
      return all;
    },
  });

  const { data: allOutgoingBills = [] } = useQuery({
    /* Catering is filed under the issuing location's NAME, not its id, so this
       one scopes by name — the group taking every restaurant's. */
    queryKey: ['outgoing-bills-all', isGroup ? 'group' : location?.name],
    enabled: monthlyTabOn,
    queryFn: async () => {
      let q = supabase.from('outgoing_bills')
        .select(`shift_type,${DEPOSIT_COLUMNS}`)
        .eq('paid_in_store', false)
        .or('invoice_number.is.null,invoice_number.not.ilike.BB%');
      q = isGroup
        ? q.in('issuing_location', locations.map(l => l.name))
        : q.eq('issuing_location', location!.name);
      const { data } = await q;
      const dropped = supersededDeposits((data ?? []) as unknown as DepositRow[]);
      return ((data ?? []) as unknown as { id: string; event_date: string | null; shift_type: 'lunch' | 'dinner' | null; net_total: number }[])
        .filter(r => !dropped.has(r.id));
    },
  });

  /**
   * Net sales per month, per shift, per channel — the daily summary rolled up.
   *
   * Orderbird is the till; Wolt is the settled figure after refunds, fees and
   * advertising, with the month's Wolt+ credit spread across its shifts by
   * their share of sales, exactly as the daily view does; the webshop counts
   * paid, completed orders; bills are event invoices not settled at the till.
   */
  /** `forecast` is the sales forecast for days not yet reported — shown in orange, counted in the totals. */
  type ChannelSums = { orderbird: number; webshop: number; wolt: number; lieferando: number; bills: number; tgtg: number; forecast: number };
  type MonthSummary = {
    lunch: ChannelSums; dinner: ChannelSums; day: ChannelSums;
    /** Days the till ran that shift — the denominator for net sales per shift. */
    shifts: { lunch: Set<string>; dinner: Set<string> };
  };
  /**
   * The same roll-up, over whatever period the caller keys by — a month for
   * the monthly view, an ISO week for the weekly one. Written once because the
   * two differ in nothing but the key, and two copies would drift.
   */
  const buildChannelSummary = useCallback((keyOf: (date: string) => string) => {
    const out: Record<string, MonthSummary> = {};
    const zero = (): ChannelSums => ({ orderbird: 0, webshop: 0, wolt: 0, lieferando: 0, bills: 0, tgtg: 0, forecast: 0 });
    const at = (key: string) => out[key] ?? (out[key] = {
      lunch: zero(), dinner: zero(), day: zero(),
      shifts: { lunch: new Set(), dinner: new Set() },
    });
    const add = (date: string, shift: 'lunch' | 'dinner' | null, ch: keyof ChannelSums, v: number) => {
      if (!date || !Number.isFinite(v)) return;
      const m = at(keyOf(date));
      if (shift) m[shift][ch] += v;
      m.day[ch] += v;
    };

    for (const r of allShiftRows) {
      add(r.report_date, r.shift_type, 'orderbird', safeNum(r.net_total) ?? 0);
      // A shift counts once per day, however many Z-reports it produced.
      if (r.shift_type === 'lunch' || r.shift_type === 'dinner') {
        at(keyOf(r.report_date)).shifts[r.shift_type].add(r.report_date);
      }
    }
    for (const r of allWebshopRows) add(r.sale_date, r.shift, 'webshop', r.net_cents / 100);
    for (const r of allWoltRows)    add(r.sale_date, r.shift, 'wolt', Number(r.net_final ?? 0));
    for (const r of allLieferandoRows) add(r.sale_date, r.shift, 'lieferando', Number(r.net_final ?? 0));
    for (const r of allTgtgRows) add(r.sale_date, r.shift, 'tgtg', Number(r.net ?? 0));
    for (const b of allOutgoingBills) {
      if (!b.event_date) continue;
      add(b.event_date, b.shift_type, 'bills', Number(b.net_total ?? 0));
      /* A shift worked for a group and billed by invoice is a shift, even
         though the till was never opened. Saturday 24.10. at Westend was
         exactly that — KACTUS, 1.750 €, no Z-report — and the week counted
         five lunches with six worked. On a day that also has a Z-report the
         set already holds the date, so nothing is counted twice. */
      if (b.shift_type === 'lunch' || b.shift_type === 'dinner') {
        at(keyOf(b.event_date)).shifts[b.shift_type].add(b.event_date);
      }
    }

    /* The forecast for each shift not yet reported. Its shifts count too, so a
       week half reported and half forecast still divides by the right number. */
    for (const sh of ['lunch', 'dinner'] as const) {
      for (const [d, v] of Object.entries(salesFcst[sh])) {
        if (v <= 0) continue;
        add(d, sh, 'forecast', v);
        at(keyOf(d)).shifts[sh].add(d);
      }
    }

    /* A Wolt+ credit is income for a whole calendar month, so it is shared out
       over that month's sales and each share lands in the period its own day
       belongs to — which for a week straddling two months is the right one. */
    for (const c of allWoltCredits) {
      const mk = c.month.slice(0, 7);
      /* A credit belongs to one restaurant, so it is shared over that
         restaurant's own Wolt sales. Spreading it over the group's would leave
         the total right and every week wrong. */
      const inMonth = allWoltRows.filter(r =>
        r.sale_date.startsWith(mk) && (!c.location_id || r.location_id === c.location_id));
      const base = inMonth.reduce((t, r) => t + Number(r.net_sales), 0);
      if (base <= 0) continue;
      for (const r of inMonth) {
        add(r.sale_date, r.shift, 'wolt', Number(c.net) * (Number(r.net_sales) / base));
      }
    }
    return out;
  }, [allShiftRows, allWebshopRows, allWoltRows, allLieferandoRows, allTgtgRows, allWoltCredits, allOutgoingBills, salesFcst]);

  const monthlySummary = useMemo(
    () => buildChannelSummary(d => d.slice(0, 7)),
    [buildChannelSummary],
  );

  /** Keyed "2026-W39", so the same week a year earlier is one string away. */
  const weeklySummary = useMemo(
    () => buildChannelSummary(d => `${isoWeekYear(d)}-W${String(isoWeek(d)).padStart(2, '0')}`),
    [buildChannelSummary],
  );

  const { data: allMonthlyReports = [] } = useQuery({
    queryKey: ['monthly-reports-all', location?.id],
    enabled: !!location && activeTab === 'daily' && subTab === 'monthly',
    queryFn: async () => {
      const { data } = await supabase
        .from('monthly_reports')
        .select('report_month,report_year,gross_total,gross_food,gross_beverages,net_total,vat_total,tips,inhouse_total,takeaway_total,cancellations_count,cancellations_total')
        .eq('location_id', location!.id)
        .order('report_year').order('report_month');
      return (data ?? []) as MonthlyReportData[];
    },
  });

  /* ── Group monthly: every restaurant side by side ──────────────────────────
     The monthly sheet is written for one location, so "Group" had nothing to
     show. These read the same tables the daily summary reads, but for all
     restaurants at once and keeping location_id, so each one can have its own
     column. Loaded only on the Group monthly view. */
  const groupMonthlyOn = isGroup && activeTab === 'daily' && subTab === 'monthly';

  /** Every row of a table, paged past Supabase's 1000-row ceiling. */
  const fetchAllRows = useCallback(async (table: string, columns: string, order: string) => {
    const out: Record<string, unknown>[] = [];
    for (let pg = 0; ; pg++) {
      const { data, error } = await supabase.from(table).select(columns)
        .order(order).range(pg * 1000, (pg + 1) * 1000 - 1);
      if (error) throw new Error(`${table}: ${error.message}`);
      if (!data?.length) break;
      out.push(...(data as unknown as Record<string, unknown>[]));
      if (data.length < 1000) break;
    }
    return out;
  }, []);

  const { data: gmShifts = [] } = useQuery({
    queryKey: ['group-monthly', 'shifts'], enabled: groupMonthlyOn,
    queryFn: () => fetchAllRows('shift_reports', 'location_id,report_date,shift_type,net_total', 'report_date'),
  });
  const { data: gmWebshop = [] } = useQuery({
    queryKey: ['group-monthly', 'webshop'], enabled: groupMonthlyOn,
    /* Unpaid checkouts are not sales — the daily sheet and Forecast changes skip them too. */
    queryFn: async () => (await fetchAllRows('webshop_orders', 'location_id,sale_date,shift,net_cents,counts', 'sale_date')).filter(r => r.counts === true),
  });
  const { data: gmWolt = [] } = useQuery({
    queryKey: ['group-monthly', 'wolt'], enabled: groupMonthlyOn,
    queryFn: () => fetchAllRows('wolt_shift_sales', 'location_id,sale_date,shift,net_sales,net_final', 'sale_date'),
  });
  const { data: gmTgtg = [] } = useQuery({
    queryKey: ['group-monthly', 'tgtg'], enabled: groupMonthlyOn,
    queryFn: () => fetchAllRows('tgtg_sales', 'location_id,sale_date,shift,net', 'sale_date').catch(() => []),
  });
  const { data: gmWoltCredits = [] } = useQuery({
    queryKey: ['group-monthly', 'wolt-credits'], enabled: groupMonthlyOn,
    queryFn: () => fetchAllRows('wolt_month_credits', 'location_id,month,net', 'month'),
  });
  /**
   * The part of a bill the payroll already carries.
   *
   * An Edenred invoice is two things on one page: the fees for loading the
   * cards (Aufladegebühr, Einrichtungsgebühr — 19 % VAT) and the benefit
   * itself, the Sachbezug (0 %). The Sachbezug is booked through the payroll
   * and is inside the FiBu-Journal's cost, so counting the whole invoice
   * counted it twice. Only the fees belong on the bill side.
   *
   * Taken from the bill's own line items, by the Sachbezug lines, and
   * subtracted from its net — not by summing the fee lines, because a couple
   * of older invoices stored the fee line gross. The Sachbezug line is 0 %,
   * so its net and gross agree and it is the safe one to subtract.
   */
  const { data: gmPayrollLines = [] } = useQuery({
    queryKey: ['group-monthly', 'payroll-lines'], enabled: groupMonthlyOn,
    queryFn: async () => {
      const { data, error } = await supabase.from('bill_lines')
        .select('bill_id,description,line_total').ilike('description', '%sachbezug%');
      if (error) { console.warn(`[P&L] bill_lines unreadable: ${error.message}`); return []; }
      return (data ?? []) as { bill_id: string; line_total: number }[];
    },
  });
  /** Per bill, what is left once the payroll's share is taken out. */
  const inPayroll = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of gmPayrollLines) m.set(l.bill_id, (m.get(l.bill_id) ?? 0) + Number(l.line_total ?? 0));
    return m;
  }, [gmPayrollLines]);
  const billNet = useCallback(
    (b: Record<string, unknown>) => PL_NET_OVERRIDE[String(b.id)] ?? Number(b.net_amount ?? 0) - (inPayroll.get(String(b.id)) ?? 0),
    [inPayroll]);

  /* What the payroll cost per month, from the FiBu-Journal. Read via
     the server route: the table is closed to the browser client. */
  const { data: gmPayrollRows = [] } = useQuery({
    queryKey: ['group-monthly', 'payroll'], enabled: groupMonthlyOn,
    queryFn: async () => {
      const res = await fetch('/api/staff-costs');
      if (!res.ok) { console.warn('[P&L] staff costs unreadable'); return []; }
      const j = await res.json();
      return (j.months ?? []) as { month: string; total: number }[];
    },
  });
  /** Payroll per month, keyed 2026-09. */
  const groupPayroll = useMemo(() => {
    const m: Record<string, number> = {};
    for (const r of gmPayrollRows) m[String(r.month).slice(0, 7)] = Number(r.total);
    return m;
  }, [gmPayrollRows]);

  /* Nexi bills its fees monthly and debits them; PayPal and Amex keep theirs
     out of the payout. Either way they are a cost of taking the money. */
  const { data: gmNexi = [] } = useQuery({
    queryKey: ['group-monthly', 'nexi-fees'], enabled: groupMonthlyOn,
    queryFn: () => fetchAllRows('nexi_statements', 'period_start,period_end,fees_net', 'period_start'),
  });
  /* Wolt keeps its lending out of the payout, so the bank only ever sees the
     net. The cash flow statement grosses it back up — see groupCashflow. */
  const { data: gmWoltCapital = [] } = useQuery({
    queryKey: ['group-monthly', 'wolt-capital'], enabled: groupMonthlyOn,
    queryFn: () => fetchAllRows('wolt_periods', 'invoice_date,wolt_capital', 'invoice_date'),
  });
  /* Bookings, their bills and the bank's balances are read afresh on every visit
     (staleTime 0): a Kontoauszug filed minutes ago left its month empty here,
     with the whole movement under "unexplained". */
  /* Every booking, for the cash flow statement: which bucket a line falls in
     is decided from its category and narrative. */
  const { data: gmFinancing = [] } = useQuery({
    queryKey: ['group-monthly', 'financing'], enabled: groupMonthlyOn, staleTime: 0,
    queryFn: () => fetchAllRows('cashflow_transactions',
      'id,date,description,amount_cents,direction,category,counterparty,bill_id,outgoing_bill_id', 'id'),
  });
  /* The bills behind the payments: they decide which cost line a payment is. */
  const { data: gmCashBills } = useQuery({
    queryKey: ['group-monthly', 'cash-bills'], enabled: groupMonthlyOn, staleTime: 0,
    queryFn: async () => {
      const [bills, links] = await Promise.all([
        fetchAllRows('bills', 'id,category,supplier_name,gross_amount', 'id'),
        fetchAllRows('transaction_bill_links', 'id,transaction_id,bill_id', 'id'),
      ]);
      return { bills: bills as unknown as CashBill[], links: links as unknown as CashLink[] };
    },
  });
  /** Splits one outgoing payment over the P&L's cost lines. */
  const cashLines = useMemo(
    () => gmCashBills
      ? cashLineClassifier(gmFinancing as unknown as CashTx[], gmCashBills.bills, gmCashBills.links)
      : null,
    [gmFinancing, gmCashBills]);
  const cashParts = cashLines?.parts;
  /* The bank's own opening and closing balances, kept with the Kontoauszug,
     plus what PayPal and Amex withheld — fees and loan — which never reach the
     bank and so exist only on their own statements. */
  const { data: gmBalances = [] } = useQuery({
    queryKey: ['group-monthly', 'balances'], enabled: groupMonthlyOn, staleTime: 0,
    queryFn: async () => {
      const kinds = ['kontoauszug', 'paypal', 'amex', 'stripe', 'pluxee'];
      const read = (cols: string) =>
        supabase.from('month_documents').select(cols).in('kind', kinds);

      let { data, error } = await read('kind,month,filename,opening_balance,closing_balance,working_capital,fees');
      /* The figure columns arrive with supabase/add_paypal_figures.sql, and a
         select naming a column that is not there fails the whole query — so
         fall back to the balances alone rather than losing them too. */
      if (error && /working_capital|fees|opening_balance|closing_balance/.test(error.message)) {
        ({ data, error } = await read('kind,month'));
      }
      /* Say so rather than returning nothing. An empty result is how a missing
         RLS policy looks from here, and reading that as "no statement filed
         yet" hid the balances for a month that had them. */
      if (error) {
        console.warn(`[cash flow] month_documents unreadable: ${error.message}`);
        return [] as Record<string, unknown>[];
      }
      return (data ?? []) as unknown as Record<string, unknown>[];
    },
  });
  const { data: gmLieferando = [] } = useQuery({
    queryKey: ['group-monthly', 'lieferando'], enabled: groupMonthlyOn,
    queryFn: () => fetchAllRows('lieferando_shift_sales', 'location_id,sale_date,shift,net_final', 'sale_date'),
  });
  const { data: gmBills = [] } = useQuery({
    queryKey: ['group-monthly', 'bills'], enabled: groupMonthlyOn,
    queryFn: async () => {
      /* Same rule as the daily sheet: a bill paid at the till is already in the
         till's sales, and a Bewirtungsbeleg (BB…) is in its platform's. */
      const rows = (await fetchAllRows('outgoing_bills', `issuing_location,shift_type,paid_in_store,gross_total,file_path,${DEPOSIT_COLUMNS}`, 'event_date'))
        .filter(r => r.paid_in_store === false && !String(r.invoice_number ?? '').startsWith('BB'));
      /* A deposit a final invoice already includes is not sales a second time. */
      const counted = supersededDeposits(rows as unknown as DepositRow[]);
      return (rows as unknown as DepositRow[]).filter(r => !counted.has(r.id)) as unknown as typeof rows;
    },
  });

  /**
   * Incoming bills, for the cost of goods.
   *
   * Only from COGS_FROM: before that the inbox holds whatever happened to be
   * forwarded, and a cost line built on a part of the invoices is worse than
   * no line at all — it reads as a margin that was never earned.
   */
  const { data: gmCostBills = [] } = useQuery({
    queryKey: ['group-monthly', 'cost-bills'], enabled: groupMonthlyOn,
    queryFn: async () => {
      const out: Record<string, unknown>[] = [];
      for (let pg = 0; ; pg++) {
        const { data, error } = await supabase.from('bills')
          .select('id,invoice_date,category,net_amount,supplier_name,invoice_number,period_type,period_start,period_end')
          /* Also a bill dated earlier whose period runs into the P&L's months —
             a GEMA licence invoiced in June for June to May. Everything that
             books by invoice month still skips those before COGS_FROM. */
          .or(`invoice_date.gte.${COGS_FROM}-01,period_end.gte.${COGS_FROM}-01`)
          .order('invoice_date')
          .range(pg * 1000, (pg + 1) * 1000 - 1);
        if (error) throw new Error(`bills: ${error.message}`);
        if (!data?.length) break;
        out.push(...(data as unknown as Record<string, unknown>[]));
        if (data.length < 1000) break;
      }
      return out.filter(b => !LEVY_PAYEE.test(String(b.supplier_name ?? '')));
    },
  });

  /** Cost of goods per month: the three categories that make it up, and their sum. */
  const groupCogs = useMemo(() => {
    const m: Record<string, CogsBucket> = {};
    for (const b of gmCostBills) {
      const cat = String(b.category ?? '');
      const key = COGS_CATEGORIES[cat as keyof typeof COGS_CATEGORIES];
      if (!key) continue;
      const monthKey = String(b.invoice_date ?? '').slice(0, 7);
      const net = Number(b.net_amount ?? 0);
      const put = (mk: string, v: number) => {
        if (!mk || mk < COGS_FROM) return;
        const c = (m[mk] ??= { food: 0, drinks: 0, packaging: 0, total: 0 });
        c[key] += v; c.total += v;
      };
      /* A cost of goods that belongs to a period rather than a delivery date —
         METRO's yearly Rückvergütung, paid in January for the year before —
         is shared equally over the months of that period (agreed 14.12.2026). */
      const ps = String(b.period_start ?? '').slice(0, 7), pe = String(b.period_end ?? '').slice(0, 7);
      if (ps && pe && pe >= ps && !(ps === pe && ps === monthKey)) {
        const months: string[] = [];
        for (let [y, mo] = ps.split('-').map(Number); ; ) {
          const k = `${y}-${String(mo).padStart(2, '0')}`;
          months.push(k);
          if (k === pe || months.length > 36) break;
          if (++mo > 12) { mo = 1; y++; }
        }
        for (const mk of months) put(mk, net / months.length);
        continue;
      }
      put(monthKey, net);
    }
    return m;
  }, [gmCostBills]);

  /** The bank's balances per month, keyed 2026-09. */
  const groupBalances = useMemo(() => {
    const m: Record<string, { opening: number | null; closing: number | null }> = {};
    const byMonth = new Map<string, StatementRow[]>();
    for (const b of gmBalances as Record<string, unknown>[]) {
      const key = String(b.month ?? '').slice(0, 7);
      /* Only the Sparkasse statement sets the balances the month opens and
         closes on; PayPal's row is there for its Working Capital figure. */
      if (!key || b.kind !== 'kontoauszug') continue;
      byMonth.set(key, [...(byMonth.get(key) ?? []), b as unknown as StatementRow]);
    }
    /* A month the bank split opens with its first statement and closes with its last. */
    for (const [key, rows] of byMonth) m[key] = monthBalances(rows);
    return m;
  }, [gmBalances]);

  /**
   * Every booking of the month in exactly one of four buckets.
   *
   * Exactly one is the point: the four plus the opening balance must reach the
   * closing balance, and they only can if nothing is counted twice and nothing
   * falls through. Money in is split by whether it is trading — the sales
   * categories — or not; money out by whether it is financing.
   */
  const groupCashflow = useMemo(() => {
    const sales: Record<string, number> = {};
    const otherIncome: Record<string, number> = {};
    const operating: Record<string, number> = {};
    /* The operating payments again, by P&L cost line: line → month → amount. */
    const lines: Record<string, Record<string, number>> = {};
    /* The staff line again, by STAFF_GROUPS: group → month → amount. */
    const staffGroups: Record<string, Record<string, number>> = {};
    /* VAT paid to or refunded by the tax office: an adjustment to sales, not a cost. */
    const vat: Record<string, number> = {};
    const financing: Record<string, number> = {};

    /* Putting money in, taking it out, and what the borrowing costs. */
    const FINANCING = /darl\.-leistung|zinsr[üu]ckzahlung|gesellschafterdarlehen|darlehen vom/i;

    for (const t of gmFinancing as Record<string, unknown>[]) {
      const month = String(t.date ?? '').slice(0, 7);
      if (!month) continue;
      let value = Math.abs(Number(t.amount_cents ?? 0)) / 100;
      if (!value) continue;
      const isIn = t.direction === 'in';
      const narrative = `${t.counterparty ?? ''} ${t.description ?? ''}`;
      /* By the bank's wording, or by the category a person set: Benjamin Peters's
         short-term loan reads like any transfer, and was counted as income. */
      if (FINANCING.test(narrative) || t.category === 'C - Financing') {
        /* Financing runs both ways and must carry its sign: August took
           65.000 € in from a shareholder and paid 9.206 € out, and summing the
           magnitudes would have called that 74.206 € leaving. */
        financing[month] = (financing[month] ?? 0) + (isIn ? value : -value);
        continue;
      }
      /* Everything carries its sign: money in positive, money out negative,
         so a column reads as a column and nothing has to be negated by eye. */
      const parts = cashParts?.(t as unknown as CashTx) ?? [];
      const vatPart = parts.filter(p => p.line === VAT_LINE).reduce((s, p) => s + p.amount, 0);
      if (vatPart) {
        vat[month] = (vat[month] ?? 0) + (isIn ? vatPart : -vatPart);
        value -= vatPart;
        if (value < 0.005) continue;
      }
      /* Money back on a cost — sick pay, a supplier's refund, the sub-tenant's
         rent — lowers that cost's line. */
      const sign = isIn ? 1 : -1;
      if (!isIn || cashLines?.isRefund(t as unknown as CashTx)) {
        operating[month] = (operating[month] ?? 0) + sign * value;
        for (const p of parts) {
          if (p.line === VAT_LINE) continue;
          const line = (lines[p.line] ??= {});
          line[month] = (line[month] ?? 0) + sign * p.amount;
          if (p.line === 'staff') {
            const g = (staffGroups[staffGroupOf(t as unknown as CashTx)] ??= {});
            g[month] = (g[month] ?? 0) + sign * p.amount;
          }
        }
        continue;
      }
      const bucket = String(t.category ?? '').startsWith('S - ') ? sales : otherIncome;
      bucket[month] = (bucket[month] ?? 0) + value;
    }

    /**
     * Gross the Wolt lending back up.
     *
     * Wolt withholds its repayment from the payout, so the bank sees only the
     * net and the repayment would otherwise hide inside sales as a smaller
     * inflow — 4.282 € of September's. Economically it is financing, not
     * reduced trade, so the amount is added back to what was earned and taken
     * out again as financing.
     *
     * The two cancel, so the closing balance is untouched and which month the
     * withholding is attributed to cannot break the reconciliation.
     */
    for (const p of gmWoltCapital as Record<string, unknown>[]) {
      const v = Number(p.wolt_capital ?? 0);
      const month = String(p.invoice_date ?? '').slice(0, 7);
      if (!v || !month) continue;
      sales[month] = (sales[month] ?? 0) + v;
      financing[month] = (financing[month] ?? 0) - v;
    }

    /**
     * PayPal Working Capital, the same way.
     *
     * The loan takes a share of every PayPal sale — 163 deductions in September
     * — so it never appears as an instalment and the bank only ever receives
     * what is left. Adding it back to sales and out again under financing shows
     * the borrowing without moving the closing balance, which the bank fixes.
     */
    for (const d of gmBalances as Record<string, unknown>[]) {
      if (d.kind !== 'paypal') continue;
      const v = Number(d.working_capital ?? 0);
      const month = String(d.month ?? '').slice(0, 7);
      if (!v || !month) continue;
      sales[month] = (sales[month] ?? 0) + v;
      financing[month] = (financing[month] ?? 0) - v;
    }
    return { sales, otherIncome, operating, financing, lines, vat, staffGroups };
  }, [gmFinancing, gmWoltCapital, gmBalances, cashLines, cashParts]);

  /**
   * What the payment providers charged, per month.
   *
   * Nexi invoices monthly and debits the account, so its fee is taken from the
   * statement period it covers rather than the day it was debited — August's
   * fee belongs to August even though it left on 3 September. PayPal and Amex
   * net theirs off the payout, so theirs are read from the monthly statement
   * when it is filed.
   *
   * Every figure is taken net of VAT, like every other cost here, because the
   * VAT is reclaimable. Nexi and Amex both charge 19 % on their fee — Amex's
   * September statement for Eschborn: 141,04 € plus 26,80 € VAT — and the
   * stored figure is the 141,04. PayPal's fee carries no VAT.
   */
  const groupPaymentFees = useMemo(() => {
    const m: Record<string, number> = {};
    for (const n of gmNexi as Record<string, unknown>[]) {
      const month = String(n.period_end ?? n.period_start ?? '').slice(0, 7);
      const v = Number(n.fees_net ?? 0);
      if (month && v) m[month] = (m[month] ?? 0) + v;
    }
    for (const d of gmBalances as Record<string, unknown>[]) {
      if (!WITHHELD_FEES.includes(String(d.kind))) continue;
      const month = String(d.month ?? '').slice(0, 7);
      const v = Math.abs(Number(d.fees ?? 0));
      if (month && v) m[month] = (m[month] ?? 0) + v;
    }
    return m;
  }, [gmNexi, gmBalances]);

  /**
   * Staff costs that do arrive as a bill, per month.
   *
   * Payroll itself leaves the account as transfers and has no invoice, so it
   * stands in the placeholder. But a good deal of what the staff actually cost
   * is invoiced: the agency hours from Aydan and M. Balakiryev, and the Edenred
   * benefit cards. Those were in the bills all along and in no line of the
   * P&L — Labour is a category no SG&A line claims, so groupOpex dropped them
   * and they appeared nowhere at all.
   *
   * They are added to the placeholder rather than replacing it: the two are
   * different costs, not two readings of one.
   */
  const groupStaffBills = useMemo(() => {
    const m: Record<string, number> = {};
    for (const b of gmCostBills) {
      if (String(b.category ?? '') !== STAFF_CATEGORY) continue;
      const month = String(b.invoice_date ?? '').slice(0, 7);
      if (!month || month < COGS_FROM) continue;
      m[month] = (m[month] ?? 0) + billNet(b);
    }
    return m;
  }, [gmCostBills, billNet]);

  /**
   * Spreading a bill that pays for a whole year across that year.
   *
   * The Lufttechnik Wartung in the Taunusstraße is done once and invoiced
   * once, and the month it lands in carries the lot — 6.000 € against a
   * September that earned 233.000. That is not what the month cost to run; it
   * is what the year cost to run, arriving in one piece.
   *
   * So a bill with a period longer than its own month is spread evenly over
   * the months it covers, and the adjustment is the difference between that
   * and where the bill actually fell:
   *
   *   adjustment[m] = what m should carry − what m was charged
   *
   * Which makes the adjustments sum to zero over the whole period. Nothing is
   * created or removed; it is moved. A bill whose period is just its own
   * month adjusts by nothing, which is most of them.
   */
  const groupSgaAdjustments = useMemo(() => {
    const lineOf = new Map<string, string>();
    for (const l of SGA_LINES) for (const c of l.categories) lineOf.set(c, l.key);

    const m: Record<string, number> = {};
    const add = (month: string, v: number) => {
      if (!month || !v) return;
      m[month] = (m[month] ?? 0) + v;
    };

    for (const b of gmCostBills) {
      /* SG&A only. Spreading a food delivery over a year would be nonsense,
         and staff costs do not come from these bills at all. */
      if (!lineOf.has(String(b.category ?? ''))) continue;

      const start = String(b.period_start ?? '').slice(0, 7);
      const end   = String(b.period_end ?? '').slice(0, 7);
      const booked = String(b.invoice_date ?? '').slice(0, 7);
      const net = Number(b.net_amount ?? 0);
      if (!start || !end || !booked || !net) continue;
      if (start === end && start === booked) continue;   // its own month: nothing to move

      /* Every month the period touches, inclusive. */
      const months: string[] = [];
      for (let [y, mo] = start.split('-').map(Number); ; ) {
        const key = `${y}-${String(mo).padStart(2, '0')}`;
        months.push(key);
        if (key === end || months.length > 120) break;
        if (++mo > 12) { mo = 1; y++; }
      }
      if (months.length < 2 && start === booked) continue;

      const share = net / months.length;
      for (const mo of months) add(mo, share);
      /* Taken out of the month that was charged — which may be outside the
         period itself, when a Wartung is invoiced before the year it covers. */
      add(booked, -net);
    }
    return m;
  }, [gmCostBills]);

  /** SG&A per month, from the same bills that feed the cost of goods. */
  const groupOpex = useMemo(() => {
    const lineOf = new Map<string, string>();
    for (const l of SGA_LINES) for (const c of l.categories) lineOf.set(c, l.key);

    const m: Record<string, OpexBucket> = {};
    for (const b of gmCostBills) {
      const monthKey = String(b.invoice_date ?? '').slice(0, 7);
      if (!monthKey || monthKey < COGS_FROM) continue;
      /* The payment providers are counted from their statements, so a bill
         from one of them would be the same cost twice. None is in the system
         today — Nexi's arrives as a statement, PayPal and Amex never invoice
         at all — but the day one is forwarded it must not land here. */
      if (PAYMENT_PROVIDER.test(String(b.supplier_name ?? ''))) continue;
      /* Wolt's fees and advertising are already netted out of the Wolt sales
         figure, so a Wolt invoice in the bills would count them twice. */
      if (NETTED_IN_SALES.test(String(b.supplier_name ?? ''))) continue;
      const cat = String(b.category ?? '');
      const net = billNet(b);
      const o = (m[monthKey] ??= { lines: {}, total: 0 });
      const key = lineOf.get(cat);
      if (!key) continue;   // cost of goods, or a category no line claims
      o.lines[key] = (o.lines[key] ?? 0) + net;
      o.total += net;
    }
    return m;
  }, [gmCostBills, billNet]);

  /* The three restaurants, in a fixed order so the columns never move. */
  const groupRestaurants = useMemo(
    () => restaurantsOnly(allLocations).slice().sort((a, b) => a.name.localeCompare(b.name)),
    [allLocations],
  );

  /**
   * Net sales per month, per restaurant, per shift.
   *
   * The same figure the daily sheet calls "Total net sales": the till, plus
   * Webshop, Wolt, Lieferando and catering invoices. Wolt's monthly credit is
   * spread across that month's days in proportion to their sales, exactly as
   * the daily view spreads it, so the two agree.
   *
   * `total` is every row of the month, not lunch + dinner: a row whose shift
   * was never set belongs to the day even though it belongs to neither shift.
   */
  const groupMonthly = useMemo(() => {
    type Bucket = GroupBucket;
    const m: Record<string, Record<string, Bucket>> = {};
    const bucket = (monthKey: string, locId: string): Bucket =>
      ((m[monthKey] ??= {})[locId] ??= { lunch: 0, dinner: 0, total: 0 });
    const add = (date: unknown, locId: unknown, shift: unknown, value: number) => {
      if (!date || !locId || !Number.isFinite(value) || value === 0) return;
      const b = bucket(String(date).slice(0, 7), String(locId));
      if (shift === 'lunch') b.lunch += value;
      else if (shift === 'dinner') b.dinner += value;
      b.total += value;
    };

    for (const r of gmShifts) add(r.report_date, r.location_id, r.shift_type, Number(r.net_total ?? 0));
    for (const r of gmWebshop) add(r.sale_date, r.location_id, r.shift, Number(r.net_cents ?? 0) / 100);
    for (const r of gmWolt) add(r.sale_date, r.location_id, r.shift, Number(r.net_final ?? 0));
    for (const r of gmLieferando) add(r.sale_date, r.location_id, r.shift, Number(r.net_final ?? 0));
    for (const r of gmTgtg) add(r.sale_date, r.location_id, r.shift, Number(r.net ?? 0));

    /* Wolt's monthly credit, shared over the month's days by their net sales. */
    for (const c of gmWoltCredits) {
      const monthKey = String(c.month ?? '').slice(0, 7);
      const rows = gmWolt.filter(r => r.location_id === c.location_id && String(r.sale_date).startsWith(monthKey));
      const base = rows.reduce((t, r) => t + Number(r.net_sales ?? 0), 0);
      if (base <= 0) continue;
      for (const r of rows) {
        add(r.sale_date, r.location_id, r.shift, Number(c.net ?? 0) * (Number(r.net_sales ?? 0) / base));
      }
    }

    /* Catering invoices. issuing_location is a name; where it names one of the
       restaurants the sale belongs to that restaurant's columns. A bill issued
       as "Catering" or "Other" was not sold out of any store, so it is kept
       apart under CATERING_KEY — that way the stores' total stays exactly the
       sum of its own columns, and the catering on top of it is still visible
       as a line of its own. */
    const idByName = new Map(groupRestaurants.map(l => [l.name.toLowerCase(), l.id]));
    for (const b of gmBills) {
      const id = idByName.get(String(b.issuing_location ?? '').toLowerCase()) ?? CATERING_KEY;
      add(b.event_date, id, b.shift_type, Number(b.net_total ?? 0));
    }
    for (const c of TILL_CATERING) add(c.date, CATERING_KEY, 'dinner', c.net);

    /* The sales forecast, for days from today on — the same rule as the daily
       sheet, so a month half reported and half forecast adds the two. */
    const _now = new Date();
    const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
    for (const f of salesForecastRows) {
      if (f.forecast_date < today) continue;
      add(f.forecast_date, f.location_id, f.shift_type, Number(f.net_total ?? 0));
    }
    for (const [y, net] of Object.entries(CATERING_FORECAST)) {
      for (let mo = 1; mo <= 12; mo++) {
        const days = new Date(Number(y), mo, 0).getDate();
        for (let d = 1; d <= days; d++) {
          const date = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
          if (date >= today) add(date, CATERING_KEY, 'dinner', net / days);
        }
      }
    }

    return m;
  }, [gmShifts, gmWebshop, gmWolt, gmWoltCredits, gmLieferando, gmTgtg, gmBills, groupRestaurants, salesForecastRows]);

  /** Months of the group sheet that carry forecast — their sales figures show in orange. */
  const groupForecastMonths = useMemo(() => {
    const _now = new Date();
    const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
    return new Set(salesForecastRows.filter(f => f.forecast_date >= today).map(f => f.forecast_date.slice(0, 7)));
  }, [salesForecastRows]);

  /** Months from the first with data to the last, each year closed by an FY column. */
  const groupMonthCols = useMemo(() => {
    const keys = Object.keys(groupMonthly).sort();
    if (keys.length === 0) return [] as { type: 'month' | 'fy'; year: number; month: number; key: string }[];
    const firstY = Number(keys[0].slice(0, 4));
    const lastY  = Number(keys[keys.length - 1].slice(0, 4));
    const cols: { type: 'month' | 'fy'; year: number; month: number; key: string }[] = [];
    for (let y = firstY; y <= lastY; y++) {
      for (let mn = 1; mn <= 12; mn++) cols.push({ type: 'month', year: y, month: mn, key: `${y}-${String(mn).padStart(2, '0')}` });
      cols.push({ type: 'fy', year: y, month: 0, key: `FY${y}` });
    }
    return cols;
  }, [groupMonthly]);

  // Shift reports for full year — used in weekly summary (lunch/dinner split by KW)
  const { data: yearShiftRows = [] } = useQuery({
    queryKey: ['shift-reports-year', location?.id, year],
    enabled: !!location && activeTab === 'daily' && (subTab === 'weekly' || subTab === 'monthly'),
    queryFn: async () => {
      // Every column the weekly and monthly sections read: those tables are
      // built from the shifts themselves, not from a separate upload.
      /* Group reads every restaurant, exactly as the monthly view does. Before
         this the filter was unconditional, so "Group — all restaurants" asked
         for a location id that is not a location and the whole weekly sheet
         came back empty. */
      const out: ShiftRow[] = [];
      for (let pg = 0; ; pg++) {
        let q = supabase
          .from('shift_reports')
          .select('report_date,shift_type,z_report_number,net_total,gross_total,gross_food,gross_beverages,vat_total,tips,inhouse_total,takeaway_total')
          // A week can straddle the turn of the year, so the fetch reaches a
          // little either side and the rows are bucketed by ISO week-year below.
          .gte('report_date', `${year - 1}-12-22`)
          .lte('report_date', `${year + 1}-01-07`);
        if (!isGroup) q = q.eq('location_id', location!.id);
        /* Paginated because the group's year is more than a thousand shifts —
           1.193 in 2026 — and the cap would silently cut the back of the year. */
        const { data } = await q.order('report_date', { ascending: true })
          .range(pg * 1000, (pg + 1) * 1000 - 1);
        if (!data?.length) break;
        out.push(...(data as ShiftRow[]));
        if (data.length < 1000) break;
      }
      return out;
    },
  });

  // Scroll daily table so today's column is centred when location is chosen or data loads
  useEffect(() => {
    const el = dailyScrollRef.current;
    if (!el || !location) return;
    const todayTh = el.querySelector('[data-today]') as HTMLElement | null;
    if (todayTh) {
      // Centre today: scroll so the middle of today's column aligns with the middle of the viewport
      el.scrollLeft = todayTh.offsetLeft - el.clientWidth / 2 + todayTh.offsetWidth / 2;
    } else {
      // Today not in this period → show end of period
      el.scrollLeft = el.scrollWidth;
    }
  }, [location?.id, yearShiftRows.length]);

  // Forecast settings
  const { data: forecastSettings = [] } = useQuery({
    queryKey: ['forecast-settings', location?.id],
    enabled:  !!location,
    queryFn: async () => {
      const { data } = await supabase
        .from('forecast_settings')
        .select('shift_type,week_base_net,growth_rate,weight_mon,weight_tue,weight_wed,weight_thu,weight_fri,weight_sat,weight_sun,closed_weekdays,default_spend_per_guest,guests_mon,guests_tue,guests_wed,guests_thu,guests_fri,guests_sat,guests_sun')
        .eq('location_id', location!.id);
      return (data ?? []) as ForecastSettings[];
    },
  });

  // Delivery reports for current quarter
  const { data: deliveryReports = [] } = useQuery({
    queryKey: ['delivery-reports', location?.id, year, quarter],
    enabled: !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      const { data } = await supabase
        .from('delivery_reports')
        .select('id,report_date,net_revenue,gross_revenue,orders_count,store_name,shift_type')
        .eq('location_id', location!.id)
        .gte('report_date', qStart)
        .lte('report_date', qEnd);
      return (data ?? []) as { id: string; report_date: string; net_revenue: number; gross_revenue: number; orders_count: number; store_name: string; shift_type: 'lunch' | 'dinner' | null }[];
    },
  });

  // Outgoing bills (large-group invoices) for current quarter
  const { data: outgoingBillsData = [] } = useQuery({
    queryKey: ['outgoing-bills', 'pl', location?.name, year, quarter],
    enabled: !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      let q = supabase
        .from('outgoing_bills')
        .select(`shift_type,issuing_location,${DEPOSIT_COLUMNS}`)
        // Settled at the till, so the money is already in a Z-report. Counting
        // it here as well would double the evening.
        .eq('paid_in_store', false)
        // A Bewirtungsbeleg (BB…) documents an order that was paid through a
        // delivery platform and is already in that channel's revenue. A bill
        // with no number at all is still an ordinary bill, so it stays.
        .or('invoice_number.is.null,invoice_number.not.ilike.BB%')
        .gte('event_date', qStart)
        .lte('event_date', qEnd);
      if (!isGroup) q = q.eq('issuing_location', location!.name);
      const { data } = await q;
      /* A deposit a final invoice already includes is not sales a second time. */
      const counted = supersededDeposits((data ?? []) as unknown as DepositRow[]);
      return ((data ?? []) as unknown as (DepositRow & { shift_type: 'lunch' | 'dinner' | null })[])
        .filter(r => !counted.has(r.id)) as unknown as { id: string; event_date: string | null; shift_type: 'lunch' | 'dinner' | null; net_total: number }[];
    },
  });

  // Webshop orders, already carrying the shift they were handed over on
  const { data: webshopOrderRows = [] } = useQuery({
    queryKey: ['webshop-orders', 'pl', location?.id, year, quarter],
    enabled: !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      let q = supabase
        .from('webshop_orders')
        .select('sale_date,shift,net_cents,counts')
        .eq('counts', true)          // unpaid checkouts are not sales
        .gte('sale_date', qStart)
        .lte('sale_date', qEnd);
      if (!isGroup) q = q.eq('location_id', location!.id);
      const { data } = await q;
      return (data ?? []) as { sale_date: string; shift: 'lunch' | 'dinner'; net_cents: number }[];
    },
  });

  // Monthly credits — Wolt+ delivery-fee refunds — for the quarter on show.
  const { data: woltCreditRows = [] } = useQuery({
    queryKey: ['wolt-month-credits', 'pl', location?.id, year, quarter],
    enabled: !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      let q = supabase
        .from('wolt_month_credits')
        .select('month, label, net')
        .gte('month', `${year}-${String(firstM).padStart(2,'0')}-01`)
        .lte('month', `${year}-${String(lastM).padStart(2,'0')}-01`);
      if (!isGroup) q = q.eq('location_id', location!.id);
      const { data } = await q;
      return (data ?? []) as { month: string; label: string; net: number }[];
    },
  });

  /**
   * Orders and net sales per day, per shift and combined.
   *
   * The average order value is deliberately not stored: it is net sales over
   * order count, and computing it per column keeps it right for a week or a
   * quarter as well as a day.
   */
  const webshopMaps = useMemo(() => {
    const empty = (): WebshopLineMaps => ({ orders: {}, net: {} });
    const lunch = empty(), dinner = empty(), day = empty();
    const add = (m: WebshopLineMaps, date: string, net: number) => {
      m.orders[date] = (m.orders[date] ?? 0) + 1;
      m.net[date]    = (m.net[date]    ?? 0) + net;
    };
    for (const o of webshopOrderRows) {
      const net = Number(o.net_cents) / 100;
      add(o.shift === 'lunch' ? lunch : dinner, o.sale_date, net);
      add(day, o.sale_date, net);
    }
    return { lunch, dinner, day };
  }, [webshopOrderRows]);

  // Wolt sales, already cut into days and shifts on import
  const { data: woltShiftRows = [] } = useQuery({
    queryKey: ['wolt-shift-sales', 'pl', location?.id, year, quarter],
    enabled: !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      let q = supabase
        .from('wolt_shift_sales')
        .select('sale_date,shift,orders,net_sales,refund_est,commission,net_pre_ads,advertising_est,net_final')
        .gte('sale_date', qStart)
        .lte('sale_date', qEnd);
      if (!isGroup) q = q.eq('location_id', location!.id);
      const { data } = await q;
      return (data ?? []) as WoltShiftRowDb[];
    },
  });

  /**
   * One map per Wolt P&L line, per shift, plus the two combined.
   *
   * "Net sales · pre com, Ads" folds in the period's refunds, which is what
   * makes it equal the invoice's subtotal (A); the refund itself has no line of
   * its own here, it is visible on the Wolt page.
   */
  const woltMaps = useMemo(() => {
    const empty = (): WoltLineMaps => ({
      preRefunds: {}, refunds: {}, stampCards: {}, preCom: {}, commission: {},
      preAds: {}, advertising: {}, net: {}, orders: {},
    });
    const lunch = empty(), dinner = empty(), day = empty();

    const add = (m: WoltLineMaps, r: WoltShiftRowDb) => {
      const k = r.sale_date;
      m.preRefunds[k]  = (m.preRefunds[k]  ?? 0) + Number(r.net_sales);
      // Stored negative; the row prints the sign, so it is held positive here.
      m.refunds[k]     = (m.refunds[k]     ?? 0) - Number(r.refund_est);
      m.preCom[k]      = (m.preCom[k]      ?? 0) + Number(r.net_sales) + Number(r.refund_est);
      m.commission[k]  = (m.commission[k]  ?? 0) + Number(r.commission);
      m.preAds[k]      = (m.preAds[k]      ?? 0) + Number(r.net_pre_ads);
      m.advertising[k] = (m.advertising[k] ?? 0) + Number(r.advertising_est ?? 0);
      m.net[k]         = (m.net[k]         ?? 0) + Number(r.net_final ?? 0);
      m.orders[k]      = (m.orders[k]      ?? 0) + Number(r.orders ?? 0);
    };

    for (const r of woltShiftRows) {
      add(r.shift === 'lunch' ? lunch : dinner, r);
      add(day, r);
    }

    /*
     * A Wolt+ delivery-fee refund is delivery income for a whole calendar month,
     * settled on whichever invoice came next. It is spread over that month's
     * trading in proportion to what each shift sold, so it lands where the
     * deliveries it pays for actually happened rather than on the day the
     * invoice arrived.
     *
     * It is added here rather than stored on the shift rows so those keep tying
     * to their own five-day invoice exactly.
     */
    for (const credit of woltCreditRows) {
      const monthKey = credit.month.slice(0, 7);
      const inMonth  = woltShiftRows.filter(r => r.sale_date.startsWith(monthKey));
      const base     = inMonth.reduce((t, r) => t + Number(r.net_sales), 0);
      if (base <= 0) continue;

      for (const r of inMonth) {
        const share = Number(credit.net) * (Number(r.net_sales) / base);
        for (const m of [r.shift === 'lunch' ? lunch : dinner, day]) {
          const k = r.sale_date;
          m.preRefunds[k] = (m.preRefunds[k] ?? 0) + share;
          m.preCom[k]     = (m.preCom[k]     ?? 0) + share;
          m.preAds[k]     = (m.preAds[k]     ?? 0) + share;
          m.net[k]        = (m.net[k]        ?? 0) + share;
        }
      }
    }

    return { lunch, dinner, day };
  }, [woltShiftRows, woltCreditRows]);

  // Lieferando sales, cut into days and shifts on import — same columns as Wolt
  const { data: lieferandoShiftRows = [] } = useQuery({
    queryKey: ['lieferando-shift-sales', 'pl', location?.id, year, quarter],
    enabled: !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      let q = supabase
        .from('lieferando_shift_sales')
        .select('sale_date,shift,orders,net_sales,refund_est,stamp_card_est,commission,net_pre_ads,advertising_est,net_final')
        .gte('sale_date', qStart)
        .lte('sale_date', qEnd);
      if (!isGroup) q = q.eq('location_id', location!.id);
      const { data } = await q;
      return (data ?? []) as WoltShiftRowDb[];
    },
  });

  /* Too Good To Go for the quarter on screen, per shift. */
  const { data: tgtgQuarterRows = [] } = useQuery({
    queryKey: ['tgtg-sales', 'pl', location?.id, isGroup, year, quarter],
    enabled: !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      let q = supabase.from('tgtg_sales').select('sale_date,shift,net').gte('sale_date', qStart).lte('sale_date', qEnd);
      if (!isGroup) q = q.eq('location_id', location!.id);
      const { data, error } = await q;
      if (error) return [];
      return (data ?? []) as { sale_date: string; shift: 'lunch' | 'dinner'; net: number }[];
    },
  });
  const tgtgMaps = useMemo(() => {
    const out = { lunch: {} as Record<string, number>, dinner: {} as Record<string, number>, day: {} as Record<string, number> };
    for (const r of tgtgQuarterRows) {
      const v = Number(r.net ?? 0);
      out[r.shift][r.sale_date] = (out[r.shift][r.sale_date] ?? 0) + v;
      out.day[r.sale_date] = (out.day[r.sale_date] ?? 0) + v;
    }
    return out;
  }, [tgtgQuarterRows]);

  /** The Lieferando P&L lines, per shift — no monthly credits to spread here. */
  const lieferandoMaps = useMemo(() => {
    const empty = (): WoltLineMaps => ({
      preRefunds: {}, refunds: {}, stampCards: {}, preCom: {}, commission: {},
      preAds: {}, advertising: {}, net: {}, orders: {},
    });
    const lunch = empty(), dinner = empty(), day = empty();
    const add = (m: WoltLineMaps, r: WoltShiftRowDb) => {
      const k = r.sale_date;
      const stamp = Number(r.stamp_card_est ?? 0);
      m.preRefunds[k]  = (m.preRefunds[k]  ?? 0) + Number(r.net_sales);
      m.refunds[k]     = (m.refunds[k]     ?? 0) - Number(r.refund_est);
      m.stampCards[k]  = (m.stampCards[k]  ?? 0) - stamp;
      m.preCom[k]      = (m.preCom[k]      ?? 0) + Number(r.net_sales) + Number(r.refund_est) + stamp;
      m.commission[k]  = (m.commission[k]  ?? 0) + Number(r.commission);
      m.preAds[k]      = (m.preAds[k]      ?? 0) + Number(r.net_pre_ads);
      m.advertising[k] = (m.advertising[k] ?? 0) + Number(r.advertising_est ?? 0);
      m.net[k]         = (m.net[k]         ?? 0) + Number(r.net_final ?? 0);
      m.orders[k]      = (m.orders[k]      ?? 0) + Number(r.orders ?? 0);
    };
    for (const r of lieferandoShiftRows) {
      add(r.shift === 'lunch' ? lunch : dinner, r);
      add(day, r);
    }
    return { lunch, dinner, day };
  }, [lieferandoShiftRows]);

  // Closure days — fetch all for this location (across all years)
  const { data: closureDays = [], refetch: refetchClosures } = useQuery({
    queryKey: ['closure-days', location?.id],
    enabled:  !!location,
    queryFn: async () => {
      const { data } = await supabase
        .from('closure_days')
        .select('id,closure_date,shift_type,reason,kind')
        .eq('location_id', location!.id)
        .order('closure_date', { ascending: true });
      return (data ?? []) as ClosureDay[];
    },
  });

  // Forecast overrides — per-day overrides that replace computed forecast values
  const { data: forecastOverrides = [], refetch: refetchOverrides } = useQuery({
    queryKey: ['forecast-overrides', location?.id, year, quarter],
    enabled:  !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      const { data } = await supabase
        .from('forecast_overrides')
        .select('id,forecast_date,shift_type,net_revenue,note')
        .eq('location_id', location!.id)
        .gte('forecast_date', qStart)
        .lte('forecast_date', qEnd);
      return (data ?? []) as ForecastOverride[];
    },
  });

  /**
   * The till's products and the customers of every channel for the quarter on
   * show. A quarter still running, or ahead, also reads the last five weeks:
   * they say what a customer is worth, which the customer forecast needs.
   */
  const { data: customerData } = useQuery({
    queryKey: ['shift-report-products', 'customers', scopeKey, year, quarter],
    enabled: scopeIds.length > 0 && activeTab === 'daily',
    staleTime: 0, // fed by every upload on this page
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      const now = new Date();
      const recent = new Date(now.getTime() - 35 * 86_400_000).toISOString().slice(0, 10);
      const from = qEnd >= now.toISOString().slice(0, 10) && recent < qStart ? recent : qStart;
      const data = await loadCustomers(supabase, locations.filter(l => scopeIds.includes(l.id)), from, qEnd);
      return { ...data, records: data.records.filter(r => r.date >= qStart), lines: data.lines.filter(l => l.date >= qStart) };
    },
  });
  const quarterShiftProducts = useMemo<QShiftProduct[]>(() => (customerData?.lines ?? []).map(l => ({
    product_name: l.name, quantity: l.quantity, gross_sales: l.gross, report_date: l.date, shift_type: l.shift,
  })), [customerData]);

  // Finished goods master data — used for VAT rate + guest_multiplier lookups
  const { data: finishedGoodsList = [] } = useQuery({
    queryKey: ['finished-goods-guest'],
    queryFn: async () => {
      const { data } = await supabase
        .from('items')
        .select('*')
        .eq('product_type', 'finished')
        .eq('is_active', true);
      return (data ?? []) as Array<{ name: string; menu_category: string | null; guest_multiplier: number | null }>;
    },
  });

  /* ── OpenTable reservations for the quarter ──────────────────────────────
     Read-only here: they fill the Bookings line and nothing else. Est. Guests
     and the revenue forecast stay on their own inputs. */
  type OtRow = { visit_date: string; shift: string; party_size: number };
  const { data: openTableData = [] } = useQuery<OtRow[]>({
    queryKey: ['opentable-bookings', 'pl', location?.id, year, quarter],
    enabled: !!location && !isGroup,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      const { data, error } = await supabase
        .from('opentable_bookings')
        .select('visit_date, shift, party_size')
        .eq('location_id', location!.id)
        .eq('counts', true)
        .gte('visit_date', qStart)
        .lte('visit_date', qEnd);
      if (error) throw error;
      return (data ?? []) as OtRow[];
    },
  });

  /** Booked covers per date, dinner only — lunch bookings are not reported yet. */
  const openTableDinnerMap = useMemo<Record<string, number>>(() => {
    const m: Record<string, number> = {};
    for (const r of openTableData) {
      if (r.shift !== 'dinner') continue;
      m[r.visit_date] = (m[r.visit_date] ?? 0) + (r.party_size ?? 0);
    }
    return m;
  }, [openTableData]);

  // ── Shift bookings (manual bookings + walk-ins per day) ───────────────────
  type BookingRow = { booking_date: string; shift_type: string; bookings: number; walk_ins: number | null };
  const { data: bookingsData = [] } = useQuery<BookingRow[]>({
    queryKey: ['shift-bookings', location?.id, year, quarter],
    enabled:  !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      const { data } = await supabase
        .from('shift_bookings')
        .select('booking_date, shift_type, bookings, walk_ins')
        .eq('location_id', location!.id)
        .gte('booking_date', qStart)
        .lte('booking_date', qEnd);
      return (data ?? []) as BookingRow[];
    },
  });

  // Per-day forecast inputs (Forecast Guests + Spend/Guest)
  const { data: dailyForecastsData = [] } = useQuery<DailyForecastRow[]>({
    queryKey: ['daily-forecasts', location?.id, year, quarter],
    enabled:  !!location,
    queryFn: async () => {
      const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
      const qStart = `${year}-${String(firstM).padStart(2,'0')}-01`;
      const qEnd   = `${year}-${String(lastM).padStart(2,'0')}-${String(daysInMonth(year, lastM)).padStart(2,'0')}`;
      const { data } = await supabase
        .from('daily_forecasts')
        .select('forecast_date, shift_type, est_guests, spend_per_guest')
        .eq('location_id', location!.id)
        .gte('forecast_date', qStart)
        .lte('forecast_date', qEnd);
      return (data ?? []) as DailyForecastRow[];
    },
  });

  // Sync fetched settings → draft whenever they load or location changes
  useEffect(() => {
    const ls = forecastSettings.find(s => s.shift_type === 'lunch');
    const ds = forecastSettings.find(s => s.shift_type === 'dinner');
    setLunchDraft(ls  ? settingsToDraft(ls)  : DEFAULT_DRAFT);
    setDinnerDraft(ds ? settingsToDraft(ds) : DEFAULT_DRAFT);
  }, [forecastSettings]);

  // ── Derived data ───────────────────────────────────────────────────────────

  /**
   * One row per month, summed from the daily shifts, with an uploaded monthly
   * Z-report winning where one exists — the same rule the weeks follow.
   */
  /** Bill costs by "YYYY-MM" and category. */
  const billMonthMap = useMemo<Record<string, Record<string, number>>>(() => {
    const result: Record<string, Record<string, number>> = {};
    for (const bill of locationBills) {
      if (!bill.period_start || !bill.net_amount) continue;
      const cat = bill.category ?? 'Other';
      const pStart = new Date(bill.period_start + 'T00:00:00');
      const pEnd   = bill.period_end ? new Date(bill.period_end + 'T00:00:00') : pStart;
      const startY = pStart.getFullYear(), startM = pStart.getMonth();
      const endY   = pEnd.getFullYear(),   endM   = pEnd.getMonth();
      const totalMonths = Math.max(1, (endY - startY) * 12 + (endM - startM) + 1);
      const monthlyAmt  = (PL_NET_OVERRIDE[bill.id] ?? bill.net_amount) / totalMonths;
      // Spread over every month the bill's own period covers, whatever year
      // that falls in: the monthly P&L is a continuous history, not one year.
      for (let y = startY; y <= endY; y++) {
        for (let mo = 1; mo <= 12; mo++) {
          const thisMStart = new Date(y, mo - 1, 1);
          if (thisMStart < new Date(startY, startM, 1)) continue;
          if (thisMStart > new Date(endY, endM, 1)) continue;
          const key = `${y}-${String(mo).padStart(2, '0')}`;
          if (!result[key]) result[key] = {};
          result[key][cat] = (result[key][cat] ?? 0) + monthlyAmt;
        }
      }
    }
    return result;
  }, [locationBills]);

  /** Every cost category present, for the dynamic rows. */
  const billCategories = useMemo(() => {
    const cats = new Set<string>();
    for (const mo of Object.values(billMonthMap)) for (const cat of Object.keys(mo)) cats.add(cat);
    return Array.from(cats).sort();
  }, [billMonthMap]);

  /** Every month with data, keyed "YYYY-MM". Uploaded monthly reports win. */
  const monthMapAll = useMemo<Record<string, MonthlyReportData>>(() => {
    const m: Record<string, MonthlyReportData> = {};
    const touch = (y: number, mn: number) => {
      const k = `${y}-${String(mn).padStart(2, '0')}`;
      return m[k] ?? (m[k] = {
        report_month: mn, report_year: y,
        gross_total: 0, gross_food: 0, gross_beverages: 0, net_total: 0, vat_total: 0,
        tips: 0, inhouse_total: 0, takeaway_total: 0,
        cancellations_count: 0, cancellations_total: 0,
      });
    };
    for (const r of allShiftRows) {
      const c = touch(Number(r.report_date.slice(0, 4)), Number(r.report_date.slice(5, 7)));
      c.gross_total     = (c.gross_total     ?? 0) + (safeNum(r.gross_total)     ?? 0);
      c.gross_food      = (c.gross_food      ?? 0) + (safeNum(r.gross_food)      ?? 0);
      c.gross_beverages = (c.gross_beverages ?? 0) + (safeNum(r.gross_beverages) ?? 0);
      c.net_total       = (c.net_total       ?? 0) + (safeNum(r.net_total)       ?? 0);
      c.vat_total       = (c.vat_total       ?? 0) + (safeNum(r.vat_total)       ?? 0);
      c.tips            = (c.tips            ?? 0) + (safeNum(r.tips)            ?? 0);
      c.inhouse_total   = (c.inhouse_total   ?? 0) + (safeNum(r.inhouse_total)   ?? 0);
      c.takeaway_total  = (c.takeaway_total  ?? 0) + (safeNum(r.takeaway_total)  ?? 0);
      c.cancellations_count = (c.cancellations_count ?? 0) + (safeNum(r.cancellations_count) ?? 0);
      c.cancellations_total = (c.cancellations_total ?? 0) + (safeNum(r.cancellations_total) ?? 0);
    }
    for (const r of allMonthlyReports) {
      m[`${r.report_year}-${String(r.report_month).padStart(2, '0')}`] = r;
    }
    return m;
  }, [allShiftRows, allMonthlyReports]);

  /**
   * The columns: every month from the first with data to the last, in order,
   * with a full-year subtotal closing each year.
   */
  const monthCols = useMemo(() => {
    const keys = Object.keys(monthMapAll).sort();
    if (keys.length === 0) return [] as { type: 'month' | 'fy'; year: number; month: number; key: string }[];
    const firstY = Number(keys[0].slice(0, 4));
    const lastY  = Number(keys[keys.length - 1].slice(0, 4));
    const cols: { type: 'month' | 'fy'; year: number; month: number; key: string }[] = [];
    for (let y = firstY; y <= lastY; y++) {
      for (let mn = 1; mn <= 12; mn++) {
        cols.push({ type: 'month', year: y, month: mn, key: `${y}-${String(mn).padStart(2, '0')}` });
      }
      cols.push({ type: 'fy', year: y, month: 0, key: `FY${y}` });
    }
    return cols;
  }, [monthMapAll]);

  /** A year's twelve months added together, for its FY column. */
  const fyTotalFor = useCallback((y: number): MonthlyReportData | null => {
    const months = Object.entries(monthMapAll).filter(([k]) => k.startsWith(`${y}-`)).map(([, v]) => v);
    if (months.length === 0) return null;
    return months.reduce<MonthlyReportData>((acc, m) => ({
      report_month: 0, report_year: y,
      gross_total:         (acc.gross_total         ?? 0) + (m.gross_total         ?? 0),
      gross_food:          (acc.gross_food          ?? 0) + (m.gross_food          ?? 0),
      gross_beverages:     (acc.gross_beverages     ?? 0) + (m.gross_beverages     ?? 0),
      net_total:           (acc.net_total           ?? 0) + (m.net_total           ?? 0),
      vat_total:           (acc.vat_total           ?? 0) + (m.vat_total           ?? 0),
      tips:                (acc.tips                ?? 0) + (m.tips                ?? 0),
      inhouse_total:       (acc.inhouse_total       ?? 0) + (m.inhouse_total       ?? 0),
      takeaway_total:      (acc.takeaway_total      ?? 0) + (m.takeaway_total      ?? 0),
      cancellations_count: (acc.cancellations_count ?? 0) + (m.cancellations_count ?? 0),
      cancellations_total: (acc.cancellations_total ?? 0) + (m.cancellations_total ?? 0),
    }), {
      report_month: 0, report_year: y, gross_total: 0, gross_food: 0, gross_beverages: 0,
      net_total: 0, vat_total: 0, tips: 0, inhouse_total: 0, takeaway_total: 0,
      cancellations_count: 0, cancellations_total: 0,
    });
  }, [monthMapAll]);

  /**
   * One row per ISO week, summed from the daily shifts.
   *
   * The weekly P&L used to read only uploaded weekly Z-reports, so every
   * section below the summary sat empty for any restaurant that had never
   * uploaded one — which is all of them. The shifts already hold every figure
   * those rows want, so the week is derived from them instead. An uploaded
   * weekly report still wins where one exists: it is the till's own statement.
   */
  const weekMap = useMemo<Record<number, WeekData>>(() => {
    const m: Record<number, WeekData> = {};
    for (const r of yearShiftRows) {
      if (isoWeekYear(r.report_date) !== year) continue;
      const kw = isoWeek(r.report_date);
      const w = m[kw] ?? (m[kw] = {
        week_start: r.report_date, week_end: r.report_date,
        total_revenue: 0, gross_food: 0, gross_drinks: 0, net_revenue: 0,
        tax_total: 0, tips: 0, inhouse_revenue: 0, takeaway_revenue: 0,
      });
      if (r.report_date < w.week_start)        w.week_start = r.report_date;
      if (!w.week_end || r.report_date > w.week_end) w.week_end = r.report_date;
      w.total_revenue    += safeNum(r.gross_total)     ?? 0;
      w.gross_food       += safeNum(r.gross_food)      ?? 0;
      w.gross_drinks     += safeNum(r.gross_beverages) ?? 0;
      w.net_revenue      += safeNum(r.net_total)       ?? 0;
      w.tax_total        += safeNum(r.vat_total)       ?? 0;
      w.tips             += safeNum(r.tips)            ?? 0;
      w.inhouse_revenue  += safeNum(r.inhouse_total)   ?? 0;
      w.takeaway_revenue += safeNum(r.takeaway_total)  ?? 0;
    }
    /* An uploaded weekly report replaces the derived week, because it is the
       till's own statement. Only for a single restaurant, though: the uploads
       are Westend's alone, and letting one of them stand for the group would
       report Westend's week as all three restaurants'. */
    if (!isGroup) {
      for (const imp of weeklyImports) if (imp.week_start) m[isoWeek(imp.week_start)] = imp;
    }
    return m;
  }, [yearShiftRows, weeklyImports, year, isGroup]);

  const cwk = currentISOWeek();
  /** 52 for most years, 53 for one like 2026 — see isoWeeksInYear. */
  const totalWeeks = isoWeeksInYear(year);

  const yearTotal = useMemo<WeekData | null>(() => {
    const weeks = Object.values(weekMap);
    if (!weeks.length) return null;
    return weeks.reduce<WeekData>((acc, w) => ({
      week_start:'', week_end:null,
      total_revenue:    acc.total_revenue    + (safeNum(w.total_revenue)    ?? 0),
      gross_food:       acc.gross_food       + (safeNum(w.gross_food)       ?? 0),
      gross_drinks:     acc.gross_drinks     + (safeNum(w.gross_drinks)     ?? 0),
      net_revenue:      acc.net_revenue      + (safeNum(w.net_revenue)      ?? 0),
      tax_total:        acc.tax_total        + (safeNum(w.tax_total)        ?? 0),
      tips:             acc.tips             + (safeNum(w.tips)             ?? 0),
      inhouse_revenue:  acc.inhouse_revenue  + (safeNum(w.inhouse_revenue)  ?? 0),
      takeaway_revenue: acc.takeaway_revenue + (safeNum(w.takeaway_revenue) ?? 0),
    }), { week_start:'', week_end:null, total_revenue:0, gross_food:0, gross_drinks:0, net_revenue:0, tax_total:0, tips:0, inhouse_revenue:0, takeaway_revenue:0 });
  }, [weekMap]);

  // Split shifts per day into lunch / dinner using explicit shift_type when set
  const { lunchMap, dinnerMap, totalMap } = useMemo(() => {
    const lunchMap:  Record<string, DayAgg> = {};
    const dinnerMap: Record<string, DayAgg> = {};
    const totalMap:  Record<string, DayAgg> = {};

    // Group by date
    const byDate: Record<string, ShiftRow[]> = {};
    for (const sr of shiftRows) {
      if (!byDate[sr.report_date]) byDate[sr.report_date] = [];
      byDate[sr.report_date].push(sr);
    }

    for (const [dk, shifts] of Object.entries(byDate)) {
      // If every shift on this day has an explicit shift_type, use it directly
      const allTagged = shifts.every(s => s.shift_type === 'lunch' || s.shift_type === 'dinner');
      if (allTagged) {
        for (const s of shifts) {
          const agg = shiftToAgg(s);
          if (s.shift_type === 'lunch') {
            lunchMap[dk] = lunchMap[dk] ? addAgg(lunchMap[dk], agg) : agg;
          } else {
            dinnerMap[dk] = dinnerMap[dk] ? addAgg(dinnerMap[dk], agg) : agg;
          }
          totalMap[dk] = totalMap[dk] ? addAgg(totalMap[dk], agg) : agg;
        }
      } else {
        // Legacy fallback: sort ascending by Z-report number (lower = lunch)
        const sorted = [...shifts].sort((a, b) =>
          parseInt(a.z_report_number || '0', 10) - parseInt(b.z_report_number || '0', 10)
        );
        let total: DayAgg | null = null;
        if (sorted[0]) { lunchMap[dk]  = shiftToAgg(sorted[0]); total = shiftToAgg(sorted[0]); }
        if (sorted[1]) { dinnerMap[dk] = shiftToAgg(sorted[1]); total = total ? addAgg(total, shiftToAgg(sorted[1])) : shiftToAgg(sorted[1]); }
        for (let i = 2; i < sorted.length; i++) if (total) total = addAgg(total, shiftToAgg(sorted[i]));
        if (total) totalMap[dk] = total;
      }
    }
    return { lunchMap, dinnerMap, totalMap };
  }, [shiftRows]);

  const lunchQtrTotal  = useMemo(() => sumMap(lunchMap),  [lunchMap]);
  const dinnerQtrTotal = useMemo(() => sumMap(dinnerMap), [dinnerMap]);
  const totalQtrTotal  = useMemo(() => sumMap(totalMap),  [totalMap]);

  // Weekly lunch/dinner breakdown from shift data (for weekly summary)
  const { lunchWeekMap, dinnerWeekMap, totalWeekMap, lunchWeekCountMap, dinnerWeekCountMap } = useMemo(() => {
    const lunchWeekMap:      Record<number, number> = {};
    const dinnerWeekMap:     Record<number, number> = {};
    const totalWeekMap:      Record<number, number> = {};
    const lunchWeekCountMap: Record<number, number> = {};
    const dinnerWeekCountMap:Record<number, number> = {};
    for (const sr of yearShiftRows) {
      const kw  = isoWeek(sr.report_date);
      const net = sr.net_total ?? 0;
      if (sr.shift_type === 'lunch') {
        lunchWeekMap[kw]       = (lunchWeekMap[kw]       ?? 0) + net;
        lunchWeekCountMap[kw]  = (lunchWeekCountMap[kw]  ?? 0) + 1;
      }
      if (sr.shift_type === 'dinner') {
        dinnerWeekMap[kw]      = (dinnerWeekMap[kw]      ?? 0) + net;
        dinnerWeekCountMap[kw] = (dinnerWeekCountMap[kw] ?? 0) + 1;
      }
      totalWeekMap[kw] = (totalWeekMap[kw] ?? 0) + net;
    }
    return { lunchWeekMap, dinnerWeekMap, totalWeekMap, lunchWeekCountMap, dinnerWeekCountMap };
  }, [yearShiftRows]);

  const lunchFYNet  = useMemo(() => Object.values(lunchWeekMap).reduce((s, v) => s + v, 0),  [lunchWeekMap]);
  const dinnerFYNet = useMemo(() => Object.values(dinnerWeekMap).reduce((s, v) => s + v, 0), [dinnerWeekMap]);
  const totalFYNet  = useMemo(() => Object.values(totalWeekMap).reduce((s, v) => s + v, 0),  [totalWeekMap]);

  // Build day + week-summary column sequence covering the full quarter
  const dailyCols = useMemo<DailyCol[]>(() => {
    const result: DailyCol[] = [];
    let wDateKeys: string[] = [];
    for (const m of QUARTER_MONTHS[quarter - 1]) {
      const mm = String(m).padStart(2, '0');
      for (let d = 1; d <= daysInMonth(year, m); d++) {
        const dd = String(d).padStart(2, '0');
        const dateKey = `${year}-${mm}-${dd}`;
        const dow = new Date(year, m - 1, d).getDay();
        result.push({ type: 'day', dateKey, day: d, month: m, dow: DOW_SHORT[dow] });
        wDateKeys.push(dateKey);
        if (dow === 0) {
          result.push({ type: 'week', label: `CW${isoWeek(dateKey)}`, wDateKeys: [...wDateKeys] });
          wDateKeys = [];
        }
      }
    }
    if (wDateKeys.length > 0) {
      const lastKey = wDateKeys[wDateKeys.length - 1];
      result.push({ type: 'week', label: `CW${isoWeek(lastKey)}`, wDateKeys: [...wDateKeys] });
    }
    return result;
  }, [quarter, year]);

  // Delivery revenue maps split by shift
  const deliveryLunchMap = useMemo<Record<string, number>>(() => {
    const m: Record<string, number> = {};
    for (const r of deliveryReports) {
      if (r.shift_type === 'lunch' || r.shift_type == null) m[r.report_date] = r.net_revenue ?? 0;
    }
    return m;
  }, [deliveryReports]);

  const deliveryDinnerMap = useMemo<Record<string, number>>(() => {
    const m: Record<string, number> = {};
    for (const r of deliveryReports) {
      if (r.shift_type === 'dinner') m[r.report_date] = r.net_revenue ?? 0;
    }
    return m;
  }, [deliveryReports]);

  const deliveryTotalMap = useMemo<Record<string, number>>(() => {
    const m: Record<string, number> = {};
    for (const [k, v] of Object.entries(deliveryLunchMap))  m[k] = (m[k] ?? 0) + v;
    for (const [k, v] of Object.entries(deliveryDinnerMap)) m[k] = (m[k] ?? 0) + v;
    return m;
  }, [deliveryLunchMap, deliveryDinnerMap]);

  // Outgoing bills maps (dateKey → net_total) split by shift type
  const billsLunchMap = useMemo<Record<string, number>>(() => {
    const m: Record<string, number> = {};
    for (const b of outgoingBillsData) {
      if (!b.event_date || b.shift_type !== 'lunch') continue;
      m[b.event_date] = (m[b.event_date] ?? 0) + b.net_total;
    }
    return m;
  }, [outgoingBillsData]);

  const billsDinnerMap = useMemo<Record<string, number>>(() => {
    const m: Record<string, number> = {};
    for (const b of outgoingBillsData) {
      if (!b.event_date || b.shift_type !== 'dinner') continue;
      m[b.event_date] = (m[b.event_date] ?? 0) + b.net_total;
    }
    return m;
  }, [outgoingBillsData]);

  const billsTotalMap = useMemo<Record<string, number>>(() => {
    const m: Record<string, number> = {};
    for (const [k, v] of Object.entries(billsLunchMap))  m[k] = (m[k] ?? 0) + v;
    for (const [k, v] of Object.entries(billsDinnerMap)) m[k] = (m[k] ?? 0) + v;
    return m;
  }, [billsLunchMap, billsDinnerMap]);

  // O(1) lookup set for closed shifts: "lunch:2026-05-01", "dinner:2026-05-01"
  // Includes both specific closure dates AND recurring weekday closures from forecast_settings
  /**
   * Whether a shift is closed on a date, for this location. One rule, shared
   * with the Z-report classifier and the Wolt and webshop imports, so an
   * exception opened here is honoured everywhere.
   */
  const isShiftClosedOn = useMemo(() => {
    if (!location) return () => false;
    return shiftClosedCheckerFor(
      location.id,
      forecastSettings.map(f => ({ location_id: location.id, shift_type: f.shift_type, closed_weekdays: f.closed_weekdays ?? null })),
      closureDays.map(c => ({ location_id: location.id, closure_date: c.closure_date, shift_type: c.shift_type, kind: c.kind })),
    );
  }, [location, forecastSettings, closureDays]);

  // O(1) lookup set for the columns on screen: "lunch:2026-05-01"
  const closureSet = useMemo(() => {
    const s = new Set<string>();
    for (const col of dailyCols) {
      if (col.type !== 'day') continue;
      if (isShiftClosedOn(col.dateKey, 'lunch'))  s.add(`lunch:${col.dateKey}`);
      if (isShiftClosedOn(col.dateKey, 'dinner')) s.add(`dinner:${col.dateKey}`);
    }
    return s;
  }, [isShiftClosedOn, dailyCols]);

  // Override map: "lunch:2026-04-25" → ForecastOverride
  const overrideMap = useMemo(() => {
    const m: Record<string, ForecastOverride> = {};
    for (const o of forecastOverrides) m[`${o.shift_type}:${o.forecast_date}`] = o;
    return m;
  }, [forecastOverrides]);

  // O(1) lookup for daily forecast inputs: "lunch:2026-05-20" → DailyForecastRow
  const dailyFcstMap = useMemo(() => {
    const m: Record<string, DailyForecastRow> = {};
    for (const f of dailyForecastsData) m[`${f.shift_type}:${f.forecast_date}`] = f;
    return m;
  }, [dailyForecastsData]);

  const defaultLunchSpend  = forecastSettings.find(s => s.shift_type === 'lunch')?.default_spend_per_guest ?? null;
  const defaultDinnerSpend = forecastSettings.find(s => s.shift_type === 'dinner')?.default_spend_per_guest ?? null;
  const lunchFcstSettings  = forecastSettings.find(s => s.shift_type === 'lunch');
  const dinnerFcstSettings = forecastSettings.find(s => s.shift_type === 'dinner');
  const getDowGuests = (s: ForecastSettings | undefined, dateKey: string): number | null => {
    if (!s) return null;
    const key = DOW_GUEST_KEYS[new Date(dateKey + 'T12:00:00Z').getUTCDay()];
    return (s as any)[key] ?? null;
  };

  // Forecast net revenue per day — computed as Forecast Guests × Spend/Guest.
  // Only populated for future dates where est_guests is set.
  const { lunchForecastMap, dinnerForecastMap, totalForecastMap } = useMemo(() => {
    const _now = new Date();
    const todayKey = `${_now.getFullYear()}-${String(_now.getMonth()+1).padStart(2,'0')}-${String(_now.getDate()).padStart(2,'0')}`;
    const lunchForecastMap:  Record<string, number> = {};
    const dinnerForecastMap: Record<string, number> = {};
    const totalForecastMap:  Record<string, number> = {};
    for (const col of dailyCols) {
      if (col.type !== 'day') continue;
      const dk = col.dateKey;
      if (dk < todayKey) continue; // today + future days get a forecast
      if (!closureSet.has(`lunch:${dk}`)) {
        const lf = dailyFcstMap[`lunch:${dk}`];
        const lg = lf?.est_guests ?? getDowGuests(lunchFcstSettings, dk);
        const ls = lf?.spend_per_guest ?? defaultLunchSpend;
        if (lg != null && ls != null) lunchForecastMap[dk] = Math.round(lg * ls * 100) / 100;
      }
      if (!closureSet.has(`dinner:${dk}`)) {
        const df = dailyFcstMap[`dinner:${dk}`];
        const dg = df?.est_guests ?? getDowGuests(dinnerFcstSettings, dk);
        const ds = df?.spend_per_guest ?? defaultDinnerSpend;
        if (dg != null && ds != null) dinnerForecastMap[dk] = Math.round(dg * ds * 100) / 100;
      }
      const lv = lunchForecastMap[dk] ?? 0;
      const dv = dinnerForecastMap[dk] ?? 0;
      if (lv + dv > 0) totalForecastMap[dk] = lv + dv;
    }
    return { lunchForecastMap, dinnerForecastMap, totalForecastMap };
  }, [dailyCols, dailyFcstMap, defaultLunchSpend, defaultDinnerSpend, lunchFcstSettings, dinnerFcstSettings, closureSet]);

  // Full-year combined maps: per day, use actual shift data if uploaded; otherwise use forecast.
  // This makes the weekly Summary rows = exact sum of every daily cell shown in the daily sheet.
  const {
    weekForecastNetMap,         // for the weekly P&L section (no uploaded weekly report)
    lunchWeekCombinedMap, dinnerWeekCombinedMap, totalWeekCombinedMap,
    lunchWeekCombinedCountMap, dinnerWeekCombinedCountMap,
    lunchWeekIsForecastMap, dinnerWeekIsForecastMap, totalWeekIsForecastMap,
  } = useMemo(() => {
    const wNet:         Record<number, number>  = {};
    const wLunch:       Record<number, number>  = {};
    const wDinner:      Record<number, number>  = {};
    const wTotal:       Record<number, number>  = {};
    const wLunchCnt:    Record<number, number>  = {};
    const wDinnerCnt:   Record<number, number>  = {};
    const wLunchFcast:  Record<number, boolean> = {};
    const wDinnerFcast: Record<number, boolean> = {};
    const wTotalFcast:  Record<number, boolean> = {};

    // Build actual lunch/dinner lookup using the same logic as the daily sheet:
    // explicit shift_type if set, otherwise legacy fallback (lower Z-report number = lunch)
    const byDate: Record<string, typeof yearShiftRows> = {};
    for (const sr of yearShiftRows) {
      if (!byDate[sr.report_date]) byDate[sr.report_date] = [];
      byDate[sr.report_date].push(sr);
    }
    const actualLunch:  Record<string, number> = {};
    const actualDinner: Record<string, number> = {};
    for (const [dk, shifts] of Object.entries(byDate)) {
      const allTagged = shifts.every(s => s.shift_type === 'lunch' || s.shift_type === 'dinner');
      if (allTagged) {
        for (const s of shifts) {
          if (s.shift_type === 'lunch')
            actualLunch[dk]  = (actualLunch[dk]  ?? 0) + (s.net_total ?? 0);
          else
            actualDinner[dk] = (actualDinner[dk] ?? 0) + (s.net_total ?? 0);
        }
      } else {
        // Legacy fallback: sort ascending by Z-report number; first = lunch, second = dinner
        const sorted = [...shifts].sort(
          (a, b) => parseInt(a.z_report_number || '0', 10) - parseInt(b.z_report_number || '0', 10)
        );
        if (sorted[0]) actualLunch[dk]  = (actualLunch[dk]  ?? 0) + (sorted[0].net_total ?? 0);
        if (sorted[1]) actualDinner[dk] = (actualDinner[dk] ?? 0) + (sorted[1].net_total ?? 0);
      }
    }

    // "today" key — used to match the daily sheet's rule: forecast only for today or future days
    const _now = new Date();
    const todayKey = `${_now.getFullYear()}-${String(_now.getMonth()+1).padStart(2,'0')}-${String(_now.getDate()).padStart(2,'0')}`;

    for (let m = 1; m <= 12; m++) {
      for (let d = 1; d <= daysInMonth(year, m); d++) {
        const dk = `${year}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
        const kw = isoWeek(dk);
        // Match the daily sheet exactly: forecast only for today or future dates
        const isTodayOrFuture = dk >= todayKey;
        // For the weekly P&L forecast map, use week-level gate (full future/current weeks)
        const isFutureOrCurrentWk = kw >= cwk;

        // ── Lunch: actual if uploaded, else forecast for today-or-future days ──
        let lv = 0, lFcast = false;
        if (actualLunch[dk] !== undefined) {
          lv = actualLunch[dk];
          if (lv > 0) wLunchCnt[kw] = (wLunchCnt[kw] ?? 0) + 1;
        } else if (isTodayOrFuture && !closureSet.has(`lunch:${dk}`)) {
          const _lf = dailyFcstMap[`lunch:${dk}`]; const _lg = _lf?.est_guests; const _ls = _lf?.spend_per_guest ?? defaultLunchSpend; lv = (_lg != null && _ls != null) ? Math.round(_lg * _ls * 100) / 100 : 0;
          if (lv > 0) { lFcast = true; wLunchCnt[kw] = (wLunchCnt[kw] ?? 0) + 1; }
        }
        if (lv !== 0) {
          wLunch[kw] = (wLunch[kw] ?? 0) + lv;
          if (lFcast) wLunchFcast[kw] = true;
        }

        // ── Dinner: actual if uploaded, else forecast for today-or-future days ──
        let dv = 0, dFcast = false;
        if (actualDinner[dk] !== undefined) {
          dv = actualDinner[dk];
          if (dv > 0) wDinnerCnt[kw] = (wDinnerCnt[kw] ?? 0) + 1;
        } else if (isTodayOrFuture && !closureSet.has(`dinner:${dk}`)) {
          const _df = dailyFcstMap[`dinner:${dk}`]; const _dg = _df?.est_guests; const _ds = _df?.spend_per_guest ?? defaultDinnerSpend; dv = (_dg != null && _ds != null) ? Math.round(_dg * _ds * 100) / 100 : 0;
          if (dv > 0) { dFcast = true; wDinnerCnt[kw] = (wDinnerCnt[kw] ?? 0) + 1; }
        }
        if (dv !== 0) {
          wDinner[kw] = (wDinner[kw] ?? 0) + dv;
          if (dFcast) wDinnerFcast[kw] = true;
        }

        // ── Total ──
        const tv = lv + dv;
        if (tv !== 0) {
          wTotal[kw] = (wTotal[kw] ?? 0) + tv;
          if (lFcast || dFcast) wTotalFcast[kw] = true;
        }

        // ── weekForecastNetMap: for the weekly P&L section (no uploaded weekly report) ──
        if (!weekMap[kw] && isFutureOrCurrentWk) {
          const _lfRow = dailyFcstMap[`lunch:${dk}`]; const _lfG = _lfRow?.est_guests; const _lfS = _lfRow?.spend_per_guest ?? defaultLunchSpend; const lfNet = (!closureSet.has(`lunch:${dk}`) && _lfG != null && _lfS != null) ? Math.round(_lfG * _lfS * 100) / 100 : 0;
          const _dfRow = dailyFcstMap[`dinner:${dk}`]; const _dfG = _dfRow?.est_guests; const _dfS = _dfRow?.spend_per_guest ?? defaultDinnerSpend; const dfNet = (!closureSet.has(`dinner:${dk}`) && _dfG != null && _dfS != null) ? Math.round(_dfG * _dfS * 100) / 100 : 0;
          if (lfNet + dfNet > 0) wNet[kw] = (wNet[kw] ?? 0) + lfNet + dfNet;
        }
      }
    }

    return {
      weekForecastNetMap:         wNet,
      lunchWeekCombinedMap:       wLunch,
      dinnerWeekCombinedMap:      wDinner,
      totalWeekCombinedMap:       wTotal,
      lunchWeekCombinedCountMap:  wLunchCnt,
      dinnerWeekCombinedCountMap: wDinnerCnt,
      lunchWeekIsForecastMap:     wLunchFcast,
      dinnerWeekIsForecastMap:    wDinnerFcast,
      totalWeekIsForecastMap:     wTotalFcast,
    };
  }, [dailyFcstMap, defaultLunchSpend, defaultDinnerSpend, closureSet, year, weekMap, yearShiftRows, cwk]);

  // O(1) lookup: item name (lowercase) → { menu_category, guest_multiplier }
  const finishedGoodsMap = useMemo(() => {
    const m = new Map<string, { menu_category: string | null; guest_multiplier: number | null }>();
    for (const item of finishedGoodsList) m.set(item.name.toLowerCase(), item);
    return m;
  }, [finishedGoodsList]);

  // Per-shift-day aggregated metrics from shift_report_products
  const { lunchMetricsMap, dinnerMetricsMap } = useMemo(() => {
    const lm: Record<string, { guests: number; netFood: number; netDrinks: number }> = {};
    const dm: Record<string, { guests: number; netFood: number; netDrinks: number }> = {};
    for (const p of quarterShiftProducts) {
      if (!p.report_date) continue;
      const item    = finishedGoodsMap.get(p.product_name.toLowerCase());
      const vat     = item?.menu_category === 'Drinks' ? 0.19 : 0.07;
      const isDrinks = vat >= 0.19;
      const net      = p.gross_sales / (1 + vat);
      const guests   = p.quantity * (item?.guest_multiplier ?? 0);
      // null shift_type → use lunchMap (legacy untagged shifts were typically lunch)
      const map      = p.shift_type === 'dinner' ? dm : lm;
      if (!map[p.report_date]) map[p.report_date] = { guests: 0, netFood: 0, netDrinks: 0 };
      map[p.report_date].guests += guests;
      if (isDrinks) map[p.report_date].netDrinks += net;
      else          map[p.report_date].netFood   += net;
    }
    // A table that paid by bill is a customer of "Bills", not of Orderbird.
    for (const [k, off] of Object.entries(customerData?.offTill ?? {})) {
      const [, date, shift] = k.split('|');
      const day = (shift === 'dinner' ? dm : lm)[date];
      if (day) day.guests = Math.max(0, day.guests - off);
    }
    // Round guests to nearest 0.5 per day
    for (const v of [...Object.values(lm), ...Object.values(dm)]) v.guests = Math.round(v.guests * 2) / 2;
    return { lunchMetricsMap: lm, dinnerMetricsMap: dm };
  }, [quarterShiftProducts, finishedGoodsMap, customerData]);

  /**
   * Customers per channel, day and shift — one main course is one customer.
   * See lib/customer-data for how each channel is counted.
   */
  const customerMaps = useMemo(() => {
    type Maps = Record<'orderbird' | 'webshop' | 'wolt' | 'lieferando' | 'bills' | 'forecast' | 'total', Record<string, number>>;
    const empty = (): Maps => ({ orderbird: {}, webshop: {}, wolt: {}, lieferando: {}, bills: {}, forecast: {}, total: {} });
    const out = { lunch: empty(), dinner: empty(), day: empty() };
    /** "channel|date|shift" where the figure is an estimate. */
    const estimated = new Set<string>();
    const add = (channel: keyof Maps, date: string, shift: 'lunch' | 'dinner', guests: number, est = false) => {
      if (!guests) return;
      for (const m of [out[shift], out.day]) {
        m[channel][date] = (m[channel][date] ?? 0) + guests;
        m.total[date]    = (m.total[date]    ?? 0) + guests;
      }
      if (est) { estimated.add(`${channel}|${date}|${shift}`); estimated.add(`${channel}|${date}|day`); }
    };

    for (const r of customerData?.records ?? []) add(r.channel, r.date, r.shift, r.guests, r.estimated);

    const _now = new Date();
    const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
    const [firstM, , lastM] = QUARTER_MONTHS[quarter - 1];
    const from = `${year}-${String(firstM).padStart(2, '0')}-01`, to = `${year}-${String(lastM).padStart(2, '0')}-31`;
    for (const r of salesForecastRows) {
      if (r.forecast_date < today || r.forecast_date < from || r.forecast_date > to) continue;
      const shift = r.shift_type as 'lunch' | 'dinner';
      add('forecast', r.forecast_date, shift, forecastCustomers(Number(r.net_total ?? 0), r.location_id, shift, customerData?.perCustomer ?? {}));
    }
    return { ...out, estimated };
  }, [customerData, salesForecastRows, quarter, year]);

  // Per-guest derived maps for the table rows + quarter-level totals
  const {
    lunchGuestsMap, dinnerGuestsMap,
    lunchNetFoodPGMap, dinnerNetFoodPGMap,
    lunchNetDrinksPGMap, dinnerNetDrinksPGMap,
    lunchNetTotalPGMap, dinnerNetTotalPGMap,
    lunchQMetrics, dinnerQMetrics,
  } = useMemo(() => {
    const lunchGuestsMap:      Record<string, number> = {};
    const dinnerGuestsMap:     Record<string, number> = {};
    const lunchNetFoodPGMap:   Record<string, number> = {};
    const dinnerNetFoodPGMap:  Record<string, number> = {};
    const lunchNetDrinksPGMap: Record<string, number> = {};
    const dinnerNetDrinksPGMap:Record<string, number> = {};
    const lunchNetTotalPGMap:  Record<string, number> = {};
    const dinnerNetTotalPGMap: Record<string, number> = {};
    let lG = 0, lF = 0, lD = 0;
    let dG = 0, dF = 0, dD = 0;
    for (const [k, v] of Object.entries(lunchMetricsMap)) {
      lG += v.guests; lF += v.netFood; lD += v.netDrinks;
      if (v.guests > 0) {
        lunchGuestsMap[k]      = v.guests;
        lunchNetFoodPGMap[k]   = v.netFood   / v.guests;
        lunchNetDrinksPGMap[k] = v.netDrinks / v.guests;
        lunchNetTotalPGMap[k]  = (v.netFood + v.netDrinks) / v.guests;
      }
    }
    for (const [k, v] of Object.entries(dinnerMetricsMap)) {
      dG += v.guests; dF += v.netFood; dD += v.netDrinks;
      if (v.guests > 0) {
        dinnerGuestsMap[k]      = v.guests;
        dinnerNetFoodPGMap[k]   = v.netFood   / v.guests;
        dinnerNetDrinksPGMap[k] = v.netDrinks / v.guests;
        dinnerNetTotalPGMap[k]  = (v.netFood + v.netDrinks) / v.guests;
      }
    }
    return {
      lunchGuestsMap, dinnerGuestsMap,
      lunchNetFoodPGMap, dinnerNetFoodPGMap,
      lunchNetDrinksPGMap, dinnerNetDrinksPGMap,
      lunchNetTotalPGMap, dinnerNetTotalPGMap,
      lunchQMetrics:  { guests: lG, netFood: lF, netDrinks: lD },
      dinnerQMetrics: { guests: dG, netFood: dF, netDrinks: dD },
    };
  }, [lunchMetricsMap, dinnerMetricsMap]);

  // ── Bookings maps + effective guest counts ────────────────────────────────
  const {
    lunchBookingsMap, dinnerBookingsMap,
    lunchWalkInsMap, dinnerWalkInsMap,
    effectiveLunchGuestsMap, effectiveDinnerGuestsMap,
  } = useMemo(() => {
    const _today = new Date();
    const tk = `${_today.getFullYear()}-${String(_today.getMonth()+1).padStart(2,'0')}-${String(_today.getDate()).padStart(2,'0')}`;
    const lB: Record<string, number>       = {};
    const dB: Record<string, number>       = {};
    const lW: Record<string, number>       = {};
    const dW: Record<string, number>       = {};
    const effL: Record<string, number>     = { ...lunchGuestsMap };
    const effD: Record<string, number>     = { ...dinnerGuestsMap };
    for (const b of bookingsData) {
      const isFuture = b.booking_date > tk;
      if (b.shift_type === 'lunch') {
        if (b.bookings > 0) lB[b.booking_date] = b.bookings;
        if (isFuture) {
          if (b.walk_ins != null) lW[b.booking_date] = b.walk_ins;
          effL[b.booking_date] = (b.bookings ?? 0) + (b.walk_ins ?? 0);
        } else {
          const actual = lunchGuestsMap[b.booking_date] ?? 0;
          if (actual > 0) lW[b.booking_date] = Math.max(0, Math.round((actual - (b.bookings ?? 0)) * 2) / 2);
        }
      } else {
        if (b.bookings > 0) dB[b.booking_date] = b.bookings;
        if (isFuture) {
          if (b.walk_ins != null) dW[b.booking_date] = b.walk_ins;
          effD[b.booking_date] = (b.bookings ?? 0) + (b.walk_ins ?? 0);
        } else {
          const actual = dinnerGuestsMap[b.booking_date] ?? 0;
          if (actual > 0) dW[b.booking_date] = Math.max(0, Math.round((actual - (b.bookings ?? 0)) * 2) / 2);
        }
      }
    }
    return { lunchBookingsMap: lB, dinnerBookingsMap: dB, lunchWalkInsMap: lW, dinnerWalkInsMap: dW, effectiveLunchGuestsMap: effL, effectiveDinnerGuestsMap: effD };
  }, [bookingsData, lunchGuestsMap, dinnerGuestsMap]);
  /**
   * Booked dinner covers as the P&L shows them.
   *
   * OpenTable is the source wherever it has reservations for the day. A number
   * typed into the cell still wins, so a booking taken outside OpenTable — or a
   * correction — is never overwritten by the next import.
   */
  const dinnerBookingsDisplayMap = useMemo<Record<string, number>>(() => {
    const m: Record<string, number> = { ...openTableDinnerMap };
    for (const [dk, v] of Object.entries(dinnerBookingsMap)) if (v > 0) m[dk] = v;
    return m;
  }, [openTableDinnerMap, dinnerBookingsMap]);
  const dinnerQBookings = Object.values(dinnerBookingsDisplayMap).reduce((s, v) => s + v, 0);
  const dinnerQWalkIns  = Object.values(dinnerWalkInsMap).reduce((s, v) => s + v, 0);
  const lunchQEffGuests  = Object.values(effectiveLunchGuestsMap).reduce((s, v) => s + v, 0);
  const dinnerQEffGuests = Object.values(effectiveDinnerGuestsMap).reduce((s, v) => s + v, 0);

  const topCats = useMemo(() =>
    Object.entries(weeklyResult?.categoryRevenue ?? {}).sort((a,b) => b[1]-a[1]).slice(0, 12),
    [weeklyResult]
  );

  // ── Duplicate / validation warnings ──────────────────────────────────────
  // Returns { kind: 'batch' | 'db', msg } per batch index; undefined = clean

  type WarnEntry = { kind: 'batch' | 'db'; msg: string };

  const shiftWarnings = useMemo(() => {
    const w: Record<number, WarnEntry> = {};
    const seen = new Map<string, number>(); // dateKey:type → first index
    shiftBatch.forEach((item, idx) => {
      if (item.result.error) return;
      const type = item.manualOverride ?? item.detectedType;
      const effectiveDate = item.dateOverride ?? item.result.date;
      const key  = `${effectiveDate}:${type}`;
      if (seen.has(key)) {
        w[idx] = { kind: 'batch', msg: 'Duplicate — same date & shift type already in this batch' };
      } else {
        seen.set(key, idx);
        if (location && shiftRows.some(s => s.report_date === effectiveDate && s.shift_type === type)) {
          w[idx] = { kind: 'db', msg: 'Already in DB for this location — delete the existing record first if you want to replace it' };
        }
      }
    });
    return w;
  }, [shiftBatch, shiftRows, location]);

  const weeklyWarnings = useMemo(() => {
    const w: Record<number, WarnEntry> = {};
    const seen = new Set<string>();
    weeklyBatch.forEach((item, idx) => {
      if (item.result.error || !item.result.summary?.weekStart) return;
      const key = item.result.summary.weekStart;
      if (seen.has(key)) {
        w[idx] = { kind: 'batch', msg: 'Duplicate — same week already in this batch' };
      } else {
        seen.add(key);
        if (weeklyImports.some(wi => wi.week_start === key)) {
          w[idx] = { kind: 'db', msg: 'This week is already imported — saving will overwrite the existing record' };
        }
      }
    });
    return w;
  }, [weeklyBatch, weeklyImports]);

  // batch duplicates are hard-blocked; DB duplicates are warnings only
  const canImportWeekly   = !!location && weeklyBatch.some((i, idx)   => i.status === 'pending' && !i.result.error && weeklyWarnings[idx]?.kind   !== 'batch') && !importing;
  const canImportShift    = !!location && shiftBatch.some((i, idx)    => i.status === 'pending' && !i.result.error && shiftWarnings[idx]?.kind    !== 'batch') && !importing;
  const canImportMonthly  = !!location && !!monthlyResult && !monthlyResult.error && monthlyResult.year > 0 && !importing;

  // ── Handlers ───────────────────────────────────────────────────────────────

  /**
   * Reads the dropped Wolt files, one upload at a time.
   *
   * A period is sent per request rather than the whole folder at once: a dozen
   * zips would exceed the request body limit, and this way a set that fails to
   * parse neither loses the ones already read nor blocks those after it. It
   * also gives the upload a progress count.
   */
  /**
   * The files as dropped, kept so they can be filed after a successful import.
   *
   * Parsing reads a statement and keeps the numbers; the PDF itself was thrown
   * away, which left the Steuerberater's folder without the delivery documents
   * every month. The parsed sets record only filenames, so the originals have
   * to be held here from the moment they arrive.
   */
  const woltRawFiles = useRef<File[]>([]);
  const lfRawFiles = useRef<File[]>([]);

  /**
   * File the statements a month was built from, so the Monatsabschluss has them.
   *
   * Through the server, like every other write to that bucket. A failure is
   * reported but never fails the import: the numbers are already saved, and
   * losing those to a filing error would be the worse trade.
   */
  const fileMonthDocuments = useCallback(async (kind: string, month: string, files: File[]) => {
    for (const file of files) {
      try {
        const body = new FormData();
        body.append('file', file);
        body.append('kind', kind);
        body.append('month', month);
        const r = await fetch('/api/month-folder/upload', { method: 'POST', body });
        if (!r.ok) console.warn(`[${kind}] ${file.name} nicht abgelegt: ${(await r.json()).error}`);
      } catch (e) {
        console.warn(`[${kind}] ${file.name} nicht abgelegt:`, e);
      }
    }
  }, []);

  const parseWoltFiles = useCallback(async (files: File[]) => {
    woltRawFiles.current = files;
    setWoltParsing(true); setWoltError(null); setWoltSets([]); setWoltSaved(null);
    setWoltItemRows([]); setWoltItemSummary(null); setWoltItemsSaved(null);
    setWoltProgress({ done: 0, total: files.length });

    const collected: WoltSetResult[] = [];
    try {
      for (const [i, file] of files.entries()) {
        const fd = new FormData();
        fd.append('files', file);
        // Only used for documents that name no branch — the early sets say
        // just "Yumas". The server never lets it override a name that matched.
        if (location?.id) fd.append('fallbackLocationId', location.id);
        try {
          const res  = await fetch('/api/wolt/extract', { method: 'POST', body: fd });
          const json = await res.json();
          if (!res.ok) {
            collected.push({ source: file.name, files: [], warnings: [], error: json.error ?? 'Could not be read.' });
          } else {
            collected.push(...(json.sets as WoltSetResult[]));
          }
        } catch (e) {
          collected.push({
            source: file.name, files: [], warnings: [],
            error: e instanceof Error ? e.message : 'Could not be read.',
          });
        }
        setWoltProgress({ done: i + 1, total: files.length });
        setWoltSets([...collected].sort((x, y) => (x.data?.periodStart ?? '').localeCompare(y.data?.periodStart ?? '')));
      }
    } finally {
      setWoltParsing(false); setWoltProgress(null);
    }
  }, [location?.id]);

  /**
   * Reads the purchases export — the order list carrying the items sold.
   *
   * The server checks it against the periods already imported from the
   * document sets, so a file covering days we have invoices for is verified
   * rather than merely accepted.
   */
  const parseWoltPurchasesFile = useCallback(async (file: File) => {
    setWoltParsing(true); setWoltError(null);
    setWoltItemRows([]); setWoltItemSummary(null); setWoltItemsSaved(null);
    try {
      const fd = new FormData();
      fd.append('files', file);
      const res  = await fetch('/api/wolt/purchases', { method: 'POST', body: fd });
      const json = await res.json();
      if (!res.ok) { setWoltError(json.error ?? 'The export could not be read.'); return; }
      setWoltItemRows(json.rows as Record<string, unknown>[]);
      setWoltItemSummary(json.summary as WoltPurchaseSummary);
    } catch (e) {
      setWoltError(e instanceof Error ? e.message : 'The export could not be read.');
    } finally {
      setWoltParsing(false);
    }
  }, []);

  /** Saves the order items. Re-importing updates rather than duplicating. */
  const handleImportWoltItems = useCallback(async () => {
    if (woltItemRows.length === 0) return;
    setImporting(true);
    try {
      const CHUNK = 500;
      for (let i = 0; i < woltItemRows.length; i += CHUNK) {
        const { error } = await supabase
          .from('wolt_order_items')
          .upsert(woltItemRows.slice(i, i + CHUNK), { onConflict: 'location_id,order_number,line_no' });
        if (error) { setWoltError(error.message); return; }
      }
      setWoltItemsSaved(woltItemRows.length);
      setWoltItemRows([]); setWoltItemSummary(null);
      queryClient.invalidateQueries({ queryKey: ['wolt-order-items'] });
    } finally {
      setImporting(false);
    }
  }, [woltItemRows, queryClient]);

  /** Reads Lieferando statement PDFs, one request per file. */
  const parseLieferandoFiles = useCallback(async (files: File[]) => {
    const usable = files.filter(f => /\.(pdf|zip)$/i.test(f.name));
    if (usable.length === 0) { setLfError('Drop the Lieferando statement PDFs (TAKEAWAY_EXPORT).'); return; }
    lfRawFiles.current = usable;
    setLfParsing(true); setLfError(null); setLfSets([]); setLfSaved(null);
    const collected: LieferandoSetResult[] = [];
    try {
      for (const file of usable) {
        const fd = new FormData();
        fd.append('files', file);
        try {
          const res  = await fetch('/api/lieferando/extract', { method: 'POST', body: fd });
          const json = await res.json();
          if (!res.ok) collected.push({ source: file.name, warnings: [], error: json.error ?? 'Could not be read.' });
          else collected.push(...(json.sets as LieferandoSetResult[]));
        } catch (e) {
          collected.push({ source: file.name, warnings: [], error: e instanceof Error ? e.message : 'Could not be read.' });
        }
        setLfSets([...collected].sort((x, y) => (x.data?.periodStart ?? '').localeCompare(y.data?.periodStart ?? '')));
      }
    } finally {
      setLfParsing(false);
    }
  }, []);

  const lfImportable = useMemo(() => lfSets.filter(s => !s.error && s.data && s.breakdown), [lfSets]);

  /**
   * Saves every statement that reconciled. The period is upserted on its
   * invoice number; its orders and shift rows are rebuilt, not merged.
   */
  const handleImportLieferando = useCallback(async () => {
    if (lfImportable.length === 0) return;
    setImporting(true);
    let saved = 0;
    try {
      for (const set of lfImportable) {
        const locationId = set.locationId!;
        const d = set.data!;
        const { data: period, error } = await supabase.from('lieferando_periods').upsert({
          location_id:     locationId,
          invoice_number:  d.invoiceNumber,
          invoice_date:    d.invoiceDate,
          period_start:    d.periodStart,
          period_end:      d.periodEnd,
          restaurant:      d.restaurant,
          customer_number: d.customerNumber,
          order_count:      d.orderCount,
          order_value_gross: d.orderValueGross,
          net_sales_pre_commission: d.netSalesPreCommission,
          vat_rate_assumed: d.vatRateAssumed,
          service_fee_rate: d.serviceFeeRate,
          service_fee:      d.serviceFee,
          admin_fee:        d.adminFee,
          top_rank:         d.topRank,
          other_fees:       d.otherFees,
          refunds:          d.refunds,
          stamp_cards:      d.stampCards,
          commission:       d.commission,
          net_sales_pre_ads: d.netSalesPreAds,
          advertising:      d.advertising,
          net_sales_final:  d.netSalesFinal,
          fees_net:         d.feesNet,
          fees_vat:         d.feesVat,
          invoice_gross:    d.invoiceGross,
          tips:             d.tips,
          payout:           d.payout,
          check_ok:         d.checkOk,
          source_file:      set.source,
        }, { onConflict: 'location_id,invoice_number' }).select('id').single();
        if (error || !period) { setLfError(`${set.source}: ${error?.message ?? 'not saved'}`); return; }

        const { error: delOrders } = await supabase.from('lieferando_orders').delete().eq('period_id', period.id);
        if (delOrders) { setLfError(`${set.source}: ${delOrders.message}`); return; }
        const { error: insOrders } = await supabase.from('lieferando_orders').upsert(
          d.orders.map(o => ({
            period_id: period.id, location_id: locationId,
            order_number: o.orderNumber, ordered_at: o.orderedAt, sale_date: o.saleDate,
            shift: o.shift, gross: o.gross, tip: o.tip, refund: o.refund, stamp_card: o.stampCard, online_paid: o.onlinePaid,
          })),
          { onConflict: 'location_id,order_number' },
        );
        if (insOrders) { setLfError(`${set.source}: ${insOrders.message}`); return; }

        const { error: delRows } = await supabase.from('lieferando_shift_sales').delete().eq('period_id', period.id);
        if (delRows) { setLfError(`${set.source}: ${delRows.message}`); return; }
        const { error: insRows } = await supabase.from('lieferando_shift_sales').upsert(
          set.breakdown!.map(r => ({
            period_id: period.id, location_id: locationId,
            sale_date: r.date, shift: r.shift, orders: r.orders, gross: r.gross,
            net_sales: r.netSales, refund_est: r.refundEst, stamp_card_est: r.stampCardEst, commission: r.commission,
            net_pre_ads: r.netPreAds, advertising_est: r.advertisingEst, net_final: r.netFinal,
          })),
          { onConflict: 'location_id,sale_date,shift' },
        );
        if (insRows) { setLfError(`${set.source}: ${insRows.message}`); return; }
        saved += 1;
      }
      /* The month the statements belong to, from the periods just imported. */
      const lfMonths = [...new Set(lfImportable
        .map(s => String(s.data?.invoiceDate ?? s.data?.periodEnd ?? '').slice(0, 7))
        .filter(m => /^\d{4}-\d{2}$/.test(m)))];
      for (const m of lfMonths) await fileMonthDocuments('lieferando', m, lfRawFiles.current);

      setLfSets([]); setLfSaved(saved);
      queryClient.invalidateQueries({ queryKey: ['lieferando-periods'] });
      queryClient.invalidateQueries({ queryKey: ['lieferando-shift-sales'] });
      queryClient.invalidateQueries({ queryKey: ['lieferando-shift-sales-all'] });
      queryClient.invalidateQueries({ queryKey: ['lieferando-orders'] });
    } finally {
      setImporting(false);
    }
  }, [lfImportable, queryClient, fileMonthDocuments]);

  const handleWoltFiles = useCallback((files: File[]) => {
    // A CSV in this card is the purchases export; zips and PDFs are the
    // five-day document sets. Same channel, so one drop zone serves both.
    const csv = files.find(f => /\.csv$/i.test(f.name));
    if (csv) { void parseWoltPurchasesFile(csv); return; }

    const usable = files.filter(f => /\.(pdf|zip)$/i.test(f.name));
    if (usable.length === 0) {
      setWoltError('Drop the Wolt zips or PDFs of a document set, or the purchases export (CSV).');
      return;
    }
    void parseWoltFiles(usable);
  }, [parseWoltFiles, parseWoltPurchasesFile]);

  /** Every set that parsed cleanly, in period order. */
  const woltImportable = useMemo(() => woltSets.filter(s => !s.error && s.data), [woltSets]);

  /** The saved periods around the uploaded ones, so a set imported earlier is not reported as missing. */
  const woltSpan = useMemo(() => {
    if (woltImportable.length === 0) return null;
    const starts = woltImportable.map(s => s.data!.periodStart).sort();
    const ends   = woltImportable.map(s => s.data!.periodEnd).sort();
    const from = new Date(Date.parse(starts[0]) - 15 * 86_400_000).toISOString().slice(0, 10);
    return { from, to: ends[ends.length - 1] };
  }, [woltImportable]);
  const { data: woltSavedAround } = useQuery({
    queryKey: ['wolt-periods', 'coverage', woltSpan?.from, woltSpan?.to],
    enabled: !!woltSpan,
    staleTime: 0,
    queryFn: async () => {
      const all: { location_id: string; invoice_number: string; period_start: string; period_end: string }[] = [];
      for (let pg = 0; ; pg++) {
        const { data, error } = await supabase.from('wolt_periods')
          .select('location_id,invoice_number,period_start,period_end')
          .gte('period_end', woltSpan!.from).lte('period_start', woltSpan!.to)
          .order('id').range(pg * 1000, pg * 1000 + 999);
        if (error) throw error;
        all.push(...(data ?? []));
        if ((data ?? []).length < 1000) return all;
      }
    },
  });

  /** Days neither an uploaded nor a saved period covers, and days two periods both claim. */
  const woltCoverage = useMemo<WoltCoverageIssue[]>(() => {
    if (!woltSavedAround) return [];   // nothing can be called missing before the saved ones are known
    const names    = new Map(woltImportable.map(s => [s.locationId, s.locationName ?? '—']));
    const uploaded = new Set(woltImportable.map(s => `${s.locationId}|${s.data!.periodStart}|${s.data!.periodEnd}`));
    return findCoverageIssues([
      ...woltImportable.map(s => ({
        source: s.source, locationName: s.locationName ?? '—', start: s.data!.periodStart, end: s.data!.periodEnd,
      })),
      // A saved period uploaded again replaces itself; it is not an overlap.
      ...woltSavedAround
        .filter(p => names.has(p.location_id) && !uploaded.has(`${p.location_id}|${p.period_start}|${p.period_end}`))
        .map(p => ({ source: p.invoice_number, locationName: names.get(p.location_id)!, start: p.period_start, end: p.period_end })),
    ]);
  }, [woltImportable, woltSavedAround]);

  /**
   * Saves every set that passed its checks.
   *
   * Each period is written on its own — one failure leaves the others in place
   * rather than rolling back work that was already correct. A set's location
   * comes from the restaurant named on its invoice, falling back to the
   * dropdown when the name did not resolve.
   */
  const handleImportWolt = useCallback(async () => {
    if (woltImportable.length === 0) return;
    setImporting(true);
    let saved = 0;
    try {
      for (const set of woltImportable) {
        const locationId = set.locationId!;   // a set without one is never importable
        const data = set.data!;

        const { data: period, error } = await supabase.from('wolt_periods').upsert({
          location_id:              locationId,
          invoice_number:           data.invoiceNumber,
          invoice_date:             data.invoiceDate,
          period_start:             data.periodStart,
          period_end:               data.periodEnd,
          restaurant:               data.restaurant,
          net_sales_pre_commission: data.netSalesPreCommission,
          commission:               data.commission,
          net_sales_pre_ads:        data.netSalesPreAds,
          reported_endbetrag:       data.reportedEndbetrag,
          check_ok:                 data.checkOk,
          advertising:              set.services?.total ?? 0,
          ad_campaign:              set.services?.adCampaign ?? null,
          services:                 set.services?.lines ?? null,
          net_sales_final:          round2(data.netSalesPreAds - (set.services?.total ?? 0)),
          source_files:             set.files,
          contract:                 set.contract ?? 'self_billing',
          service_fee_pass_through: set.serviceFeePassThrough ?? 0,
          // Financing, not a cost: stored so the transfer can be tied to the bank.
          wolt_capital:             set.services?.capital ?? 0,
          payout_net:               set.services?.payout ?? null,
          sales_vat:                set.services?.salesVat ?? null,
        }, { onConflict: 'location_id,invoice_number' }).select('id').single();
        if (error) { setWoltError(`${set.source}: ${error.message}`); return; }

        // Shift rows are rebuilt rather than merged: a corrected document can
        // move an order between days, and merging would leave the old one behind.
        if (period && set.breakdown) {
          const { error: delErr } = await supabase
            .from('wolt_shift_sales').delete().eq('period_id', period.id);
          if (delErr) { setWoltError(`${set.source}: ${delErr.message}`); return; }

          const { error: rowsErr } = await supabase.from('wolt_shift_sales').insert(
            set.breakdown.rows.map(r => ({
              period_id:   period.id,
              location_id: locationId,
              sale_date:   r.date,
              shift:       r.shift,
              orders:      r.orders,
              gross:       r.gross,
              net_sales:   r.netSales,
              refund_est:  r.refundEst,
              commission:  r.commission,
              net_pre_ads: r.netPreAds,
              advertising_est: r.advertisingEst,
              net_final:       r.netFinal,
            })),
          );
          if (rowsErr) { setWoltError(`${set.source}: ${rowsErr.message}`); return; }
        }
        saved += 1;
      }

      // Credits belong to the month they name, so they are stored apart from the
      // period they arrived on and spread when the P&L reads them.
      // One row per month and refund: the same one arriving twice in an upload
      // would otherwise make the database refuse the lot.
      const credits = [...new Map(woltImportable.flatMap(set =>
        (set.monthCredits ?? []).map(c => [`${set.locationId}|${c.month}|${c.label}`, {
          location_id:    set.locationId!,
          month:          c.month,
          label:          c.label,
          net:            c.net,
          source_invoice: c.sourceInvoice,
        }] as const),
      )).values()];
      if (credits.length > 0) {
        const { error: credErr } = await supabase
          .from('wolt_month_credits')
          .upsert(credits, { onConflict: 'location_id,month,label' });
        if (credErr) { setWoltError(credErr.message); return; }
      }

      /* The month the statements belong to, from the periods just imported. */
      const woltMonths = [...new Set(woltImportable
        .map(s => String(s.data?.invoiceDate ?? '').slice(0, 7))
        .filter(m => /^\d{4}-\d{2}$/.test(m)))];
      for (const m of woltMonths) await fileMonthDocuments('wolt', m, woltRawFiles.current);

      setWoltSets([]); setWoltSaved(saved);
      queryClient.invalidateQueries({ queryKey: ['wolt-periods'] });
      queryClient.invalidateQueries({ queryKey: ['wolt-shift-sales'] });
      queryClient.invalidateQueries({ queryKey: ['wolt-month-credits'] });
    } finally {
      setImporting(false);
    }
  }, [woltImportable, queryClient, fileMonthDocuments]);

  /** Reads the webshop export. Parsing happens server-side so venue matching
   *  and the closed-shift rule stay identical to the Wolt import. */
  const parseWebshopFile = useCallback(async (file: File) => {
    setWebshopParsing(true); setWebshopError(null);
    setWebshopRows([]); setWebshopSummary(null); setWebshopSaved(null);
    try {
      const fd = new FormData();
      fd.append('files', file);
      const res  = await fetch('/api/webshop/extract', { method: 'POST', body: fd });
      const json = await res.json();
      if (!res.ok) { setWebshopError(json.error ?? 'The export could not be read.'); return; }
      setWebshopRows(json.rows as Record<string, unknown>[]);
      setWebshopSummary(json.summary as WebshopImportSummary);
    } catch (e) {
      setWebshopError(e instanceof Error ? e.message : 'The export could not be read.');
    } finally {
      setWebshopParsing(false);
    }
  }, []);

  const handleWebshopFiles = useCallback((files: File[]) => {
    const csv = files.find(f => /\.csv$/i.test(f.name));
    if (!csv) { setWebshopError('Drop the webshop order export — a .csv file.'); return; }
    void parseWebshopFile(csv);
  }, [parseWebshopFile]);

  /** Saves every order. Re-importing an export updates rather than duplicates. */
  const handleImportWebshop = useCallback(async () => {
    if (webshopRows.length === 0) return;
    setImporting(true);
    try {
      // PostgREST is happier with a few hundred rows at a time than one large body.
      const CHUNK = 500;
      for (let i = 0; i < webshopRows.length; i += CHUNK) {
        const { error } = await supabase
          .from('webshop_orders')
          .upsert(webshopRows.slice(i, i + CHUNK), { onConflict: 'order_number' });
        if (error) { setWebshopError(error.message); return; }
      }
      setWebshopSaved(webshopRows.length);
      setWebshopRows([]); setWebshopSummary(null);
      queryClient.invalidateQueries({ queryKey: ['webshop-orders'] });
    } finally {
      setImporting(false);
    }
  }, [webshopRows, queryClient]);

  /**
   * Reads a GuestCenter export.
   *
   * Parsed in the browser: unlike the Wolt and webshop imports there is nothing
   * to look up — the file names no restaurant, so the rows belong to whichever
   * location is selected.
   */
  const handleOpenTableFiles = useCallback((files: File[], locationId?: string) => {
    setOtError(null); setOtRows([]); setOtSummary(null); setOtSaved(null);
    const csv = files.find(f => /\.csv$/i.test(f.name));
    if (!csv) { setOtError('Drop the OpenTable export — a .csv file.'); return; }
    if (!locationId) { setOtError('Choose a location above first — the export does not name one.'); return; }
    void csv.text().then(text => {
      try {
        const bookings = parseOpenTableCsv(text);
        setOtRows(bookings.map(b => ({
          location_id:  locationId,
          external_key: b.externalKey,
          visit_date:   b.visitDate,
          visit_time:   b.visitTime || null,
          shift:        b.shift,
          guest_name:   b.guestName || null,
          phone:        b.phone || null,
          party_size:   b.partySize,
          status:       b.status || null,
          counts:       b.counts,
          table:        b.table || null,
          source:       b.source || null,
          requests:     b.requests || null,
          notes:        b.notes || null,
          tags:         b.tags || null,
          completed_visits: b.completedVisits,
          file_name:    csv.name,
        })));
        setOtSummary(summariseOpenTable(bookings));
      } catch (e) {
        setOtError(e instanceof OpenTableParseError ? e.message : 'The export could not be read.');
      }
    });
  }, []);

  /** Saves every reservation. Re-importing an export updates rather than duplicates. */
  const handleImportOpenTable = useCallback(async () => {
    if (otRows.length === 0) return;
    setImporting(true);
    try {
      const CHUNK = 500;
      for (let i = 0; i < otRows.length; i += CHUNK) {
        const { error } = await supabase
          .from('opentable_bookings')
          .upsert(otRows.slice(i, i + CHUNK), { onConflict: 'location_id,external_key' });
        if (error) { setOtError(error.message); return; }
      }
      setOtSaved(otRows.length);
      setOtRows([]); setOtSummary(null);
      queryClient.invalidateQueries({ queryKey: ['opentable-bookings'] });
    } finally {
      setImporting(false);
    }
  }, [otRows, queryClient]);

  /**
   * Reads a GDPdU archive.
   *
   * Parsed in the browser: the file runs to 15 MB compressed and would not
   * survive a serverless request body limit, and nothing in it needs the
   * database to interpret.
   */
  const handleGdpduFiles = useCallback((files: File[], locationId?: string) => {
    setGdError(null); setGdShifts([]); setGdSummary(null); setGdSaved(null); setGdExisting(null);
    const zip = files.find(f => /\.zip$/i.test(f.name));
    if (!zip) { setGdError('Drop the GDPdU archive — the .zip exactly as Orderbird exported it.'); return; }
    if (!locationId) { setGdError('Choose a location above first — the archive does not name one.'); return; }
    setGdParsing(true);
    void zip.arrayBuffer().then(async buf => {
      try {
        const { shifts, summary } = parseGdpduZip(new Uint8Array(buf));
        setGdShifts(shifts); setGdSummary(summary);

        /* Say what is about to be overwritten before anything is written. The
           archive is the authority, but replacing a year of a restaurant's
           sales unannounced would be indefensible. */
        const { data } = await supabase
          .from('shift_reports')
          .select('report_date')
          .eq('location_id', locationId)
          .gte('report_date', summary.firstDate)
          .lte('report_date', summary.lastDate);
        const rows = (data ?? []) as { report_date: string }[];
        setGdExisting({ days: new Set(rows.map(r => r.report_date)).size, shifts: rows.length });
      } catch (e) {
        setGdError(e instanceof GdpduParseError ? e.message : 'The archive could not be read.');
      } finally {
        setGdParsing(false);
      }
    });
  }, []);

  /**
   * Replaces the covered period with what the archive says.
   *
   * Every existing shift on a covered date is deleted first rather than
   * upserted over: a day can hold a duplicate Z-report, and only a delete
   * clears it.
   */
  const handleImportGdpdu = useCallback(async () => {
    if (gdShifts.length === 0 || !location) return;
    setImporting(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();

      /* Clear the whole span the archive covers, not only the dates it has
         shifts for. A day whose every bill moved to the previous evening ends
         up with no shift at all, and deleting by the new dates alone would
         leave its old row standing. */
      const { error: delErr } = await supabase.from('shift_reports')
        .delete().eq('location_id', location.id)
        .gte('report_date', gdSummary!.firstDate).lte('report_date', gdSummary!.lastDate);
      if (delErr) { setGdError(delErr.message); return; }

      const rows = gdShifts.map(s => ({
        location_id: location.id,
        report_date: s.date,
        shift_type:  s.shift,
        // The archive carries no Z-report number; the bills are the record.
        z_report_number: null,
        gross_total: s.grossTotal,
        gross_food: s.grossFood,
        gross_beverages: s.grossBeverages,
        net_total: s.netTotal,
        vat_total: s.vatTotal,
        tips: s.tips,
        inhouse_total: s.inhouseTotal,
        takeaway_total: s.takeawayTotal,
        cancellations_count: s.cancellationsCount,
        cancellations_total: s.cancellationsTotal,
        uploaded_by: user?.id ?? null,
      }));
      for (let i = 0; i < rows.length; i += 200) {
        const { error } = await supabase.from('shift_reports').insert(rows.slice(i, i + 200));
        if (error) { setGdError(error.message); return; }
      }

      setGdSaved(rows.length);
      setGdShifts([]); setGdSummary(null); setGdExisting(null);
      queryClient.invalidateQueries({ queryKey: ['shift-reports'] });
      queryClient.invalidateQueries({ queryKey: ['year-shift-rows'] });
      queryClient.invalidateQueries({ queryKey: ['pnl-monthly'] });
    } finally {
      setImporting(false);
    }
  }, [gdShifts, location, queryClient]);

  const resetUpload = useCallback(() => {
    setFileName(null); setWeeklyResult(null); setWeeklyBatch([]); setShiftBatch([]);
    setMonthlyResult(null); setParseError(null); setWeeklyPage(0);
    setWoltSets([]); setWoltError(null); setWoltSaved(null);
    setWoltItemRows([]); setWoltItemSummary(null); setWoltItemsSaved(null);
    setLfSets([]); setLfError(null); setLfSaved(null);
    setWebshopRows([]); setWebshopSummary(null); setWebshopError(null); setWebshopSaved(null);
    setOtRows([]); setOtSummary(null); setOtError(null); setOtSaved(null);
    setGdShifts([]); setGdSummary(null); setGdError(null); setGdSaved(null); setGdExisting(null);
  }, []);

  const processFile = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const content = e.target?.result as string;
      if (reportType === 'shift') {
        const r = parseShiftCSV(content ?? '');
        if (r.error) { setParseError(r.error); return; }
        setParseError(null);
        const { type: detectedType, confidence } = classifyShiftType(r, forecastSettings.length ? isShiftClosedOn : undefined);
        setShiftBatch(prev => [...prev, { fileName: file.name, result: r, detectedType, confidence, status: 'pending' }]);
      } else if (reportType === 'weekly') {
        const r = parseWeeklyCSV(content ?? '');
        setParseError(null);
        setWeeklyBatch(prev => [...prev, { fileName: file.name, result: r, status: 'pending' }]);
      } else {
        setFileName(file.name);
        setMonthlyResult(null); setParseError(null);
        const r = parseMonthlyCSV(content ?? '');
        if (r.error) { setParseError(r.error); return; }
        setMonthlyResult(r);
      }
    };
    reader.readAsText(file, 'UTF-8');
  }, [reportType, forecastSettings, isShiftClosedOn]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault(); setIsDragging(false);
    Array.from(e.dataTransfer.files ?? []).forEach(f => processFile(f));
  }, [processFile]);

  const handleImportWeekly = useCallback(async () => {
    const pending = weeklyBatch.filter((i, idx) => i.status === 'pending' && !i.result.error && weeklyWarnings[idx]?.kind !== 'batch');
    if (!location || !pending.length) return;
    setImporting(true);
    const { data: { user } } = await supabase.auth.getUser();
    for (const item of pending) {
      setWeeklyBatch(prev => prev.map(i => i === item ? { ...i, status: 'saving' } : i));
      try {
        const s = item.result.summary!;
        const { data: imp, error: impErr } = await supabase.from('sales_imports').insert({
          location_id: location.id, file_name: item.fileName,
          week_start: s.weekStart, week_end: s.weekEnd,
          row_count: item.result.rows.length, total_revenue: s.grossTotal,
          net_revenue: s.netTotal, tax_total: s.taxTotal, tips: s.tips,
          gross_food: s.grossFood, gross_drinks: s.grossDrinks,
          inhouse_revenue: s.inhouseTotal, takeaway_revenue: s.takeawayTotal,
          imported_by: user?.id ?? null,
        }).select('id').single();
        if (impErr) throw impErr;
        for (let i = 0; i < item.result.rows.length; i += 200) {
          const chunk = item.result.rows.slice(i, i + 200).map(r => ({
            import_id: imp.id, item_name: r.item_name, category: r.category,
            quantity: r.quantity, unit_price: r.unit_price, total_price: r.total_price,
            inhouse_revenue: r.inhouse_revenue, takeaway_revenue: r.takeaway_revenue,
          }));
          const { error } = await supabase.from('sales_import_lines').insert(chunk);
          if (error) throw error;
        }
        setWeeklyBatch(prev => prev.map(i => i === item ? { ...i, status: 'saved' } : i));
      } catch (e: any) {
        setWeeklyBatch(prev => prev.map(i => i === item ? { ...i, status: 'error', errorMsg: e.message } : i));
      }
    }
    queryClient.invalidateQueries({ queryKey: ['sales-imports'] });
    queryClient.invalidateQueries({ queryKey: ['weekly-sales'] });
    setImporting(false);
    const hadErrors = weeklyBatch.some(i => i.status === 'error');
    if (hadErrors) {
      setWeeklyBatch(prev => prev.filter(i => i.status !== 'saved'));
    } else {
      resetUpload();
      setActiveTab('daily');
    }
  }, [location, weeklyBatch, weeklyWarnings, queryClient, resetUpload]);

  const handleImportShift = useCallback(async () => {
    const pending = shiftBatch.filter((i, idx) => i.status === 'pending' && !i.result.error && shiftWarnings[idx]?.kind !== 'batch');
    if (!location || !pending.length) return;
    setImporting(true);
    const { data: { user } } = await supabase.auth.getUser();
    let lastDate = '';
    for (const item of pending) {
      setShiftBatch(prev => prev.map(i => i === item ? { ...i, status: 'saving' } : i));
      try {
        const sr = item.result;
        const effectiveType = item.manualOverride ?? item.detectedType;
        const effectiveDate = item.dateOverride ?? sr.date;
        const { data: inserted, error: srErr } = await supabase.from('shift_reports').insert({
          location_id: location.id, report_date: effectiveDate,
          z_report_number: sr.zReportNumber,
          shift_type: effectiveType,
          gross_total: sr.grossTotal, gross_food: sr.grossFood,
          gross_beverages: sr.grossDrinks, net_total: sr.netTotal,
          vat_total: sr.vatTotal, tips: sr.tips,
          inhouse_total: sr.inhouseTotal, takeaway_total: sr.takeawayTotal,
          cancellations_count: sr.cancellationsCount,
          cancellations_total: sr.cancellationsTotal,
          uploaded_by: user?.id ?? null,
        }).select('id').single();
        if (srErr) throw srErr;
        if (sr.categories.length > 0) {
          const { error: catErr } = await supabase.from('shift_report_categories').insert(
            sr.categories.map(c => ({
              shift_report_id: inserted.id, category_name: c.name,
              quantity: c.quantity, total_revenue: c.revenue,
              inhouse_revenue: c.inhouseRevenue, takeaway_revenue: c.takeawayRevenue,
              is_main_category: c.isMain,
            }))
          );
          if (catErr) throw catErr;
        }
        if (sr.products.length > 0) {
          const { error: prodErr } = await supabase.from('shift_report_products').insert(
            sr.products.map(p => ({
              shift_report_id: inserted.id,
              product_name:    p.name,
              quantity:        p.quantity,
              gross_sales:     p.gross_sales,
            }))
          );
          if (prodErr) throw prodErr;
        }
        lastDate = effectiveDate;
        setShiftBatch(prev => prev.map(i => i === item ? { ...i, status: 'saved' } : i));
      } catch (e: any) {
        setShiftBatch(prev => prev.map(i => i === item ? { ...i, status: 'error', errorMsg: e.message } : i));
      }
    }
    queryClient.invalidateQueries({ queryKey: ['shift-reports'] });
    queryClient.invalidateQueries({ queryKey: ['shift-report-products'] });
    queryClient.invalidateQueries({ queryKey: ['daily-forecasts'] });
    setImporting(false);
    if (lastDate) {
      const d = new Date(lastDate + 'T12:00:00Z');
      setYear(d.getUTCFullYear()); setQuarter(Math.ceil((d.getUTCMonth() + 1) / 3));
    }
    const hadErrors = shiftBatch.some(i => i.status === 'error');
    if (hadErrors) {
      setShiftBatch(prev => prev.filter(i => i.status !== 'saved'));
    } else {
      resetUpload();
      setActiveTab('daily');
    }
  }, [location, shiftBatch, shiftWarnings, queryClient, resetUpload]);

  const handleImportMonthly = useCallback(async () => {
    if (!location || !monthlyResult || monthlyResult.year === 0) return;
    setImporting(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      const { error } = await supabase.from('monthly_reports').upsert({
        location_id:         location.id,
        report_year:         monthlyResult.year,
        report_month:        monthlyResult.month,
        from_z:              monthlyResult.fromZ,
        to_z:                monthlyResult.toZ,
        gross_total:         monthlyResult.grossTotal,
        gross_food:          monthlyResult.grossFood,
        gross_beverages:     monthlyResult.grossDrinks,
        net_total:           monthlyResult.netTotal,
        vat_total:           monthlyResult.vatTotal,
        tips:                monthlyResult.tips,
        inhouse_total:       monthlyResult.inhouseTotal,
        takeaway_total:      monthlyResult.takeawayTotal,
        cancellations_count: monthlyResult.cancellationsCount,
        cancellations_total: monthlyResult.cancellationsTotal,
        uploaded_by:         user?.id ?? null,
      }, { onConflict: 'location_id,report_year,report_month' });
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['monthly-reports'] });
      resetUpload();
    } catch (e: any) { alert(`Import failed: ${e.message}`); }
    finally { setImporting(false); }
  }, [location, monthlyResult, queryClient, resetUpload]);

  const closeModal = useCallback(() => {
    setActiveDayKey(null);
    setEditingShiftId(null);
    setEditDraft({});
    setConfirmDeleteId(null);
    setConfirmDelDelivery(false);
    setEditingForecastKey(null);
    setForecastDraft({ netRevenue: '', note: '' });
    setConfirmDelOverrideKey(null);
    setDayFcstDraft(null);
    setConfirmResetDayFcst(false);
  }, []);

  const startEditShift = useCallback((shift: ShiftRow) => {
    setEditingShiftId(shift.id);
    setConfirmDeleteId(null);
    setEditDraft({
      shift_type:          shift.shift_type ?? 'dinner',
      gross_total:         String(shift.gross_total         ?? 0),
      gross_food:          String(shift.gross_food          ?? 0),
      gross_beverages:     String(shift.gross_beverages     ?? 0),
      net_total:           String(shift.net_total           ?? 0),
      vat_total:           String(shift.vat_total           ?? 0),
      tips:                String(shift.tips                ?? 0),
      inhouse_total:       String(shift.inhouse_total       ?? 0),
      takeaway_total:      String(shift.takeaway_total      ?? 0),
      cancellations_count: String(shift.cancellations_count ?? 0),
      cancellations_total: String(shift.cancellations_total ?? 0),
    });
  }, []);

  /** Saves a shift's comment; an empty box clears it. */
  const handleSaveComment = useCallback(async (id: string, override?: string) => {
    setSavingComment(true);
    try {
      const text = (override ?? commentDraft).trim();
      const { error } = await supabase.from('shift_reports').update({ comment: text || null }).eq('id', id);
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['shift-reports'] });
      setCommentEditId(null); setCommentDraft('');
    } catch (e: any) { alert(`Save failed: ${e.message}`); }
    finally { setSavingComment(false); }
  }, [commentDraft, queryClient]);

  /** Comments by "lunch:2026-09-18" / "dinner:…" / "day:…", for the flag on the summary. */
  const shiftComments = useMemo(() => {
    const m: Record<string, string[]> = {};
    for (const r of shiftRows) {
      const c = r.comment?.trim();
      if (!c) continue;
      const label = `${r.shift_type === 'lunch' ? '☀️' : '🌙'} ${c}`;
      if (r.shift_type) (m[`${r.shift_type}:${r.report_date}`] ??= []).push(c);
      (m[`day:${r.report_date}`] ??= []).push(label);
    }
    return m;
  }, [shiftRows]);

  const handleDeleteShift = useCallback(async (id: string) => {
    try {
      const { error } = await supabase.from('shift_reports').delete().eq('id', id);
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['shift-reports'] });
      queryClient.invalidateQueries({ queryKey: ['shift-reports-year'] });
      setConfirmDeleteId(null);
    } catch (e: any) { alert(`Delete failed: ${e.message}`); }
  }, [queryClient]);

  const handleSaveEditShift = useCallback(async () => {
    if (!editingShiftId) return;
    setSavingEdit(true);
    try {
      const { error } = await supabase.from('shift_reports').update({
        shift_type:          editDraft.shift_type as 'lunch' | 'dinner',
        gross_total:         parseFloat(editDraft.gross_total)         || 0,
        gross_food:          parseFloat(editDraft.gross_food)          || 0,
        gross_beverages:     parseFloat(editDraft.gross_beverages)     || 0,
        net_total:           parseFloat(editDraft.net_total)           || 0,
        vat_total:           parseFloat(editDraft.vat_total)           || 0,
        tips:                parseFloat(editDraft.tips)                || 0,
        inhouse_total:       parseFloat(editDraft.inhouse_total)       || 0,
        takeaway_total:      parseFloat(editDraft.takeaway_total)      || 0,
        cancellations_count: parseInt(editDraft.cancellations_count)   || 0,
        cancellations_total: parseFloat(editDraft.cancellations_total) || 0,
      }).eq('id', editingShiftId);
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['shift-reports'] });
      queryClient.invalidateQueries({ queryKey: ['shift-reports-year'] });
      setEditingShiftId(null);
    } catch (e: any) { alert(`Save failed: ${e.message}`); }
    finally { setSavingEdit(false); }
  }, [editingShiftId, editDraft, queryClient]);

  const handleReassignDate = useCallback(async () => {
    if (!reassignId || !reassignDate) return;
    setSavingReassign(true);
    try {
      const { error } = await supabase
        .from('shift_reports')
        .update({ report_date: reassignDate })
        .eq('id', reassignId);
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['shift-reports'] });
      queryClient.invalidateQueries({ queryKey: ['shift-reports-year'] });
      setReassignId(null);
      setReassignDate('');
      // Navigate the modal to the new date so it stays open and shows the moved shift
      setActiveDayKey(reassignDate);
    } catch (e: any) { alert(`Move failed: ${e.message}`); }
    finally { setSavingReassign(false); }
  }, [reassignId, reassignDate, queryClient]);

  const handleDeleteDelivery = useCallback(async (id: string) => {
    try {
      const { error } = await supabase.from('delivery_reports').delete().eq('id', id);
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['delivery-reports'] });
      setConfirmDelDelivery(false);
    } catch (e: any) { alert(`Delete failed: ${e.message}`); }
  }, [queryClient]);

  const handleSaveForecastOverride = useCallback(async () => {
    if (!location || !activeDayKey || !editingForecastKey) return;
    const shiftType = editingForecastKey.split(':')[0] as 'lunch' | 'dinner';
    setSavingForecastOverride(true);
    try {
      const { error } = await supabase.from('forecast_overrides').upsert({
        location_id:   location.id,
        forecast_date: activeDayKey,
        shift_type:    shiftType,
        net_revenue:   parseFloat(forecastDraft.netRevenue) || 0,
        note:          forecastDraft.note.trim() || null,
      }, { onConflict: 'location_id,forecast_date,shift_type' });
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['forecast-overrides'] });
      setEditingForecastKey(null);
    } catch (e: any) { alert(`Save failed: ${e.message}`); }
    finally { setSavingForecastOverride(false); }
  }, [location, activeDayKey, editingForecastKey, forecastDraft, queryClient]);

  const handleDeleteForecastOverride = useCallback(async (id: string) => {
    try {
      const { error } = await supabase.from('forecast_overrides').delete().eq('id', id);
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['forecast-overrides'] });
      setConfirmDelOverrideKey(null);
    } catch (e: any) { alert(`Delete failed: ${e.message}`); }
  }, [queryClient]);

  const handleSaveForecast = useCallback(async () => {
    if (!location) return;
    setSavingForecast(true);
    try {
      const { error } = await supabase.from('forecast_settings').upsert([
        draftToPayload(lunchDraft,  'lunch',  location.id),
        draftToPayload(dinnerDraft, 'dinner', location.id),
      ], { onConflict: 'location_id,shift_type' });
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['forecast-settings'] });
      setShowForecastPanel(false);
    } catch (e: any) { alert(`Save failed: ${e.message}`); }
    finally { setSavingForecast(false); }
  }, [location, lunchDraft, dinnerDraft, queryClient]);

  const handleAddClosure = useCallback(async () => {
    if (!location || !closureForm.date) return;
    setAddingClosure(true);
    try {
      const { error } = await supabase.from('closure_days').insert({
        location_id:  location.id,
        closure_date: closureForm.date,
        shift_type:   closureForm.shiftType,
        reason:       closureForm.reason || null,
      });
      if (error) throw error;
      await refetchClosures();
      setClosureForm({ date: '', shiftType: 'all', reason: '' });
    } catch (e: any) { alert(`Could not add closure: ${e.message}`); }
    finally { setAddingClosure(false); }
  }, [location, closureForm, refetchClosures]);

  /**
   * Opens a shift the weekly pattern shuts, on one date — an event on a Sunday.
   * Stored as an 'open' row in closure_days, which the shared rule ranks above
   * the pattern, so the day stops being shaded and any Wolt or webshop order
   * that evening stays on the shift it was actually served by.
   */
  const handleOpenShift = useCallback(async (date: string, shift: 'lunch' | 'dinner') => {
    if (!location) return;
    try {
      const { error } = await supabase.from('closure_days').insert({
        location_id: location.id, closure_date: date, shift_type: shift, kind: 'open', reason: 'Opened for this day',
      });
      if (error) throw error;
      await refetchClosures();
    } catch (e: any) { alert(`Could not open the shift: ${e.message}`); }
  }, [location, refetchClosures]);

  const handleDeleteClosure = useCallback(async (id: string) => {
    try {
      const { error } = await supabase.from('closure_days').delete().eq('id', id);
      if (error) throw error;
      await refetchClosures();
    } catch (e: any) { alert(`Could not delete closure: ${e.message}`); }
  }, [refetchClosures]);

  // ── Cell renderers ─────────────────────────────────────────────────────────

  const renderWeeklyCell = (row: WRow, kw: number) => {
    if (row.type === 'section') return null;
    const w  = weekMap[kw]   ?? null;
    const pw = weekMap[kw-1] ?? null;
    // If no uploaded weekly data, fall back to forecast for Net Revenue / Net growth rows
    if (w === null) {
      const fNet  = weekForecastNetMap[kw]   ?? null;
      const pfNet = weekForecastNetMap[kw-1] ?? (weekMap[kw-1]?.net_revenue ?? null);
      if (fNet !== null) {
        if (row.label === 'Net Revenue') {
          return <span className="text-indigo-400 italic">{fmtNum(fNet)}</span>;
        }
        if (row.label === 'Net growth (%)' && pfNet !== null && pfNet > 0) {
          const g = ((fNet - pfNet) / Math.abs(pfNet)) * 100;
          const s = g >= 0 ? '+' : '';
          const cl = g >= 0 ? 'text-green-500 italic' : 'text-red-400 italic';
          return <span className={cl}>{s}{g.toFixed(1)}%</span>;
        }
      }
      return <span className="text-gray-300 select-none">—</span>;
    }
    const val = row.getValue?.(w, pw) ?? null;
    if (val === null) return <span className="text-gray-300 select-none">—</span>;
    if (row.format === 'currency') return <span className={row.color === 'blue' ? 'text-blue-700' : 'text-gray-900'}>{fmtNum(val)}</span>;
    if (row.format === 'pct') return <span className="text-gray-500">{val.toFixed(1)}%</span>;
    if (row.format === 'pct_delta') { const s = val>=0?'+':'', cl = val>=0?'text-green-600':'text-red-500'; return <span className={cl}>{s}{val.toFixed(1)}%</span>; }
    return <span>{fmtNum(val)}</span>;
  };

  const renderDayCell = (row: DRow, data: DayAgg | null) => {
    if (row.type === 'section') return null;
    const val = row.getValue?.(data) ?? null;
    if (val === null) return <span className="text-gray-300 select-none">—</span>;
    if (row.format === 'currency') return <span className={row.color === 'blue' ? 'text-blue-700' : 'text-gray-900'}>{fmtNum(val)}</span>;
    if (row.format === 'count')    return <span className="text-gray-700">{Math.round(val)}</span>;
    if (row.format === 'pct')      return <span className="text-gray-500">{val.toFixed(1)}%</span>;
    return <span>{fmtNum(val)}</span>;
  };

  const renderMonthValue = (row: MRow, m: MonthlyReportData | null, pm: MonthlyReportData | null) => {
    if (row.type === 'section') return null;
    const val = row.getValue?.(m, pm) ?? null;
    if (val === null) return <span className="text-gray-300 select-none">—</span>;
    if (row.format === 'currency') return <span className={row.color === 'blue' ? 'text-blue-700' : 'text-gray-900'}>{fmtNum(val)}</span>;
    if (row.format === 'pct')      return <span className="text-gray-500">{val.toFixed(1)}%</span>;
    if (row.format === 'count')    return <span className="text-gray-700">{Math.round(val)}</span>;
    if (row.format === 'pct_delta') {
      // A year-on-year move is read as a direction, not to a tenth of a percent.
      const s = val >= 0 ? '+' : '', cl = val >= 0 ? 'text-green-600' : 'text-red-500';
      return <span className={cl}>{s}{val.toFixed(0)}%</span>;
    }
    return <span>{fmtNum(val)}</span>;
  };

  /** One month, compared with the same month a year earlier. */
  const renderMonthCell = (row: MRow, y: number, mn: number) => {
    const key  = `${y}-${String(mn).padStart(2, '0')}`;
    const prev = `${y - 1}-${String(mn).padStart(2, '0')}`;
    return renderMonthValue(row, monthMapAll[key] ?? null, monthMapAll[prev] ?? null);
  };

  // ── Save booking / walk-in value ──────────────────────────────────────────
  const saveBooking = useCallback(async (date: string, shift: 'lunch' | 'dinner', field: 'bookings' | 'walk_ins', rawValue: string) => {
    if (!location) return;
    const val = parseInt(rawValue, 10);
    if (isNaN(val) || val < 0) { setEditingBookingCell(null); return; }
    const existing = bookingsData.find(b => b.booking_date === date && b.shift_type === shift);
    const record = {
      location_id:  location.id,
      booking_date: date,
      shift_type:   shift,
      bookings:     field === 'bookings' ? val : (existing?.bookings ?? 0),
      walk_ins:     field === 'walk_ins' ? val : (existing?.walk_ins ?? null),
    };
    await supabase.from('shift_bookings').upsert(record, { onConflict: 'location_id,booking_date,shift_type' });
    queryClient.invalidateQueries({ queryKey: ['shift-bookings', location.id, year, quarter] });
    setEditingBookingCell(null);
  }, [location, bookingsData, year, quarter, queryClient]);

  const saveDailyForecast = useCallback(async (
    date: string, shift: 'lunch' | 'dinner',
    field: 'est_guests' | 'spend_per_guest', rawValue: string,
  ) => {
    if (!location) return;
    const val = field === 'est_guests' ? parseInt(rawValue, 10) : parseFloat(rawValue);
    if (isNaN(val) || val < 0) { setEditingFcstCell(null); return; }
    const existing = dailyForecastsData.find(f => f.forecast_date === date && f.shift_type === shift);
    const record = {
      location_id:     location.id,
      forecast_date:   date,
      shift_type:      shift,
      est_guests:      field === 'est_guests'      ? val : (existing?.est_guests      ?? null),
      spend_per_guest: field === 'spend_per_guest' ? val : (existing?.spend_per_guest ?? null),
    };
    await supabase.from('daily_forecasts').upsert(record, { onConflict: 'location_id,forecast_date,shift_type' });
    queryClient.invalidateQueries({ queryKey: ['daily-forecasts', location.id, year, quarter] });
    setEditingFcstCell(null);
  }, [location, dailyForecastsData, year, quarter, queryClient]);

  const saveDayForecast = useCallback(async () => {
    if (!location || !activeDayKey || !dayFcstDraft) return;
    setSavingDayFcst(true);
    try {
      for (const shift of ['lunch', 'dinner'] as const) {
        const rawGuests = shift === 'lunch' ? dayFcstDraft.lunchGuests : dayFcstDraft.dinnerGuests;
        const rawSpend  = shift === 'lunch' ? dayFcstDraft.lunchSpend  : dayFcstDraft.dinnerSpend;
        const guests = parseInt(rawGuests, 10);
        const spend  = parseFloat(rawSpend);
        if (!isNaN(guests) && guests >= 0) {
          const record: Record<string, unknown> = {
            location_id: location.id, forecast_date: activeDayKey, shift_type: shift, est_guests: guests,
          };
          if (!isNaN(spend) && spend >= 0) record.spend_per_guest = spend;
          await supabase.from('daily_forecasts').upsert(record, { onConflict: 'location_id,forecast_date,shift_type' });
        }
      }
      queryClient.invalidateQueries({ queryKey: ['daily-forecasts', location.id, year, quarter] });
      setDayFcstDraft(null);
    } catch (e: any) { alert(`Save failed: ${e.message}`); }
    finally { setSavingDayFcst(false); }
  }, [location, activeDayKey, dayFcstDraft, year, quarter, queryClient]);

  const resetDayForecast = useCallback(async () => {
    if (!location || !activeDayKey) return;
    setResettingDayFcst(true);
    try {
      await supabase.from('daily_forecasts')
        .delete()
        .eq('location_id', location.id)
        .eq('forecast_date', activeDayKey);
      queryClient.invalidateQueries({ queryKey: ['daily-forecasts', location.id, year, quarter] });
      setConfirmResetDayFcst(false);
      setDayFcstDraft(null);
    } catch (e: any) { alert(`Reset failed: ${e.message}`); }
    finally { setResettingDayFcst(false); }
  }, [location, activeDayKey, year, quarter, queryClient]);

  // ── Shared controls UI ─────────────────────────────────────────────────────

  const today = new Date();
  const todayDay   = today.getDate();
  const todayMonth = today.getMonth() + 1;
  const todayYear  = today.getFullYear();

  const LABEL_W  = 220;
  const COL_W_WK = 76;
  const COL_W_MN = 72;
  const COL_W_D  = 68;

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <div className="h-full flex flex-col">
      {/* ── Page header ── */}
      <div className="flex items-start justify-between mb-3">
        <div>
          <h1 className="text-xl font-bold text-gray-900">{t('plReports.salesReports')}</h1>
          <p className="text-xs text-gray-500">Upload shift &amp; weekly Z-reports · view daily and weekly P&amp;L</p>
        </div>
        <div className="flex items-center gap-5 text-xs text-gray-500 pt-1">
          <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-blue-600 inline-block" />Reported</span>
          <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-gray-800 inline-block" />Calculated</span>
          <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-indigo-400 inline-block" /><em>Forecast</em></span>
        </div>
      </div>

      {/* ── Tab bar ── */}
      <div className="border-b border-gray-200 mb-5">
        <nav className="flex gap-6">
          {([
            ['upload', <Upload size={14} />,       'Upload'],
            ['daily',  <CalendarDays size={14} />, 'P&L'],
            ['forecast', <TrendingUp size={14} />, 'Forecast changes'],
            ['charts', <BarChart3 size={14} />, 'Chart'],
          ] as const).map(([t, icon, label]) => (
            <button key={t} onClick={() => setActiveTab(t)}
              className={`flex items-center gap-2 pb-3 text-sm font-semibold border-b-2 transition-colors ${
                activeTab === t ? 'border-[#1B5E20] text-[#1B5E20]' : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}
            >
              {icon}{label}
            </button>
          ))}
        </nav>
      </div>

      {/* ── Shared controls ── */}
      {activeTab === 'forecast' && <ForecastChanges locations={locations} />}
      {activeTab === 'charts' && <SalesCharts locations={locations} />}

      {activeTab === 'daily' && (
        <div className="mb-3 space-y-2">
          {/* Row 1: Location + Year + Quarter dropdowns */}
          <div className="flex items-center gap-3 flex-wrap">
            {/* Location */}
            <div className="flex items-center gap-1.5">
              <MapPin size={13} className="text-gray-400" />
              <select
                value={location?.id ?? ''}
                onChange={e => {
                  // Group is not in the locations list — it stands for all of them.
                  if (e.target.value === GROUP_ID) { setLocation({ id: GROUP_ID, name: 'Group' }); return; }
                  const l = locations.find(l => l.id === e.target.value);
                  if (l) setLocation(l);
                }}
                className="border border-gray-200 rounded-lg px-3 py-1.5 text-xs font-semibold text-gray-700 bg-white focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30 cursor-pointer"
              >
                <option value="" disabled>Select location</option>
                {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                <option value={GROUP_ID}>Group — all restaurants</option>
              </select>
            </div>
            {/* Year — the monthly table spans every year at once, so it has none */}
            {subTab !== 'monthly' && <select
              value={year}
              onChange={e => setYear(Number(e.target.value))}
              className="border border-gray-200 rounded-lg px-3 py-1.5 text-xs font-semibold text-gray-700 bg-white focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30 cursor-pointer"
            >
              {[2024, 2025, 2026, 2027, 2028].map(y => <option key={y} value={y}>{y}</option>)}
            </select>}
            {/* Quarter (only when on daily sub-tab) */}
            {subTab === 'daily' && (
              <select
                value={quarter}
                onChange={e => setQuarter(Number(e.target.value))}
                className="border border-gray-200 rounded-lg px-3 py-1.5 text-xs font-semibold text-gray-700 bg-white focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30 cursor-pointer"
              >
                <option value={1}>Q1 — Jan · Feb · Mar</option>
                <option value={2}>Q2 — Apr · May · Jun</option>
                <option value={3}>Q3 — Jul · Aug · Sep</option>
                <option value={4}>Q4 — Oct · Nov · Dec</option>
              </select>
            )}
          </div>
          {/* Row 2: Daily / Weekly / Monthly sub-tabs */}
          <div className="flex items-center gap-6 flex-wrap">
            <div className="flex items-center gap-1.5">
              {(['daily','weekly','monthly'] as const).map(st => (
                <button key={st} onClick={() => setSubTab(st)}
                  className={`px-4 py-1.5 rounded-lg text-xs font-bold border transition-colors capitalize ${
                    subTab === st ? 'bg-[#1B5E20] text-white border-[#1B5E20]' : 'bg-white text-gray-600 border-gray-200 hover:border-[#1B5E20] hover:text-[#1B5E20]'
                  }`}
                >{st.charAt(0).toUpperCase() + st.slice(1)}</button>
              ))}
            </div>
            {subTab === 'daily' && (
              <div className="flex items-center gap-1.5">
                {([
                  ['summary',   '1) Summary'],
                  ['orderbird', '2) Orderbird'],
                  ['wolt',      '3) Wolt'],
                  ['webshop',   '4) Webshop'],
                  ['lieferando', '5) Lieferando'],
                ] as const).filter(([key]) => !isGroup || key === 'summary').map(([key, label]) => (
                  <button key={key} onClick={() => setPlSection(key)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                      plSection === key
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-gray-600 border-gray-200 hover:border-slate-900 hover:text-slate-900'
                    }`}
                  >{label}</button>
                ))}
              </div>
            )}
            {subTab === 'daily' && (
              <div className="ml-auto flex items-center gap-2">
                <button onClick={() => { setShowClosuresPanel(p => !p); setShowForecastPanel(false); }}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                    showClosuresPanel
                      ? 'bg-red-700 text-white border-red-700'
                      : closureDays.length > 0
                        ? 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
                        : 'bg-white text-gray-500 border-gray-200 hover:border-gray-400'
                  }`}
                >
                  <Ban size={12} />
                  Closures{closureDays.length > 0 ? ` (${closureDays.length})` : ''}
                </button>
                <button onClick={() => { setShowForecastPanel(p => !p); setShowClosuresPanel(false); }}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                    showForecastPanel
                      ? 'bg-[#1B5E20] text-white border-[#1B5E20]'
                      : forecastSettings.length > 0
                        ? 'bg-green-50 text-[#1B5E20] border-green-200 hover:bg-green-100'
                        : 'bg-white text-gray-500 border-gray-200 hover:border-gray-400'
                  }`}
                >
                  <SlidersHorizontal size={12} />
                  Forecast{forecastSettings.length > 0 ? ' ✓' : ''}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          UPLOAD TAB
      ══════════════════════════════════════════════════════════════════ */}
      {activeTab === 'upload' && (
        <div>
          <OrderbirdSyncBar />

          {/* Report type toggle */}
          <div className="flex gap-3 mb-5">
            {([
              ['shift',    '⏱',  'Shift Report',    'Single shift Z-report (lunch or dinner)'],
              ['monthly',  '📅', 'Monthly Report',  'Full-month Z-report aggregate'],
              ['weekly',   '📋', 'Weekly Report',   'KW report covering a full week'],
              ['wolt',     '🛵', 'Wolt Report',     '5-day PDF set, or the purchases export (CSV)'],
              ['lieferando','🍕', 'Lieferando',      'Weekly statement PDF (TAKEAWAY_EXPORT)'],
              ['webshop',  '🛒', 'Webshop',         'Order export from our own webshop (CSV)'],
              ['opentable','📅', 'OpenTable',       'GuestCenter reservation export (CSV)'],
              ['gdpdu',    '🗄', 'Orderbird archive','GDPdU tax export (ZIP) — rebuilds historic shifts'],
              ['manual',   '✏️', 'Manual Entry',    'Type in shift figures directly — no CSV needed'],
            ] as const).map(([t, emoji, label, desc]) => (
              <button key={t} onClick={() => { setReportType(t); resetUpload(); }}
                className={`flex-1 py-3 px-4 rounded-xl border-2 text-left transition-colors ${
                  reportType === t ? 'border-[#1B5E20] bg-green-50' : 'border-gray-200 bg-white hover:border-gray-300'
                }`}
              >
                <div className={`text-sm font-bold ${reportType === t ? 'text-[#1B5E20]' : 'text-gray-700'}`}>{emoji} {label}</div>
                <div className="text-xs text-gray-400 mt-0.5">{desc}</div>
              </button>
            ))}
          </div>


          <div className="flex gap-6 items-start">
            {/* ── Left panel ── */}
            <div className="w-80 flex-shrink-0 space-y-4">

              {/* Location */}
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">Location</label>
                <div className="flex items-center gap-1.5">
                  <MapPin size={13} className="text-gray-400" />
                  <select
                    value={location?.id ?? ''}
                    onChange={e => { const l = locations.find(l => l.id === e.target.value); if (l) setLocation(l); }}
                    className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm font-medium text-gray-700 bg-white focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30 cursor-pointer"
                  >
                    <option value="" disabled>Select location</option>
                    {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </select>
                </div>
              </div>

              {/* Manual entry form */}
              {reportType === 'manual' && (
                <div className="space-y-3">
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider">Manual Shift Entry</label>

                  {/* Date + Shift type */}
                  <div className="flex gap-2">
                    <div className="flex-1">
                      <p className="text-[10px] text-gray-400 mb-1">Date</p>
                      <input type="date" value={manualForm.date} onChange={e => setMF('date', e.target.value)}
                        className="w-full text-sm border border-gray-200 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30" />
                    </div>
                    <div>
                      <p className="text-[10px] text-gray-400 mb-1">Shift</p>
                      <div className="flex rounded-lg border border-gray-200 overflow-hidden">
                        {(['lunch','dinner'] as const).map(t => (
                          <button key={t} onClick={() => setMF('shiftType', t)}
                            className={`px-3 py-1.5 text-xs font-bold transition-colors ${manualForm.shiftType === t ? (t === 'lunch' ? 'bg-amber-400 text-white' : 'bg-blue-600 text-white') : 'text-gray-400 hover:bg-gray-50'}`}>
                            {t === 'lunch' ? '☀️' : '🌙'}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Z-report number */}
                  <div>
                    <p className="text-[10px] text-gray-400 mb-1">Z-Report # (optional)</p>
                    <input type="text" value={manualForm.zNumber} onChange={e => setMF('zNumber', e.target.value)}
                      placeholder="e.g. 371"
                      className="w-full text-sm border border-gray-200 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30" />
                  </div>

                  {/* Numeric fields */}
                  {([
                    ['grossTotal',         'Gross Total'],
                    ['grossFood',          'Gross Food (7%)'],
                    ['grossDrinks',        'Gross Drinks (19%)'],
                    ['netTotal',           'Net Revenue'],
                    ['vatTotal',           'VAT'],
                    ['tips',               'Tips'],
                    ['inhouseTotal',       'In-house'],
                    ['takeawayTotal',      'Takeaway'],
                    ['cancellationsCount', 'Cancels (count)'],
                    ['cancellationsTotal', 'Cancels (value)'],
                  ] as const).reduce<React.ReactNode[]>((acc, [key, label], i, arr) => {
                    if (i % 2 === 0) {
                      const next = arr[i + 1];
                      acc.push(
                        <div key={key} className="grid grid-cols-2 gap-2">
                          <div>
                            <p className="text-[10px] text-gray-400 mb-1">{label}</p>
                            <input type="number" min="0" step="0.01"
                              value={manualForm[key]} onChange={e => setMF(key, e.target.value)}
                              className="w-full text-sm text-right border border-gray-200 rounded-lg px-2 py-1.5 tabular-nums focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30" />
                          </div>
                          {next && (
                            <div>
                              <p className="text-[10px] text-gray-400 mb-1">{next[1]}</p>
                              <input type="number" min="0" step={next[0] === 'cancellationsCount' ? '1' : '0.01'}
                                value={manualForm[next[0]]} onChange={e => setMF(next[0], e.target.value)}
                                className="w-full text-sm text-right border border-gray-200 rounded-lg px-2 py-1.5 tabular-nums focus:outline-none focus:ring-2 focus:ring-[#1B5E20]/30" />
                            </div>
                          )}
                        </div>
                      );
                    }
                    return acc;
                  }, [])}

                  <button
                    onClick={handleAddManual}
                    // A shift needs a date and a figure, but which figure is up to
                    // the entry: the P&L reads net sales, so a net-only entry is
                    // just as complete as a gross one.
                    disabled={!manualForm.date || (!manualForm.grossTotal && !manualForm.netTotal)}
                    className="w-full py-2 bg-[#1B5E20] text-white text-sm font-bold rounded-lg hover:bg-[#2E7D32] transition-colors disabled:opacity-40"
                  >
                    + Add to queue
                  </button>
                  {/* Without this the button just sits greyed out with no reason given. */}
                  {!manualForm.grossTotal && !manualForm.netTotal && (
                    <p className="text-[10px] text-gray-400 text-center -mt-1">
                      Enter a Gross Total or a Net Revenue to add this shift
                    </p>
                  )}

                  {/* Save All button — shown once there are queued entries */}
                  {shiftBatch.some(i => i.status === 'pending') && (
                    <button
                      onClick={handleImportShift}
                      disabled={!canImportShift || importing}
                      className={`mt-1 w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-bold transition-colors ${
                        canImportShift && !importing
                          ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                          : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                      }`}
                    >
                      {importing ? <Loader2 size={16} className="animate-spin" /> : <DatabaseZap size={16} />}
                      {importing ? 'Saving…' : !location ? 'Select a location first' : `Save ${shiftBatch.filter(i => i.status === 'pending').length} entr${shiftBatch.filter(i => i.status === 'pending').length === 1 ? 'y' : 'ies'}`}
                    </button>
                  )}
                </div>
              )}

              {/* Drop zone */}
              {reportType !== 'manual' && reportType !== 'wolt' && reportType !== 'lieferando' && reportType !== 'webshop' && reportType !== 'opentable' && reportType !== 'gdpdu' && <div>
                <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                  { `Orderbird Z-Report CSV — ${reportType === 'shift' ? 'Shift' : reportType === 'monthly' ? 'Monthly' : 'Weekly'}`}
                </label>
                <div
                  onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={handleDrop}
                  onClick={() => fileInputRef.current?.click()}
                  className={`relative border-2 border-dashed rounded-xl p-8 text-center transition-colors cursor-pointer ${
                    isDragging ? 'border-[#1B5E20] bg-green-50' :
                    (reportType === 'shift' ? shiftBatch.length > 0 : reportType === 'weekly' ? weeklyBatch.length > 0 : !!fileName) && !parseError ? 'border-green-400 bg-green-50' :
                    parseError ? 'border-red-300 bg-red-50' :
                    'border-gray-200 bg-white hover:border-gray-300'
                  }`}
                >
                  {(reportType === 'shift' ? shiftBatch.length > 0 : reportType === 'weekly' ? weeklyBatch.length > 0 : !!fileName) && !parseError
                    ? <FileCheck className="mx-auto mb-2 text-green-600" size={32} />
                    : <Upload    className="mx-auto mb-2 text-gray-400"   size={32} />}
                  <p className={`text-sm font-semibold mb-1 ${(reportType === 'shift' ? shiftBatch.length > 0 : reportType === 'weekly' ? weeklyBatch.length > 0 : !!fileName) && !parseError ? 'text-green-700' : 'text-gray-600'}`}>
                    {reportType === 'shift'
                      ? (shiftBatch.length > 0 ? `${shiftBatch.length} file${shiftBatch.length > 1 ? 's' : ''} queued` : 'Drop CSV files here')
                      : reportType === 'weekly'
                      ? (weeklyBatch.length > 0 ? `${weeklyBatch.length} file${weeklyBatch.length > 1 ? 's' : ''} queued` : 'Drop CSV files here')
                      : (fileName ?? 'Drop CSV here')}
                  </p>
                  <p className="text-xs text-gray-400 mb-3">
                    {monthlyResult ? `Z ${monthlyResult.fromZ}–${monthlyResult.toZ} · ${MONTHS[monthlyResult.month-1]} ${monthlyResult.year}` :
                     reportType === 'shift' && shiftBatch.length > 0
                       ? `${shiftBatch.filter(i => i.status === 'pending').length} pending · ${shiftBatch.filter(i => i.status === 'saved').length} saved`
                       : reportType === 'weekly' && weeklyBatch.length > 0
                       ? `${weeklyBatch.filter(i => i.status === 'pending').length} pending · ${weeklyBatch.filter(i => i.status === 'saved').length} saved`
                       : 'or click to browse'}
                  </p>
                  <input ref={fileInputRef} type="file"
                    accept=".csv,text/csv,text/plain"
                    className="hidden"
                    multiple={reportType === 'shift' || reportType === 'weekly'}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => { Array.from(e.target.files ?? []).forEach(f => processFile(f)); e.target.value = ''; }}
                  />
                  <span className="px-4 py-1.5 bg-white border border-gray-200 rounded-lg text-xs font-semibold text-gray-600 hover:bg-gray-50 transition-colors inline-block">
                    {reportType === 'shift'
                      ? (shiftBatch.length > 0 ? 'Add more files' : 'Browse files')
                      : reportType === 'weekly'
                      ? (weeklyBatch.length > 0 ? 'Add more files' : 'Browse files')
                      : (fileName ? 'Replace file' : 'Browse files')}
                  </span>
                </div>

                {parseError && (
                  <div className="mt-2 flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg">
                    <AlertCircle size={15} className="text-red-500 flex-shrink-0 mt-0.5" />
                    <p className="text-xs text-red-700">{parseError}</p>
                  </div>
                )}

                {/* Save button */}
                <button
                  onClick={
                    reportType === 'weekly'   ? handleImportWeekly   :
                    reportType === 'monthly'  ? handleImportMonthly  :
                    handleImportShift  // covers both 'shift' and 'manual'
                  }
                  disabled={
                    reportType === 'weekly'   ? !canImportWeekly   :
                    reportType === 'monthly'  ? !canImportMonthly  :
                    !canImportShift  // covers both 'shift' and 'manual'
                  }
                  className={`mt-3 w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-bold transition-colors ${
                    (reportType === 'weekly' ? canImportWeekly : reportType === 'monthly' ? canImportMonthly : canImportShift)
                      ? 'bg-[#1B5E20] text-white hover:bg-[#2E7D32]'
                      : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                  }`}
                >
                  {importing
                    ? <Loader2 size={16} className="animate-spin" />
                    : <DatabaseZap size={16} />}
                  {importing ? 'Saving…' :
                   !location ? 'Select a location first' :
                   reportType === 'weekly'
                     ? (() => {
                         const pending = weeklyBatch.filter(i => i.status === 'pending' && !i.result.error);
                         if (!canImportWeekly) return weeklyBatch.length > 0 ? 'No pending reports to save' : 'Drop CSV files above';
                         return `Save ${pending.length} weekly report${pending.length > 1 ? 's' : ''}`;
                       })()
                     : reportType === 'monthly'
                     ? (canImportMonthly ? `Save monthly report · ${MONTHS[monthlyResult!.month-1]} ${monthlyResult!.year} · ${fmt(monthlyResult!.grossTotal)}` : 'Drop a CSV file above')
                     : (() => {
                         const pending = shiftBatch.filter(i => i.status === 'pending' && !i.result.error);
                         if (!canImportShift) return shiftBatch.length > 0 ? 'No pending reports to save' : 'Drop a CSV file above';
                         const nLunch  = pending.filter(i => (i.manualOverride ?? i.detectedType) === 'lunch').length;
                         const nDinner = pending.filter(i => (i.manualOverride ?? i.detectedType) === 'dinner').length;
                         const parts   = [];
                         if (nLunch)  parts.push(`${nLunch} × ☀️ Lunch`);
                         if (nDinner) parts.push(`${nDinner} × 🌙 Dinner`);
                         return `Save ${parts.join(' · ')}`;
                       })()}
                </button>
              </div>}

              {/* ── Wolt: one or many five-day document sets ── */}
              {reportType === 'wolt' && (
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                    Wolt zips or PDFs
                  </label>
                  <div
                    onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={e => { e.preventDefault(); setIsDragging(false); handleWoltFiles(Array.from(e.dataTransfer.files)); }}
                    className={`border-2 border-dashed rounded-xl p-6 text-center transition-colors ${
                      isDragging ? 'border-[#1B5E20] bg-green-50'
                      : woltError ? 'border-red-300 bg-red-50'
                      : (woltSets.length > 0 || woltItemSummary) ? 'border-green-400 bg-green-50'
                      : 'border-gray-200 bg-white'
                    }`}
                  >
                    {woltParsing
                      ? <Loader2 size={26} className="mx-auto mb-2 animate-spin text-[#1B5E20]" />
                      : <Upload size={26} className={`mx-auto mb-2 ${woltSets.length > 0 ? 'text-[#1B5E20]' : 'text-gray-300'}`} />}
                    <p className={`text-sm font-semibold mb-1 ${woltSets.length > 0 || woltItemSummary ? 'text-green-700' : 'text-gray-600'}`}>
                      {woltParsing && woltProgress
                        ? `Reading ${woltProgress.done} of ${woltProgress.total}…`
                        : woltParsing
                          ? 'Reading the export…'
                        : woltItemSummary
                          ? `${woltItemSummary.orders} orders · ${woltItemSummary.lines} item lines read`
                        : woltSets.length > 0
                          ? `${woltSets.length} period${woltSets.length === 1 ? '' : 's'} read`
                          : 'Drop the Wolt files here'}
                    </p>
                    <p className="text-xs text-gray-400 mb-3">
                      A whole folder at once, the PDFs of a single period, or the purchases CSV
                    </p>
                    <input type="file" accept=".pdf,.zip,.csv,application/pdf,application/zip,text/csv" multiple id="wolt-file-input" className="hidden"
                      onChange={e => { handleWoltFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
                    <label htmlFor="wolt-file-input"
                      className="inline-block px-4 py-2 bg-white border border-gray-200 rounded-lg text-xs font-semibold text-gray-600 hover:bg-gray-50 cursor-pointer">
                      Browse files
                    </label>
                  </div>

                  {woltError && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg">
                      <AlertCircle size={15} className="text-red-500 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-red-700">{woltError}</p>
                    </div>
                  )}

                  {woltSaved !== null && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-green-50 border border-green-200 rounded-lg">
                      <FileCheck size={15} className="text-green-600 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-green-800">
                        {woltSaved} period{woltSaved === 1 ? '' : 's'} saved.
                      </p>
                    </div>
                  )}

                  {woltItemsSaved !== null && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-green-50 border border-green-200 rounded-lg">
                      <FileCheck size={15} className="text-green-600 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-green-800">{woltItemsSaved} item lines saved.</p>
                    </div>
                  )}

                  {woltItemRows.length > 0 && (
                    <button
                      onClick={handleImportWoltItems}
                      disabled={importing}
                      className={`mt-3 w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-bold transition-colors ${
                        importing ? 'bg-gray-100 text-gray-400 cursor-not-allowed' : 'bg-[#1B5E20] text-white hover:bg-[#2E7D32]'
                      }`}
                    >
                      {importing ? <Loader2 size={16} className="animate-spin" /> : <DatabaseZap size={16} />}
                      {importing ? 'Saving…' : `Save ${woltItemRows.length} item lines`}
                    </button>
                  )}

                  <button
                    onClick={handleImportWolt}
                    disabled={woltImportable.length === 0 || importing}
                    className={`mt-3 w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-bold transition-colors ${
                      woltImportable.length > 0 && !importing
                        ? 'bg-[#1B5E20] text-white hover:bg-[#2E7D32]'
                        : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                    } ${woltItemRows.length > 0 ? 'hidden' : ''}`}
                  >
                    {importing ? <Loader2 size={16} className="animate-spin" /> : <DatabaseZap size={16} />}
                    {importing                     ? 'Saving…'
                      : woltImportable.length === 0 ? 'Drop the Wolt files above'
                      : `Save ${woltImportable.length} period${woltImportable.length === 1 ? '' : 's'}`}
                  </button>
                </div>
              )}

              {/* ── Lieferando: the weekly statement ── */}
              {reportType === 'lieferando' && (
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                    Lieferando statements (PDF)
                  </label>
                  <div
                    onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={e => { e.preventDefault(); setIsDragging(false); void parseLieferandoFiles(Array.from(e.dataTransfer.files)); }}
                    className={`border-2 border-dashed rounded-xl p-6 text-center transition-colors ${
                      isDragging ? 'border-[#1B5E20] bg-green-50'
                      : lfError ? 'border-red-300 bg-red-50'
                      : lfSets.length > 0 ? 'border-green-400 bg-green-50'
                      : 'border-gray-200 bg-white'
                    }`}
                  >
                    {lfParsing
                      ? <Loader2 size={26} className="mx-auto mb-2 animate-spin text-[#1B5E20]" />
                      : <Upload size={26} className={`mx-auto mb-2 ${lfSets.length > 0 ? 'text-[#1B5E20]' : 'text-gray-300'}`} />}
                    <p className={`text-sm font-semibold mb-1 ${lfSets.length > 0 ? 'text-green-700' : 'text-gray-600'}`}>
                      {lfParsing ? 'Reading the statements…'
                        : lfSets.length > 0 ? `${lfSets.length} week${lfSets.length === 1 ? '' : 's'} read`
                        : 'Drop the Lieferando statements here'}
                    </p>
                    <p className="text-xs text-gray-400 mb-3">
                      One PDF per week — the TAKEAWAY_EXPORT file, as many at once as you like
                    </p>
                    <input type="file" accept=".pdf,.zip,application/pdf,application/zip" multiple id="lieferando-file-input" className="hidden"
                      onChange={e => { void parseLieferandoFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
                    <label htmlFor="lieferando-file-input"
                      className="inline-block px-4 py-2 bg-white border border-gray-200 rounded-lg text-xs font-semibold text-gray-600 hover:bg-gray-50 cursor-pointer">
                      Browse files
                    </label>
                  </div>

                  {lfError && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg">
                      <AlertCircle size={15} className="text-red-500 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-red-700">{lfError}</p>
                    </div>
                  )}
                  {lfSaved !== null && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-green-50 border border-green-200 rounded-lg">
                      <FileCheck size={15} className="text-green-600 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-green-800">{lfSaved} week{lfSaved === 1 ? '' : 's'} saved.</p>
                    </div>
                  )}

                  <button
                    onClick={handleImportLieferando}
                    disabled={lfImportable.length === 0 || importing}
                    className={`mt-3 w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-bold transition-colors ${
                      lfImportable.length > 0 && !importing
                        ? 'bg-[#1B5E20] text-white hover:bg-[#2E7D32]'
                        : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                    }`}
                  >
                    {importing ? <Loader2 size={16} className="animate-spin" /> : <DatabaseZap size={16} />}
                    {importing ? 'Saving…'
                      : lfImportable.length === 0 ? 'Drop the Lieferando statements above'
                      : `Save ${lfImportable.length} week${lfImportable.length === 1 ? '' : 's'}`}
                  </button>
                </div>
              )}

              {/* ── Webshop: the order export ── */}
              {reportType === 'webshop' && (
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                    Webshop export (CSV)
                  </label>
                  <div
                    onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={e => { e.preventDefault(); setIsDragging(false); handleWebshopFiles(Array.from(e.dataTransfer.files)); }}
                    className={`border-2 border-dashed rounded-xl p-6 text-center transition-colors ${
                      isDragging ? 'border-[#1B5E20] bg-green-50'
                      : webshopError ? 'border-red-300 bg-red-50'
                      : webshopSummary ? 'border-green-400 bg-green-50'
                      : 'border-gray-200 bg-white'
                    }`}
                  >
                    {webshopParsing
                      ? <Loader2 size={26} className="mx-auto mb-2 animate-spin text-[#1B5E20]" />
                      : <Upload size={26} className={`mx-auto mb-2 ${webshopSummary ? 'text-[#1B5E20]' : 'text-gray-300'}`} />}
                    <p className={`text-sm font-semibold mb-1 ${webshopSummary ? 'text-green-700' : 'text-gray-600'}`}>
                      {webshopParsing ? 'Reading the export…'
                        : webshopSummary ? `${webshopSummary.total} orders read`
                        : 'Drop the webshop CSV here'}
                    </p>
                    <p className="text-xs text-gray-400 mb-3">The full order export — re-importing updates what is there</p>
                    <input type="file" accept=".csv,text/csv" id="webshop-file-input" className="hidden"
                      onChange={e => { handleWebshopFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
                    <label htmlFor="webshop-file-input"
                      className="inline-block px-4 py-2 bg-white border border-gray-200 rounded-lg text-xs font-semibold text-gray-600 hover:bg-gray-50 cursor-pointer">
                      Browse files
                    </label>
                  </div>

                  {webshopError && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg">
                      <AlertCircle size={15} className="text-red-500 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-red-700">{webshopError}</p>
                    </div>
                  )}

                  {webshopSaved !== null && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-green-50 border border-green-200 rounded-lg">
                      <FileCheck size={15} className="text-green-600 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-green-800">{webshopSaved} orders saved.</p>
                    </div>
                  )}

                  <button
                    onClick={handleImportWebshop}
                    disabled={webshopRows.length === 0 || importing}
                    className={`mt-3 w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-bold transition-colors ${
                      webshopRows.length > 0 && !importing
                        ? 'bg-[#1B5E20] text-white hover:bg-[#2E7D32]'
                        : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                    }`}
                  >
                    {importing ? <Loader2 size={16} className="animate-spin" /> : <DatabaseZap size={16} />}
                    {importing                 ? 'Saving…'
                      : webshopRows.length === 0 ? 'Drop the export above'
                      : `Save ${webshopRows.length} orders`}
                  </button>
                </div>
              )}

              {reportType === 'gdpdu' && (
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                    Orderbird GDPdU archive (ZIP)
                  </label>
                  <div
                    onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={e => { e.preventDefault(); setIsDragging(false); handleGdpduFiles(Array.from(e.dataTransfer.files), location?.id); }}
                    className={`border-2 border-dashed rounded-xl p-6 text-center transition-colors ${
                      isDragging ? 'border-[#1B5E20] bg-green-50'
                      : gdError ? 'border-red-300 bg-red-50'
                      : gdSummary ? 'border-green-400 bg-green-50'
                      : 'border-gray-200 bg-white'
                    }`}
                  >
                    {gdParsing
                      ? <Loader2 size={26} className="mx-auto mb-2 animate-spin text-[#1B5E20]" />
                      : <Upload size={26} className={`mx-auto mb-2 ${gdSummary ? 'text-[#1B5E20]' : 'text-gray-300'}`} />}
                    <p className={`text-sm font-semibold mb-1 ${gdSummary ? 'text-green-700' : 'text-gray-600'}`}>
                      {gdParsing ? 'Reading the archive…'
                        : gdSummary ? `${gdSummary.invoices.toLocaleString('de-DE')} bills → ${gdSummary.shifts} shifts`
                        : 'Drop the GDPdU ZIP here'}
                    </p>
                    <p className="text-xs text-gray-400 mb-3">
                      Filed against <span className="font-semibold text-gray-500">{location?.name ?? 'no location yet'}</span> · the archive does not name a restaurant
                    </p>
                    <input type="file" accept=".zip,application/zip" id="gdpdu-file-input" className="hidden"
                      onChange={e => { handleGdpduFiles(Array.from(e.target.files ?? []), location?.id); e.target.value = ''; }} />
                    <label htmlFor="gdpdu-file-input"
                      className="inline-block px-4 py-2 bg-white border border-gray-200 rounded-lg text-xs font-semibold text-gray-600 hover:bg-gray-50 cursor-pointer">
                      Browse files
                    </label>
                  </div>

                  {gdSummary && (
                    <>
                      <div className="mt-2 grid grid-cols-4 gap-2">
                        {[
                          { label: 'Days',      value: String(gdSummary.days),                    tone: 'text-gray-800'  },
                          { label: 'Gross',     value: fmt(gdSummary.grossTotal),                 tone: 'text-[#1B5E20]' },
                          { label: 'Net',       value: fmt(gdSummary.netTotal),                   tone: 'text-blue-700'  },
                          { label: 'Tips',      value: fmt(gdSummary.tips),                       tone: 'text-purple-700'},
                        ].map(x => (
                          <div key={x.label} className="bg-white border border-gray-100 rounded-lg p-2 shadow-sm">
                            <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider mb-0.5">{x.label}</p>
                            <p className={`text-sm font-bold tabular-nums ${x.tone}`}>{x.value}</p>
                          </div>
                        ))}
                      </div>
                      <p className="mt-1.5 text-xs text-gray-400 text-center">
                        {fmtDate(gdSummary.firstDate)} – {fmtDate(gdSummary.lastDate)} · food {fmt(gdSummary.grossFood)} · drinks {fmt(gdSummary.grossBeverages)}
                      </p>

                      {gdSummary.inconsistentInvoices === 0 ? (
                        <p className="mt-2 text-xs text-green-700 text-center">
                          ✓ every bill reconciles — net + VAT = gross on all {gdSummary.invoices.toLocaleString('de-DE')}
                        </p>
                      ) : (
                        <p className="mt-2 text-xs text-red-600 text-center">
                          {gdSummary.inconsistentInvoices} bills do not reconcile — check before saving
                        </p>
                      )}

                      {gdSummary.spansVatChange && (
                        <div className="mt-2 flex items-start gap-2 p-3 bg-blue-50 border border-blue-200 rounded-lg">
                          <Info size={15} className="text-blue-500 flex-shrink-0 mt-0.5" />
                          <p className="text-xs text-blue-800">
                            This period spans the 01.01.2026 VAT change, so the same dish appears at 19% before
                            and 7% after. Food and drinks are split on the menu category instead of the VAT rate,
                            which keeps the split comparable across the whole archive.
                          </p>
                        </div>
                      )}

                      {gdSummary.unsplitShifts > 0 && (
                        <p className="mt-2 text-xs text-amber-600 text-center">
                          {gdSummary.unsplitShifts} shift{gdSummary.unsplitShifts === 1 ? '' : 's'} hold bills with no menu lines
                          (a voucher, or a flat event charge), so their food/drinks split is left empty
                        </p>
                      )}

                      {gdExisting && gdExisting.shifts > 0 && (
                        <div className="mt-2 flex items-start gap-2 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                          <AlertCircle size={15} className="text-amber-500 flex-shrink-0 mt-0.5" />
                          <p className="text-xs text-amber-800">
                            <span className="font-bold">{gdExisting.shifts} existing shifts across {gdExisting.days} days</span> at
                            {' '}{location?.name} fall inside this period. Saving deletes them and replaces them with
                            what the archive says — including any duplicated Z-report.
                          </p>
                        </div>
                      )}
                    </>
                  )}

                  {gdError && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg">
                      <AlertCircle size={15} className="text-red-500 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-red-700">{gdError}</p>
                    </div>
                  )}

                  {gdSaved !== null && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-green-50 border border-green-200 rounded-lg">
                      <FileCheck size={15} className="text-green-600 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-green-800">{gdSaved} shifts saved.</p>
                    </div>
                  )}

                  <button
                    onClick={handleImportGdpdu}
                    disabled={gdShifts.length === 0 || importing}
                    className={`mt-3 w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-bold transition-colors ${
                      gdShifts.length > 0 && !importing
                        ? 'bg-[#1B5E20] text-white hover:bg-[#2E7D32]'
                        : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                    }`}
                  >
                    {importing ? <Loader2 size={16} className="animate-spin" /> : <DatabaseZap size={16} />}
                    {importing              ? 'Saving…'
                      : gdShifts.length === 0 ? 'Drop the archive above'
                      : `Replace ${gdSummary?.days ?? 0} days with ${gdShifts.length} shifts`}
                  </button>

                  <p className="mt-3 text-xs text-gray-400 text-center leading-relaxed">
                    Export from MY orderbird → Reports → GDPdU / DSFinV-K export
                  </p>
                </div>
              )}

              {reportType === 'opentable' && (
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                    OpenTable export (CSV)
                  </label>
                  <div
                    onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={e => { e.preventDefault(); setIsDragging(false); handleOpenTableFiles(Array.from(e.dataTransfer.files), location?.id); }}
                    className={`border-2 border-dashed rounded-xl p-6 text-center transition-colors ${
                      isDragging ? 'border-[#1B5E20] bg-green-50'
                      : otError ? 'border-red-300 bg-red-50'
                      : otSummary ? 'border-green-400 bg-green-50'
                      : 'border-gray-200 bg-white'
                    }`}
                  >
                    <Upload size={26} className={`mx-auto mb-2 ${otSummary ? 'text-[#1B5E20]' : 'text-gray-300'}`} />
                    <p className={`text-sm font-semibold mb-1 ${otSummary ? 'text-green-700' : 'text-gray-600'}`}>
                      {otSummary ? `${otSummary.total} reservations read` : 'Drop the GuestCenter CSV here'}
                    </p>
                    <p className="text-xs text-gray-400 mb-3">
                      {/* The export names no restaurant, so this has to be said plainly. */}
                      Filed against <span className="font-semibold text-gray-500">{location?.name ?? 'no location yet'}</span> · re-importing updates what is there
                    </p>
                    <input type="file" accept=".csv,text/csv" id="opentable-file-input" className="hidden"
                      onChange={e => { handleOpenTableFiles(Array.from(e.target.files ?? []), location?.id); e.target.value = ''; }} />
                    <label htmlFor="opentable-file-input"
                      className="inline-block px-4 py-2 bg-white border border-gray-200 rounded-lg text-xs font-semibold text-gray-600 hover:bg-gray-50 cursor-pointer">
                      Browse files
                    </label>
                  </div>

                  {otSummary && (
                    <div className="mt-2 grid grid-cols-4 gap-2">
                      {[
                        { label: 'Counted',       value: String(otSummary.counted),      tone: 'text-gray-800'  },
                        { label: 'Cancelled',     value: String(otSummary.cancelled),    tone: 'text-gray-400'  },
                        { label: '☀️ Lunch covers',  value: String(otSummary.lunchCovers),  tone: 'text-amber-700' },
                        { label: '🌙 Dinner covers', value: String(otSummary.dinnerCovers), tone: 'text-blue-700'  },
                      ].map(x => (
                        <div key={x.label} className="bg-white border border-gray-100 rounded-lg p-2 shadow-sm">
                          <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider mb-0.5">{x.label}</p>
                          <p className={`text-base font-bold tabular-nums ${x.tone}`}>{x.value}</p>
                        </div>
                      ))}
                    </div>
                  )}
                  {otSummary && (
                    <p className="mt-1.5 text-xs text-gray-400 text-center">
                      {fmtDate(otSummary.firstDate)} – {fmtDate(otSummary.lastDate)} · only dinner reaches the P&L for now
                    </p>
                  )}

                  {otError && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg">
                      <AlertCircle size={15} className="text-red-500 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-red-700">{otError}</p>
                    </div>
                  )}

                  {otSaved !== null && (
                    <div className="mt-2 flex items-start gap-2 p-3 bg-green-50 border border-green-200 rounded-lg">
                      <FileCheck size={15} className="text-green-600 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-green-800">{otSaved} reservations saved.</p>
                    </div>
                  )}

                  <button
                    onClick={handleImportOpenTable}
                    disabled={otRows.length === 0 || importing}
                    className={`mt-3 w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-bold transition-colors ${
                      otRows.length > 0 && !importing
                        ? 'bg-[#1B5E20] text-white hover:bg-[#2E7D32]'
                        : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                    }`}
                  >
                    {importing ? <Loader2 size={16} className="animate-spin" /> : <DatabaseZap size={16} />}
                    {importing            ? 'Saving…'
                      : otRows.length === 0 ? 'Drop the export above'
                      : `Save ${otRows.length} reservations`}
                  </button>

                  <p className="mt-3 text-xs text-gray-400 text-center leading-relaxed">
                    Export from OpenTable → GuestCenter → Reporting → Reservations → Export CSV
                  </p>
                </div>
              )}

              {/* ── Weekly batch list ── */}
              {reportType === 'weekly' && weeklyBatch.length > 0 && (
                <div>
                  <p className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-2">Queued weeks</p>
                  <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
                    {weeklyBatch.map((item, idx) => {
                      const s    = item.result.summary;
                      const warn = weeklyWarnings[idx];
                      const statusIcon  = item.status === 'saved' ? '✓' : item.status === 'error' ? '✗' : item.status === 'saving' ? '…' : warn ? '⚠' : '○';
                      const statusColor = item.status === 'saved' ? 'text-green-600' : item.status === 'error' ? 'text-red-500' : item.status === 'saving' ? 'text-blue-500' : warn?.kind === 'batch' ? 'text-red-500' : warn?.kind === 'db' ? 'text-amber-500' : 'text-gray-400';
                      return (
                        <div key={idx} className={`bg-white border rounded-lg px-3 py-2 flex items-center gap-2 shadow-sm ${warn?.kind === 'batch' ? 'border-red-200' : warn?.kind === 'db' ? 'border-amber-200' : 'border-gray-100'}`}>
                          <span className={`text-sm font-bold flex-shrink-0 w-4 text-center ${statusColor}`}>{statusIcon}</span>
                          <div className="flex-1 min-w-0">
                            <p className="text-xs font-semibold text-gray-800 truncate">
                              {s ? `${fmtDate(s.weekStart)} – ${fmtDate(s.weekEnd)}` : item.fileName}
                            </p>
                            <p className="text-xs text-gray-400">
                              {s ? `Gross ${fmt(s.grossTotal)} · Net ${fmt(s.netTotal)}` : item.result.error ?? ''}
                            </p>
                            {warn && <p className={`text-xs truncate ${warn.kind === 'batch' ? 'text-red-500' : 'text-amber-600'}`}>{warn.msg}</p>}
                            {item.status === 'error' && item.errorMsg && (
                              <p className="text-xs text-red-500 truncate">{item.errorMsg}</p>
                            )}
                          </div>
                          {item.status === 'pending' && (
                            <button
                              onClick={() => setWeeklyBatch(prev => prev.filter((_, i) => i !== idx))}
                              className="flex-shrink-0 text-gray-300 hover:text-red-400 text-xs font-bold transition-colors"
                              title="Remove">✕</button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* ── Shift batch list (also shown for manual entries) ── */}
              {(reportType === 'shift' || reportType === 'manual') && shiftBatch.length > 0 && (
                <div>
                  <p className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-2">
                    Queued shifts
                  </p>
                  <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
                    {shiftBatch.map((item, idx) => {
                      const effectiveType = item.manualOverride ?? item.detectedType;
                      const isLunch = effectiveType === 'lunch';
                      const isOverridden = !!item.manualOverride;
                      const warn = shiftWarnings[idx];
                      const confDots =
                        item.confidence === 'high'   ? '●●●' :
                        item.confidence === 'medium' ? '●●○' : '●○○';
                      const statusIcon =
                        item.status === 'saved'  ? '✓' :
                        item.status === 'error'  ? '✗' :
                        item.status === 'saving' ? '…' :
                        warn                     ? '⚠' : '○';
                      const statusColor =
                        item.status === 'saved'  ? 'text-green-600' :
                        item.status === 'error'  ? 'text-red-500'   :
                        item.status === 'saving' ? 'text-blue-500'  :
                        warn?.kind === 'batch'   ? 'text-red-500'   :
                        warn?.kind === 'db'      ? 'text-amber-500' : 'text-gray-400';
                      return (
                        <div key={idx} className={`bg-white border rounded-lg px-3 py-2 flex items-center gap-2 shadow-sm ${warn?.kind === 'batch' ? 'border-red-200' : warn?.kind === 'db' ? 'border-amber-200' : 'border-gray-100'}`}>
                          <span className={`text-sm font-bold flex-shrink-0 w-4 text-center ${statusColor}`}>{statusIcon}</span>
                          <div className="flex-1 min-w-0">
                            {item.status === 'pending' ? (
                              <div className="flex items-center gap-1">
                                <input
                                  type="date"
                                  value={item.dateOverride ?? item.result.date}
                                  onChange={e => setShiftBatch(prev => prev.map((it, i) =>
                                    i !== idx ? it : { ...it, dateOverride: e.target.value }
                                  ))}
                                  className={`text-xs font-semibold border rounded px-1.5 py-0.5 focus:outline-none focus:ring-1 focus:ring-indigo-400 ${item.dateOverride ? 'border-indigo-300 text-indigo-700 bg-indigo-50' : 'border-transparent text-gray-800 bg-transparent hover:border-gray-200'}`}
                                />
                                {item.dateOverride && (
                                  <button
                                    onClick={() => setShiftBatch(prev => prev.map((it, i) =>
                                      i !== idx ? it : { ...it, dateOverride: undefined }
                                    ))}
                                    className="text-[10px] text-indigo-400 hover:text-indigo-600"
                                    title="Reset to parsed date"
                                  >↩</button>
                                )}
                              </div>
                            ) : (
                              <p className="text-xs font-semibold text-gray-800 truncate">
                                {fmtDate(item.dateOverride ?? item.result.date)}
                              </p>
                            )}
                            <p className="text-xs text-gray-400">
                              Z-{item.result.zReportNumber || '?'} · {fmt(item.result.grossTotal)}
                            </p>
                            {warn && <p className={`text-xs truncate ${warn.kind === 'batch' ? 'text-red-500' : 'text-amber-600'}`}>{warn.msg}</p>}
                            {item.status === 'error' && item.errorMsg && (
                              <p className="text-xs text-red-500 truncate">{item.errorMsg}</p>
                            )}
                          </div>
                          {/* Shift type toggle */}
                          {item.status === 'pending' && (
                            <div className="flex-shrink-0 flex flex-col items-center gap-0.5">
                              <button
                                title={`${isOverridden ? 'Manually overridden' : `Auto-detected (${item.confidence} confidence)`} — click to switch`}
                                onClick={() => setShiftBatch(prev => prev.map((it, i) =>
                                  i !== idx ? it : { ...it, manualOverride: effectiveType === 'lunch' ? 'dinner' : 'lunch' }
                                ))}
                                className={`flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-bold border-2 transition-all hover:scale-105 active:scale-95 ${
                                  isLunch
                                    ? 'bg-amber-50 text-amber-700 border-amber-300 hover:bg-amber-100'
                                    : 'bg-blue-50 text-blue-800 border-blue-300 hover:bg-blue-100'
                                } ${isOverridden ? 'ring-2 ring-offset-1 ring-indigo-400' : ''}`}
                              >
                                <span>{isLunch ? '☀️' : '🌙'}</span>
                                <span>{isLunch ? 'Lunch' : 'Dinner'}</span>
                              </button>
                              <span className="text-[9px] text-gray-400 leading-none">
                                {isOverridden ? '✎ changed' : `auto · ${confDots}`}
                              </span>
                            </div>
                          )}
                          {item.status === 'saved' && (
                            <span className={`flex-shrink-0 text-xs font-semibold px-2 py-1 rounded-lg border ${
                              isLunch ? 'bg-amber-50 text-amber-600 border-amber-200' : 'bg-blue-50 text-blue-700 border-blue-200'
                            }`}>{isLunch ? '☀️ Lunch' : '🌙 Dinner'}</span>
                          )}
                          {item.status === 'pending' && (
                            <button
                              onClick={() => setShiftBatch(prev => prev.filter((_, i) => i !== idx))}
                              className="flex-shrink-0 text-gray-300 hover:text-red-400 text-xs font-bold transition-colors ml-0.5"
                              title="Remove"
                            >✕</button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <p className="text-xs text-gray-400 text-center leading-relaxed">
                Export from MY orderbird → Reports → Z-Report → Export CSV
              </p>
            </div>

            {/* ── Right panel ── */}
            <div className="flex-1 min-w-0 space-y-5">

              {/* Weekly: category bars + product table */}
              {reportType === 'weekly' && weeklyResult?.summary && (
                <>
                  {/* Revenue splits */}
                  <div className="grid grid-cols-2 gap-4">
                    {weeklyResult.summary.grossTotal > 0 && (
                      <div className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm">
                        <p className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-3">Gross Revenue Split</p>
                        {[
                          { label:'Food (7% VAT)',    value:weeklyResult.summary.grossFood,   color:'#2E7D32' },
                          { label:'Drinks (19% VAT)', value:weeklyResult.summary.grossDrinks, color:'#1565C0' },
                        ].map(row => {
                          const p = weeklyResult.summary!.grossTotal > 0 ? (row.value / weeklyResult.summary!.grossTotal) * 100 : 0;
                          return (
                            <div key={row.label} className="mb-2 last:mb-0">
                              <div className="flex justify-between text-xs mb-1"><span className="text-gray-700 font-medium">{row.label}</span><span className="text-gray-500">{fmt(row.value)} · {p.toFixed(1)}%</span></div>
                              <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden"><div className="h-full rounded-full" style={{ width:`${p}%`, backgroundColor:row.color }} /></div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {(weeklyResult.summary.inhouseTotal > 0 || weeklyResult.summary.takeawayTotal > 0) && (
                      <div className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm">
                        <p className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-3">In-house vs Takeaway</p>
                        {[
                          { label:'In-house',  value:weeklyResult.summary.inhouseTotal,  color:'#2E7D32' },
                          { label:'Takeaway',  value:weeklyResult.summary.takeawayTotal, color:'#E65100' },
                        ].map(row => {
                          const p = weeklyResult.summary!.grossTotal > 0 ? (row.value / weeklyResult.summary!.grossTotal) * 100 : 0;
                          return (
                            <div key={row.label} className="mb-2 last:mb-0">
                              <div className="flex justify-between text-xs mb-1"><span className="text-gray-700 font-medium">{row.label}</span><span className="text-gray-500">{fmt(row.value)} · {p.toFixed(1)}%</span></div>
                              <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden"><div className="h-full rounded-full" style={{ width:`${p}%`, backgroundColor:row.color }} /></div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Categories */}
                  {topCats.length > 0 && (
                    <div className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm">
                      <p className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-3">Revenue by Category</p>
                      <div className="space-y-2">
                        {topCats.map(([cat, rev]) => {
                          const p = weeklyResult.summary!.grossTotal > 0 ? (rev / weeklyResult.summary!.grossTotal) * 100 : 0;
                          return (
                            <div key={cat}>
                              <div className="flex justify-between text-xs mb-1"><span className="text-gray-700 font-medium">{cat}</span><span className="text-gray-500">{fmt(rev)} · {p.toFixed(1)}%</span></div>
                              <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden"><div className="h-full bg-[#2E7D32] rounded-full" style={{ width:`${p}%` }} /></div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Products table */}
                  {weeklyResult.rows.length > 0 && (
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <p className="text-xs font-bold text-gray-400 uppercase tracking-wider">All Products</p>
                        <p className="text-xs text-gray-400">{weeklyResult.rows.length} products · page {weeklyPage+1} of {Math.ceil(weeklyResult.rows.length/PAGE_SIZE)}</p>
                      </div>
                      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden shadow-sm">
                        <div className="overflow-x-auto scrollbar-always">
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="bg-gray-50 border-b border-gray-200">
                                {['#','Product','Qty','Unit €','Revenue','In-house','Takeaway','% Share'].map(h => (
                                  <th key={h} className={`px-3 py-2.5 font-semibold text-gray-500 uppercase tracking-wide ${h==='#'||h==='Product' ? 'text-left' : 'text-right'}`}>{h}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-100">
                              {weeklyResult.rows.slice(weeklyPage*PAGE_SIZE, (weeklyPage+1)*PAGE_SIZE).map((r, i) => {
                                const rank = weeklyPage*PAGE_SIZE + i + 1;
                                const p    = weeklyResult.summary!.grossTotal > 0 ? (r.total_price/weeklyResult.summary!.grossTotal)*100 : 0;
                                return (
                                  <tr key={i} className="hover:bg-gray-50">
                                    <td className="px-3 py-2 text-gray-400 tabular-nums">{rank}</td>
                                    <td className="px-3 py-2 text-gray-900 font-medium max-w-[220px] truncate">{r.item_name}</td>
                                    <td className="px-3 py-2 text-right text-gray-600 tabular-nums">{r.quantity.toLocaleString('de-DE')}</td>
                                    <td className="px-3 py-2 text-right text-gray-500 tabular-nums">{r.unit_price>0?fmt(r.unit_price):'—'}</td>
                                    <td className="px-3 py-2 text-right font-semibold text-gray-900 tabular-nums">{fmt(r.total_price)}</td>
                                    <td className="px-3 py-2 text-right text-gray-500 tabular-nums">{r.inhouse_revenue>0?fmt(r.inhouse_revenue):'—'}</td>
                                    <td className="px-3 py-2 text-right text-gray-500 tabular-nums">{r.takeaway_revenue>0?fmt(r.takeaway_revenue):'—'}</td>
                                    <td className="px-3 py-2 text-right text-gray-400 tabular-nums">{p.toFixed(1)}%</td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        <div className="flex items-center justify-between px-4 py-2.5 border-t border-gray-100 bg-gray-50">
                          <button onClick={() => setWeeklyPage(p => Math.max(0, p-1))} disabled={weeklyPage===0} className="flex items-center gap-1 text-xs font-semibold text-gray-500 hover:text-gray-700 disabled:opacity-30 disabled:cursor-not-allowed"><ChevronLeft size={14} /> Prev</button>
                          <span className="text-xs text-gray-400">{weeklyPage*PAGE_SIZE+1}–{Math.min((weeklyPage+1)*PAGE_SIZE, weeklyResult.rows.length)} of {weeklyResult.rows.length}</span>
                          <button onClick={() => setWeeklyPage(p => Math.min(Math.ceil(weeklyResult.rows.length/PAGE_SIZE)-1, p+1))} disabled={weeklyPage>=Math.ceil(weeklyResult.rows.length/PAGE_SIZE)-1} className="flex items-center gap-1 text-xs font-semibold text-gray-500 hover:text-gray-700 disabled:opacity-30 disabled:cursor-not-allowed">Next <ChevronRight size={14} /></button>
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}

              {/* Weekly: batch summary table */}
              {reportType === 'weekly' && weeklyBatch.length > 0 && (
                <div className="bg-white border border-gray-100 rounded-xl overflow-hidden shadow-sm">
                  <div className="px-4 py-3 border-b border-gray-100 bg-gray-50 flex items-center justify-between">
                    <p className="text-xs font-bold text-gray-500 uppercase tracking-wider">
                      {weeklyBatch.length} file{weeklyBatch.length > 1 ? 's' : ''} queued
                    </p>
                    <p className="text-xs text-gray-400">
                      {weeklyBatch.filter(i => i.status === 'saved').length} saved ·{' '}
                      {weeklyBatch.filter(i => i.status === 'pending').length} pending
                    </p>
                  </div>
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-gray-100">
                        {['Week','Date Range','Gross','Net','VAT','Tips','Status'].map(h => (
                          <th key={h} className={`px-3 py-2 font-semibold text-gray-400 uppercase tracking-wide ${
                            h === 'Week' || h === 'Date Range' ? 'text-left' : h === 'Status' ? 'text-center' : 'text-right'
                          }`}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {weeklyBatch.map((item, idx) => {
                        const s    = item.result.summary;
                        const warn = weeklyWarnings[idx];
                        const statusIcon  = item.status === 'saved' ? '✓' : item.status === 'error' ? '✗' : item.status === 'saving' ? '…' : warn ? '⚠' : '○';
                        const statusColor = item.status === 'saved' ? 'text-green-600 font-bold' : item.status === 'error' ? 'text-red-500 font-bold' : item.status === 'saving' ? 'text-blue-500' : warn?.kind === 'batch' ? 'text-red-500 font-bold' : warn?.kind === 'db' ? 'text-amber-500 font-bold' : 'text-gray-400';
                        const kw = s?.weekStart ? `KW${isoWeek(s.weekStart)}` : '—';
                        return (
                          <tr key={idx} className="hover:bg-gray-50/60">
                            <td className="px-3 py-2 text-gray-500 font-semibold">{kw}</td>
                            <td className="px-3 py-2 text-gray-800 font-medium whitespace-nowrap">
                              {s ? `${fmtDate(s.weekStart)} – ${fmtDate(s.weekEnd)}` : <span className="text-red-400">{item.result.error ?? 'Parse error'}</span>}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-[#1B5E20] font-semibold">{s ? fmtNum(s.grossTotal) : '—'}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-blue-700">{s ? fmtNum(s.netTotal) : '—'}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-gray-500">{s ? fmtNum(s.taxTotal) : '—'}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-purple-700">{s ? fmtNum(s.tips) : '—'}</td>
                            <td className={`px-3 py-2 text-center ${statusColor}`} title={item.errorMsg ?? warn?.msg}>{statusIcon}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                    {weeklyBatch.length > 1 && (() => {
                      const valid = weeklyBatch.filter(i => i.result.summary);
                      return (
                        <tfoot>
                          <tr className="border-t-2 border-gray-200 bg-gray-50 font-bold">
                            <td className="px-3 py-2 text-gray-600" colSpan={2}>Total ({valid.length} week{valid.length !== 1 ? 's' : ''})</td>
                            <td className="px-3 py-2 text-right tabular-nums text-[#1B5E20]">{fmtNum(valid.reduce((s, i) => s + (i.result.summary?.grossTotal ?? 0), 0))}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-blue-700">{fmtNum(valid.reduce((s, i) => s + (i.result.summary?.netTotal  ?? 0), 0))}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-gray-500">{fmtNum(valid.reduce((s, i) => s + (i.result.summary?.taxTotal  ?? 0), 0))}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-purple-700">{fmtNum(valid.reduce((s, i) => s + (i.result.summary?.tips     ?? 0), 0))}</td>
                            <td />
                          </tr>
                        </tfoot>
                      );
                    })()}
                  </table>
                </div>
              )}

              {/* Shift: batch summary table */}
              {(reportType === 'shift' || reportType === 'manual') && shiftBatch.length > 0 && (
                <div className="bg-white border border-gray-100 rounded-xl overflow-hidden shadow-sm">
                  <div className="px-4 py-3 border-b border-gray-100 bg-gray-50 flex items-center justify-between">
                    <p className="text-xs font-bold text-gray-500 uppercase tracking-wider">
                      {shiftBatch.length} file{shiftBatch.length > 1 ? 's' : ''} queued
                    </p>
                    <p className="text-xs text-gray-400">
                      {shiftBatch.filter(i => (i.manualOverride ?? i.detectedType) === 'lunch').length} × ☀️&nbsp;
                      {shiftBatch.filter(i => (i.manualOverride ?? i.detectedType) === 'dinner').length} × 🌙
                    </p>
                  </div>
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-gray-100">
                        {['Shift','Date','Z-Report','Gross','Net','VAT','Tips','Conf.','Status'].map(h => (
                          <th key={h} className={`px-3 py-2 font-semibold text-gray-400 uppercase tracking-wide ${h === 'Date' || h === 'Z-Report' ? 'text-left' : h === 'Status' || h === 'Shift' || h === 'Conf.' ? 'text-center' : 'text-right'}`}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {[...shiftBatch]
                        .sort((a, b) => parseInt(a.result.zReportNumber || '0', 10) - parseInt(b.result.zReportNumber || '0', 10))
                        .map((item) => {
                        const origIdx      = shiftBatch.indexOf(item);
                        const effectiveType = item.manualOverride ?? item.detectedType;
                        const isLunch      = effectiveType === 'lunch';
                        const isOverridden = !!item.manualOverride;
                        const warn = shiftWarnings[origIdx];
                        const confDots =
                          item.confidence === 'high'   ? '●●●' :
                          item.confidence === 'medium' ? '●●○' : '●○○';
                        const statusIcon =
                          item.status === 'saved'  ? '✓' :
                          item.status === 'error'  ? '✗' :
                          item.status === 'saving' ? '…' :
                          warn                     ? '⚠' : '○';
                        const statusColor =
                          item.status === 'saved'  ? 'text-green-600 font-bold' :
                          item.status === 'error'  ? 'text-red-500 font-bold'   :
                          item.status === 'saving' ? 'text-blue-500'            :
                          warn?.kind === 'batch'   ? 'text-red-500 font-bold'   :
                          warn?.kind === 'db'      ? 'text-amber-500 font-bold' : 'text-gray-400';
                        return (
                          <tr key={origIdx} className="hover:bg-gray-50/60">
                            <td className="px-3 py-2 text-center">
                              <span className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-xs font-bold ${
                                isLunch ? 'bg-amber-50 text-amber-700' : 'bg-blue-50 text-blue-800'
                              } ${isOverridden ? 'ring-1 ring-gray-400' : ''}`}>
                                {isLunch ? '☀️' : '🌙'}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-gray-800 font-medium">{fmtDate(item.result.date)}</td>
                            <td className="px-3 py-2 text-gray-500">{item.result.zReportNumber || '—'}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-[#1B5E20] font-semibold">{fmtNum(item.result.grossTotal)}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-blue-700">{fmtNum(item.result.netTotal)}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-gray-500">{fmtNum(item.result.vatTotal)}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-purple-700">{fmtNum(item.result.tips)}</td>
                            <td className={`px-3 py-2 text-center text-[10px] tracking-tighter ${
                              item.confidence === 'high' ? 'text-green-500' : item.confidence === 'medium' ? 'text-amber-500' : 'text-red-400'
                            }`} title={`${item.confidence} confidence${isOverridden ? ' · manually overridden' : ''}`}>{confDots}</td>
                            <td className={`px-3 py-2 text-center ${statusColor}`} title={item.errorMsg ?? warn?.msg}>{statusIcon}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                    {shiftBatch.length > 1 && (
                      <tfoot>
                        <tr className="border-t-2 border-gray-200 bg-gray-50 font-bold">
                          <td className="px-3 py-2 text-gray-600" colSpan={2}>Total ({shiftBatch.length} shifts)</td>
                          <td className="px-3 py-2 text-right tabular-nums text-[#1B5E20]">{fmtNum(shiftBatch.reduce((s,i) => s + i.result.grossTotal, 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-blue-700">{fmtNum(shiftBatch.reduce((s,i) => s + i.result.netTotal, 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-gray-500">{fmtNum(shiftBatch.reduce((s,i) => s + i.result.vatTotal, 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-purple-700">{fmtNum(shiftBatch.reduce((s,i) => s + i.result.tips, 0))}</td>
                          <td />
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              )}

              {/* Monthly: summary cards + channel split */}
              {reportType === 'monthly' && monthlyResult && !monthlyResult.error && (
                <div className="space-y-4">
                  <div>
                    <p className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-2">
                      {MONTHS[monthlyResult.month-1]} {monthlyResult.year} · Z-Reports {monthlyResult.fromZ}–{monthlyResult.toZ}
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {[
                        { label:'Gross Revenue', value: fmt(monthlyResult.grossTotal),         color:'text-[#1B5E20]'  },
                        { label:'Net Revenue',   value: fmt(monthlyResult.netTotal),            color:'text-blue-700'   },
                        { label:'VAT',           value: fmt(monthlyResult.vatTotal),            color:'text-amber-700'  },
                        { label:'Tips',          value: fmt(monthlyResult.tips),               color:'text-purple-700' },
                      ].map(s => (
                        <div key={s.label} className="bg-white border border-gray-100 rounded-xl p-3 shadow-sm">
                          <p className="text-xs text-gray-400 font-semibold uppercase mb-1">{s.label}</p>
                          <p className={`text-sm font-bold ${s.color}`}>{s.value}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm">
                    <p className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-3">Revenue Split</p>
                    {[
                      { label:'Food (7% VAT)',    value:monthlyResult.grossFood,   color:'#2E7D32' },
                      { label:'Drinks (19% VAT)', value:monthlyResult.grossDrinks, color:'#1565C0' },
                      { label:'In-house',         value:monthlyResult.inhouseTotal,  color:'#0F766E' },
                      { label:'Takeaway',         value:monthlyResult.takeawayTotal, color:'#E65100' },
                    ].map(row => {
                      const p = monthlyResult.grossTotal > 0 ? (row.value / monthlyResult.grossTotal) * 100 : 0;
                      return (
                        <div key={row.label} className="mb-2 last:mb-0">
                          <div className="flex justify-between text-xs mb-1">
                            <span className="text-gray-700 font-medium">{row.label}</span>
                            <span className="text-gray-500">{fmt(row.value)} · {p.toFixed(1)}%</span>
                          </div>
                          <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden"><div className="h-full rounded-full" style={{ width:`${p}%`, backgroundColor:row.color }} /></div>
                        </div>
                      );
                    })}
                  </div>
                  {monthlyResult.cancellationsTotal > 0 && (
                    <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs">
                      <span className="font-semibold text-amber-800">Cancellations: </span>
                      <span className="text-amber-700">{monthlyResult.cancellationsCount}× · {fmt(monthlyResult.cancellationsTotal)}</span>
                    </div>
                  )}
                </div>
              )}

              {/* ── Wolt purchases export: what was sold, and does it agree ── */}
              {reportType === 'wolt' && woltItemSummary && (() => {
                const chk = woltItemSummary.check;
                const allMatch = chk.daysCompared > 0 && chk.differing.length === 0;
                return (
                  <div className="space-y-4">
                    <div className="bg-white border border-gray-100 rounded-xl shadow-sm overflow-hidden">
                      <div className="px-4 py-3 border-b border-gray-100">
                        <p className="text-sm font-bold text-gray-800">
                          {toDe(woltItemSummary.from)} – {toDe(woltItemSummary.to)}
                        </p>
                        <p className="text-xs text-gray-400">{woltItemSummary.venues.join(', ')}</p>
                      </div>
                      <table className="w-full text-sm">
                        <tbody>
                          <tr className="border-b border-gray-100">
                            <td className="px-4 py-2.5 text-gray-600">Orders</td>
                            <td className="px-4 py-2.5 text-right tabular-nums text-gray-900">{woltItemSummary.orders}</td>
                          </tr>
                          <tr className="border-b border-gray-100">
                            <td className="px-4 py-2.5 text-gray-600">
                              Item lines
                              <span className="block text-[11px] text-gray-400">{woltItemSummary.products} distinct products</span>
                            </td>
                            <td className="px-4 py-2.5 text-right tabular-nums text-gray-900 align-top">{woltItemSummary.lines}</td>
                          </tr>
                          {woltItemSummary.rejected > 0 && (
                            <tr className="border-b border-gray-100">
                              <td className="px-4 py-2.5 text-gray-600">
                                Rejected orders
                                <span className="block text-[11px] text-gray-400">stored, but not counted as sales</span>
                              </td>
                              <td className="px-4 py-2.5 text-right tabular-nums text-gray-500 align-top">{woltItemSummary.rejected}</td>
                            </tr>
                          )}
                          <tr className="bg-gray-50">
                            <td className="px-4 py-2.5 font-bold text-gray-800">Gross sold</td>
                            <td className="px-4 py-2.5 text-right tabular-nums font-bold text-gray-900">{fmt(woltItemSummary.grossCents / 100)}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>

                    <div className={`flex items-start gap-2 p-3 rounded-lg border ${
                      allMatch ? 'bg-green-50 border-green-200' : 'bg-amber-50 border-amber-200'
                    }`}>
                      {allMatch
                        ? <FileCheck size={15} className="text-green-600 flex-shrink-0 mt-0.5" />
                        : <AlertCircle size={15} className="text-amber-500 flex-shrink-0 mt-0.5" />}
                      <div className={`text-xs ${allMatch ? 'text-green-800' : 'text-amber-800'} space-y-1`}>
                        <p>
                          Checked against the Wolt invoices already imported:{' '}
                          <strong>{chk.daysMatching} of {chk.daysCompared} days match</strong>
                          {chk.daysUnchecked > 0 && ` · ${chk.daysUnchecked} day${chk.daysUnchecked === 1 ? '' : 's'} not yet covered by an imported period`}.
                        </p>
                        {chk.differing.map(d => (
                          <p key={d.date}>
                            {toDe(d.date)}: export {fmt(d.exportGross)} vs invoiced {fmt(d.woltGross ?? 0)} ({fmt(d.diff ?? 0)})
                          </p>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* ── Wolt preview: one row per period, plus what needs attention ── */}
              {reportType === 'wolt' && !woltItemSummary && (woltSets.length > 0 ? (
                <div className="space-y-4">
                  {woltCoverage.length > 0 && (
                    <div className="flex items-start gap-2 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                      <AlertCircle size={15} className="text-amber-500 flex-shrink-0 mt-0.5" />
                      <div className="text-xs text-amber-800 space-y-0.5">
                        {woltCoverage.map((c, i) => (
                          <p key={i}>
                            {c.kind === 'gap'
                              ? `No period covers ${toDe(c.from)} – ${toDe(c.to)}${c.locationName ? ` at ${c.locationName}` : ''} — a document set is missing.`
                              : `Two periods both cover ${toDe(c.from)} – ${toDe(c.to)}: ${c.between[0]} and ${c.between[1]}.`}
                          </p>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="bg-white border border-gray-100 rounded-xl shadow-sm overflow-hidden">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="bg-gray-50 border-b border-gray-100 text-[10px] font-bold text-gray-400 uppercase tracking-wider">
                          <th className="px-4 py-2 text-left">Period</th>
                          <th className="px-2 py-2 text-left">Location</th>
                          <th className="px-2 py-2 text-right">Net sales · pre com, Ads</th>
                          <th className="px-2 py-2 text-right">Commission</th>
                          <th className="px-2 py-2 text-right">Advertising</th>
                          <th className="px-2 py-2 text-right">Net sales</th>
                          <th className="px-4 py-2 text-center">Days</th>
                        </tr>
                      </thead>
                      <tbody>
                        {woltSets.map((set, i) => (
                          <Fragment key={`${set.source}-${i}`}>
                            <tr className={`border-b border-gray-50 ${set.error ? 'bg-red-50/60' : ''}`}>
                              <td className="px-4 py-2 whitespace-nowrap font-semibold text-gray-800">
                                {set.data
                                  ? <>{toDe(set.data.periodStart)} – {toDe(set.data.periodEnd)}</>
                                  : <span className="text-gray-400">{set.source}</span>}
                              </td>
                              <td className="px-2 py-2 whitespace-nowrap text-gray-500">
                                {set.locationName ?? <span className="text-gray-300">—</span>}
                              </td>
                              {set.error || !set.data ? (
                                <td colSpan={5} className="px-2 py-2 text-red-700">{set.error ?? 'Could not be read.'}</td>
                              ) : (
                                <>
                                  <td className="px-2 py-2 text-right tabular-nums text-gray-700">{fmt(set.data.netSalesPreCommission)}</td>
                                  <td className="px-2 py-2 text-right tabular-nums text-gray-500">−{fmt(set.data.commission)}</td>
                                  <td className="px-2 py-2 text-right tabular-nums text-gray-500">−{fmt(set.services?.total ?? 0)}</td>
                                  <td className="px-2 py-2 text-right tabular-nums font-bold text-gray-900">
                                    {fmt(round2(set.data.netSalesPreAds - (set.services?.total ?? 0)))}
                                  </td>
                                  <td className="px-4 py-2 text-center text-gray-400">
                                    {set.breakdown
                                      ? new Set(set.breakdown.rows.map(r => r.date)).size
                                      : <span className="text-amber-600">—</span>}
                                  </td>
                                </>
                              )}
                            </tr>
                            {set.warnings.length > 0 && (
                              <tr className="border-b border-gray-50">
                                <td colSpan={7} className="px-4 py-1 text-[11px] text-amber-700 bg-amber-50/50">
                                  {set.warnings.join(' · ')}
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        ))}
                      </tbody>
                      {woltImportable.length > 0 && (
                        <tfoot>
                          <tr className="bg-gray-50 font-bold text-gray-900 border-t border-gray-200">
                            <td className="px-4 py-2" colSpan={2}>
                              {woltImportable.length} period{woltImportable.length === 1 ? '' : 's'} ready
                            </td>
                            <td className="px-2 py-2 text-right tabular-nums">
                              {fmt(woltImportable.reduce((t, x) => t + x.data!.netSalesPreCommission, 0))}
                            </td>
                            <td className="px-2 py-2 text-right tabular-nums">
                              −{fmt(woltImportable.reduce((t, x) => t + x.data!.commission, 0))}
                            </td>
                            <td className="px-2 py-2 text-right tabular-nums">
                              −{fmt(woltImportable.reduce((t, x) => t + (x.services?.total ?? 0), 0))}
                            </td>
                            <td className="px-2 py-2 text-right tabular-nums">
                              {fmt(round2(woltImportable.reduce((t, x) => t + x.data!.netSalesPreAds - (x.services?.total ?? 0), 0)))}
                            </td>
                            <td />
                          </tr>
                        </tfoot>
                      )}
                    </table>
                  </div>

                  <p className="text-xs text-gray-400">
                    Each period is checked on its own before it can be saved: the invoice must add up,
                    and its orders must fall inside the period it states — which is what catches files
                    from different periods being read together.
                  </p>
                </div>
              ) : !woltError && (
                <div className="flex flex-col items-center justify-center h-64 border-2 border-dashed border-gray-200 rounded-xl gap-3">
                  <Upload size={40} className="text-gray-200" />
                  <p className="text-sm text-gray-400">Drop the Wolt zips to preview every period</p>
                </div>
              ))}

              {/* ── Lieferando preview ── */}
              {reportType === 'lieferando' && (lfSets.length > 0 ? (
                <div className="space-y-4">
                  <div className="bg-white border border-gray-100 rounded-xl shadow-sm overflow-hidden">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="bg-gray-50 border-b border-gray-100 text-[10px] font-bold text-gray-400 uppercase tracking-wider">
                          <th className="px-4 py-2 text-left">Week</th>
                          <th className="px-2 py-2 text-left">Location</th>
                          <th className="px-2 py-2 text-right">Orders</th>
                          <th className="px-2 py-2 text-right">Net sales · pre com, Ads</th>
                          <th className="px-2 py-2 text-right">Commission</th>
                          <th className="px-2 py-2 text-right">Advertising</th>
                          <th className="px-2 py-2 text-right">Net sales</th>
                          <th className="px-4 py-2 text-right">Paid out</th>
                        </tr>
                      </thead>
                      <tbody>
                        {lfSets.map((set, i) => (
                          <Fragment key={`${set.source}-${i}`}>
                            <tr className={`border-b border-gray-50 ${set.error ? 'bg-red-50/60' : ''}`}>
                              <td className="px-4 py-2 whitespace-nowrap font-semibold text-gray-800">
                                {set.data
                                  ? <>{toDe(set.data.periodStart)} – {toDe(set.data.periodEnd)}</>
                                  : <span className="text-gray-400">{set.source}</span>}
                              </td>
                              <td className="px-2 py-2 whitespace-nowrap text-gray-500">
                                {set.locationName ?? <span className="text-gray-300">—</span>}
                              </td>
                              {set.error || !set.data ? (
                                <td colSpan={6} className="px-2 py-2 text-red-700">{set.error ?? 'Could not be read.'}</td>
                              ) : (
                                <>
                                  <td className="px-2 py-2 text-right tabular-nums text-gray-400">{set.data.orderCount}</td>
                                  <td className="px-2 py-2 text-right tabular-nums text-gray-700">{fmt(set.data.netSalesPreCommission - set.data.refunds - set.data.stampCards)}</td>
                                  <td className="px-2 py-2 text-right tabular-nums text-gray-500">−{fmt(set.data.commission)}</td>
                                  <td className="px-2 py-2 text-right tabular-nums text-gray-500">−{fmt(set.data.advertising)}</td>
                                  <td className="px-2 py-2 text-right tabular-nums font-bold text-gray-900">{fmt(set.data.netSalesFinal)}</td>
                                  <td className="px-4 py-2 text-right tabular-nums text-blue-700">
                                    {set.data.payout != null ? fmt(set.data.payout) : '—'}
                                  </td>
                                </>
                              )}
                            </tr>
                            {set.warnings.length > 0 && (
                              <tr className="border-b border-gray-50">
                                <td colSpan={8} className="px-4 py-1 text-[11px] text-amber-700 bg-amber-50/50">
                                  {set.warnings.join(' · ')}
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        ))}
                      </tbody>
                      {lfImportable.length > 0 && (
                        <tfoot>
                          <tr className="bg-gray-50 font-bold text-gray-900 border-t border-gray-200">
                            <td className="px-4 py-2" colSpan={2}>{lfImportable.length} week{lfImportable.length === 1 ? '' : 's'} ready</td>
                            <td className="px-2 py-2 text-right tabular-nums">{lfImportable.reduce((t, x) => t + x.data!.orderCount, 0)}</td>
                            <td className="px-2 py-2 text-right tabular-nums">{fmt(lfImportable.reduce((t, x) => t + x.data!.netSalesPreCommission - x.data!.refunds - x.data!.stampCards, 0))}</td>
                            <td className="px-2 py-2 text-right tabular-nums">−{fmt(lfImportable.reduce((t, x) => t + x.data!.commission, 0))}</td>
                            <td className="px-2 py-2 text-right tabular-nums">−{fmt(lfImportable.reduce((t, x) => t + x.data!.advertising, 0))}</td>
                            <td className="px-2 py-2 text-right tabular-nums">{fmt(lfImportable.reduce((t, x) => t + x.data!.netSalesFinal, 0))}</td>
                            <td className="px-4 py-2 text-right tabular-nums text-blue-700">{fmt(lfImportable.reduce((t, x) => t + (x.data!.payout ?? 0), 0))}</td>
                          </tr>
                        </tfoot>
                      )}
                    </table>
                  </div>
                  <p className="text-xs text-gray-400">
                    Net sales take the order value at 7% VAT — Lieferando states no VAT split. Commission is the
                    14% service fee plus the per-order admin fee; TopRank is advertising. Each week is checked
                    before it can be saved: order value plus tips less Lieferando&apos;s invoice must equal the payout.
                  </p>
                </div>
              ) : !lfError && (
                <div className="flex flex-col items-center justify-center h-64 border-2 border-dashed border-gray-200 rounded-xl gap-3">
                  <Upload size={40} className="text-gray-200" />
                  <p className="text-sm text-gray-400">Drop the Lieferando statements to preview every week</p>
                </div>
              ))}

              {/* ── Webshop preview ── */}
              {reportType === 'webshop' && (webshopSummary ? (
                <div className="bg-white border border-gray-100 rounded-xl shadow-sm overflow-hidden">
                  <div className="px-4 py-3 border-b border-gray-100">
                    <p className="text-sm font-bold text-gray-800">
                      {toDe(webshopSummary.from)} – {toDe(webshopSummary.to)}
                    </p>
                    <p className="text-xs text-gray-400">{webshopSummary.total} orders in the export</p>
                  </div>
                  <table className="w-full text-sm">
                    <tbody>
                      <tr className="border-b border-gray-100">
                        <td className="px-4 py-2.5 text-gray-600">Counted as sales</td>
                        <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-gray-900">{webshopSummary.counted}</td>
                      </tr>
                      <tr className="border-b border-gray-100">
                        <td className="px-4 py-2.5 text-gray-600">
                          Not counted
                          <span className="block text-[11px] text-gray-400">unpaid or unfinished checkouts</span>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-gray-500 align-top">{webshopSummary.skipped}</td>
                      </tr>
                      <tr className="bg-gray-50">
                        <td className="px-4 py-2.5 font-bold text-gray-800">Net sales</td>
                        <td className="px-4 py-2.5 text-right tabular-nums font-bold text-gray-900">{fmt(webshopSummary.netCents / 100)}</td>
                      </tr>
                    </tbody>
                  </table>
                  <p className="px-4 py-2.5 text-xs text-gray-400 border-t border-gray-100">
                    Net sales exclude tips and count only paid, completed orders.
                    {webshopSummary.reassigned > 0 && ` ${webshopSummary.reassigned} order${webshopSummary.reassigned === 1 ? '' : 's'} moved to the shift that was open.`}
                  </p>
                </div>
              ) : !webshopError && (
                <div className="flex flex-col items-center justify-center h-64 border-2 border-dashed border-gray-200 rounded-xl gap-3">
                  <Upload size={40} className="text-gray-200" />
                  <p className="text-sm text-gray-400">Drop the webshop CSV to preview the import</p>
                </div>
              ))}

              {/* Empty state */}
              {reportType !== 'wolt' && reportType !== 'lieferando' && reportType !== 'webshop' && reportType !== 'opentable' && reportType !== 'gdpdu' && !weeklyResult && shiftBatch.length === 0 && !monthlyResult && !parseError && (
                <div className="flex flex-col items-center justify-center h-64 border-2 border-dashed border-gray-200 rounded-xl gap-3">
                  <Upload size={40} className="text-gray-200" />
                  <p className="text-sm text-gray-400">
                    {reportType === 'shift'    ? 'Drop a shift Z-report CSV to preview data'        :
                     reportType === 'monthly'  ? 'Drop a monthly Z-report CSV to preview data'      :
                                                 'Drop a weekly Z-report CSV to preview data'}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          DAILY P&L TAB
      ══════════════════════════════════════════════════════════════════ */}
      {activeTab === 'daily' && (
        <div className="flex-1 min-h-0 flex flex-col">
        {subTab === 'daily' && (
        <div className="flex-1 min-h-0 flex flex-col overflow-y-auto">
          {/* ── Closures panel ── */}
          {showClosuresPanel && (
            <div className="mb-4 border border-red-200 rounded-xl bg-white shadow-sm overflow-hidden">
              <div className="bg-red-50 border-b border-red-200 px-4 py-3 flex items-center justify-between">
                <span className="text-xs font-bold text-red-700 uppercase tracking-wider flex items-center gap-2">
                  <Ban size={13} /> Closure Days{location ? ` — ${location.name}` : ''}
                </span>
                <button onClick={() => setShowClosuresPanel(false)} className="text-red-400 hover:text-red-600 text-sm font-bold">✕</button>
              </div>
              <div className="divide-y divide-red-50">
                {/* Add form */}
                <div className="px-5 py-4 bg-white">
                  <p className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-3">Add closure</p>
                  <div className="flex items-end gap-3 flex-wrap">
                    <div>
                      <label className="block text-xs text-gray-400 mb-1">Date</label>
                      <input type="date" value={closureForm.date}
                        onChange={e => setClosureForm(f => ({ ...f, date: e.target.value }))}
                        className="border border-gray-200 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:border-red-400" />
                    </div>
                    <div>
                      <label className="block text-xs text-gray-400 mb-1">Shift</label>
                      <select value={closureForm.shiftType}
                        onChange={e => setClosureForm(f => ({ ...f, shiftType: e.target.value as 'lunch'|'dinner'|'all' }))}
                        className="border border-gray-200 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:border-red-400 bg-white">
                        <option value="all">All day</option>
                        <option value="lunch">☀️ Lunch only</option>
                        <option value="dinner">🌙 Dinner only</option>
                      </select>
                    </div>
                    <div className="flex-1 min-w-[160px]">
                      <label className="block text-xs text-gray-400 mb-1">Reason (optional)</label>
                      <input type="text" placeholder="e.g. Public holiday" value={closureForm.reason}
                        onChange={e => setClosureForm(f => ({ ...f, reason: e.target.value }))}
                        className="w-full border border-gray-200 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:border-red-400" />
                    </div>
                    <button onClick={handleAddClosure} disabled={addingClosure || !location || !closureForm.date}
                      className="flex items-center gap-2 px-4 py-1.5 bg-red-700 text-white text-sm font-bold rounded-lg hover:bg-red-800 transition-colors disabled:opacity-50">
                      {addingClosure ? <Loader2 size={13} className="animate-spin" /> : <Ban size={13} />}
                      Add
                    </button>
                  </div>
                </div>
                {/* Existing closures list */}
                <div className="px-5 py-3">
                  {closureDays.length === 0 ? (
                    <p className="text-xs text-gray-400 italic py-2">No closure days set for this location.</p>
                  ) : (
                    <div className="space-y-1.5 max-h-48 overflow-y-auto">
                      {closureDays.map(c => (
                        <div key={c.id} className={`flex items-center justify-between gap-3 py-1.5 px-3 rounded-lg transition-colors ${
                          c.kind === 'open' ? 'bg-green-50 hover:bg-green-100' : 'bg-red-50 hover:bg-red-100'
                        }`}>
                          <span className={`text-sm font-semibold tabular-nums ${c.kind === 'open' ? 'text-green-900' : 'text-red-900'}`}>
                            {new Date(c.closure_date + 'T00:00:00').toLocaleDateString('en-GB', { weekday:'short', day:'numeric', month:'short', year:'numeric' })}
                          </span>
                          <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                            c.shift_type === 'all'    ? 'bg-red-200 text-red-800' :
                            c.shift_type === 'lunch'  ? 'bg-amber-100 text-amber-800' :
                                                        'bg-blue-100 text-blue-800'
                          }`}>
                            {c.shift_type === 'all' ? '🚫 All day' : c.shift_type === 'lunch' ? '☀️ Lunch' : '🌙 Dinner'}
                          </span>
                          {c.kind === 'open' && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-green-200 text-green-800">OPENED</span>
                          )}
                          {c.reason && <span className="text-xs text-red-600 flex-1 truncate">{c.reason}</span>}
                          <button onClick={() => handleDeleteClosure(c.id)}
                            className="text-red-400 hover:text-red-700 font-bold text-sm leading-none flex-shrink-0 transition-colors"
                            title="Remove closure">✕</button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ── Forecast settings panel ── */}
          {showForecastPanel && (
            <div className="mb-4 border border-gray-200 rounded-xl bg-white shadow-sm overflow-y-auto max-h-[80vh]">
              <div className="bg-gray-50 border-b border-gray-200 px-4 py-3 flex items-center justify-between sticky top-0 z-10 rounded-t-xl">
                <span className="text-xs font-bold text-gray-600 uppercase tracking-wider flex items-center gap-2">
                  <SlidersHorizontal size={13} /> Forecast Settings{location ? ` — ${location.name}` : ''}
                </span>
                <div className="flex items-center gap-3">
                  <button onClick={handleSaveForecast} disabled={savingForecast || !location}
                    className="flex items-center gap-2 px-4 py-1.5 bg-[#1B5E20] text-white text-xs font-bold rounded-lg hover:bg-[#2E7D32] transition-colors disabled:opacity-50">
                    {savingForecast ? <Loader2 size={12} className="animate-spin" /> : <DatabaseZap size={12} />}
                    {savingForecast ? 'Saving…' : 'Save'}
                  </button>
                  <button onClick={() => setShowForecastPanel(false)} className="text-gray-400 hover:text-gray-600 text-sm font-bold">✕</button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4 p-4">
                {([
                  { label:'☀️  Lunch',  draft: lunchDraft,  setDraft: setLunchDraft,  accent: 'amber'  },
                  { label:'🌙  Dinner', draft: dinnerDraft, setDraft: setDinnerDraft, accent: 'indigo' },
                ] as const).map(({ label, draft, setDraft, accent }) => {
                  const closed = new Set(draft.closedDays);
                  const toggleClosed = (day: string) => {
                    setDraft(d => {
                      const next = new Set(d.closedDays);
                      if (next.has(day)) next.delete(day);
                      else { next.add(day); }
                      return { ...d, closedDays: [...next] };
                    });
                  };
                  const ALL_DAYS = ['mon','tue','wed','thu','fri','sat','sun'] as const;
                  const isLunch = accent === 'amber';
                  return (
                    <div key={label} className={`rounded-xl border-2 overflow-hidden ${isLunch ? 'border-amber-200' : 'border-indigo-200'}`}>
                      <div className={`px-4 py-3 ${isLunch ? 'bg-amber-50 border-b border-amber-200' : 'bg-indigo-50 border-b border-indigo-200'}`}>
                        <p className={`text-sm font-bold uppercase tracking-wider ${isLunch ? 'text-amber-700' : 'text-indigo-700'}`}>{label}</p>
                      </div>
                      <div className="p-4 space-y-4">
                      <div className={`p-3 rounded-lg border ${isLunch ? 'bg-amber-50 border-amber-200' : 'bg-indigo-50 border-indigo-200'}`}>
                        <p className={`text-xs font-semibold mb-1 ${isLunch ? 'text-amber-700' : 'text-indigo-700'}`}>Default Spend / Guest (€)</p>
                        <input
                          type="number" min="0" step="0.01"
                          value={draft.defaultSpendPerGuest}
                          onChange={e => setDraft(d => ({ ...d, defaultSpendPerGuest: e.target.value }))}
                          placeholder="e.g. 32.50"
                          className={`w-full text-right text-sm font-semibold rounded-lg px-3 py-2 tabular-nums focus:outline-none bg-white border ${isLunch ? 'border-amber-300 focus:border-amber-500' : 'border-indigo-300 focus:border-indigo-500'}`}
                        />
                        <p className={`text-[10px] mt-1 ${isLunch ? 'text-amber-500' : 'text-indigo-400'}`}>Used as fallback when no per-day override is set</p>
                      </div>
                      <div>
                        <p className="text-xs text-gray-400 uppercase tracking-wider mb-2">Open / Closed days</p>
                        <div className="grid grid-cols-7 gap-1 text-center">
                          {ALL_DAYS.map(day => {
                            const isClosed = closed.has(day);
                            const dayLabel = day.charAt(0).toUpperCase()+day.slice(1);
                            return (
                              <div key={day} className="flex flex-col items-center gap-0.5">
                                <p className={`text-xs mb-0.5 ${isClosed ? 'text-gray-300 line-through' : 'text-gray-400'}`}>{dayLabel}</p>
                                <button
                                  onClick={() => toggleClosed(day)}
                                  title={isClosed ? `Mark ${dayLabel} as open` : `Mark ${dayLabel} as closed`}
                                  className={`text-[9px] px-1.5 py-1 rounded font-semibold transition-colors w-full ${
                                    isClosed
                                      ? 'bg-red-50 text-red-400 border border-red-200 hover:bg-red-100'
                                      : 'bg-green-50 text-green-600 border border-green-200 hover:bg-green-100'
                                  }`}
                                >
                                  {isClosed ? 'CLOSED' : 'OPEN'}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                      <div>
                        <p className="text-xs text-gray-400 uppercase tracking-wider mb-2">Expected Guests / Day</p>
                        <div className="grid grid-cols-7 gap-1 text-center">
                          {ALL_DAYS.map(day => {
                            const isClosed = closed.has(day);
                            const dayLabel = day.charAt(0).toUpperCase()+day.slice(1);
                            const gKey = ('guests' + day.charAt(0).toUpperCase() + day.slice(1)) as keyof DraftSettings;
                            return (
                              <div key={day} className="flex flex-col items-center gap-0.5">
                                <p className={`text-xs mb-0.5 ${isClosed ? 'text-gray-300 line-through' : 'text-gray-400'}`}>{dayLabel}</p>
                                {isClosed ? (
                                  <div className="w-full text-center text-xs rounded px-0.5 py-1 tabular-nums border bg-gray-50 border-gray-100 text-gray-300">—</div>
                                ) : (
                                  <input type="number" step="1" min="0" placeholder="—"
                                    value={draft[gKey] as string}
                                    onChange={e => setDraft(d => ({ ...d, [gKey]: e.target.value }))}
                                    className="w-full text-center text-xs border border-gray-200 rounded px-0.5 py-1 tabular-nums focus:outline-none focus:border-[#1B5E20]" />
                                )}
                              </div>
                            );
                          })}
                        </div>
                        <p className="text-[10px] text-gray-400 mt-1 text-right">Used as default when no per-day override is set</p>
                      </div>
                    </div>
                    </div>
                  );
                })}
              </div>
              <div className="border-t border-gray-100 px-5 py-3 flex items-center justify-between bg-gray-50">
                <p className="text-xs text-gray-400">Click OPEN/CLOSED to set which days each shift operates · changes apply to forecasts immediately on save</p>
                <button onClick={handleSaveForecast} disabled={savingForecast || !location}
                  className="flex items-center gap-2 px-5 py-2 bg-[#1B5E20] text-white text-sm font-bold rounded-lg hover:bg-[#2E7D32] transition-colors disabled:opacity-50">
                  {savingForecast ? <Loader2 size={14} className="animate-spin" /> : <DatabaseZap size={14} />}
                  {savingForecast ? 'Saving…' : 'Save forecast settings'}
                </button>
              </div>
            </div>
          )}

          {/* ── Daily P&L table ── */}
          {!location ? (
          <div className="flex flex-col items-center justify-center h-64 text-gray-400 gap-2 border border-dashed border-gray-200 rounded-xl">
            <MapPin size={36} className="text-gray-200" />
            <p className="text-sm">Select a location to view the daily P&amp;L</p>
          </div>
        ) : (() => {
          const totalCols = dailyCols.length + 2; // label + day/week cols + month total

          /** The Wolt block — labels only for now, so every cell is an em dash.
           *  Rendered as its own tbody after all the other sections. */
          /** Adds maps key by key — for the total of the three cost lines. */
          const sumMaps = (...maps: Record<string, number>[]) => {
            const out: Record<string, number> = {};
            for (const m of maps) {
              for (const [k, v] of Object.entries(m)) out[k] = (out[k] ?? 0) + v;
            }
            return out;
          };

          const platformBlocks = (prefix: string, name: string): [string, string, keyof typeof woltMaps][] => [
            [`${prefix}-lunch`,  `${name} · Lunch`,   'lunch'],
            [`${prefix}-dinner`, `${name} · Dinner`,  'dinner'],
            [`${prefix}-day`,    `${name} · All day`, 'day'],
          ];

          // label, bold, which line of woltMaps it reads, whether it is a deduction
          const WOLT_ROWS: [string, boolean, keyof WoltLineMaps, boolean][] = [
            ['Net sales · pre refunds',  true,  'preRefunds',  false],
            ['Refunds',                  false, 'refunds',     true ],
            ['Net sales · pre com, Ads', true,  'preCom',      false],
            ['Commission',               false, 'commission',  true ],
            ['Net sales · pre Ads',      true,  'preAds',      false],
            ['Advertising (est.)',       false, 'advertising', true ],
            ['Net sales',                true,  'net',         false],
          ];

          /**
           * One Wolt P&L line. Deductions show negative and grey, subtotals bold.
           * Cells carry no closure shading: Wolt keeps delivering on days the
           * restaurant is shut to walk-ins, so a closed day is not an empty one.
           */
          const woltLineRow = (
            key: string, label: string, map: Record<string, number>,
            opts: { bold?: boolean; deduction?: boolean; count?: boolean } = {},
          ) => {
            const { bold = false, deduction = false, count = false } = opts;
            const qTotal = Object.entries(map)
              .filter(([k]) => dailyCols.some(c => c.type === 'day' && (c as { dateKey?: string }).dateKey === k))
              .reduce((sum, [, v]) => sum + v, 0);
            const show = (v: number) => v === 0
              ? <span className="text-gray-300">—</span>
              : <span className={deduction ? 'text-gray-500' : 'text-blue-600'}>
                  {deduction ? '−' : ''}{count ? v : fmtNum(v)}
                </span>;
            return (
              <tr key={key} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor: '#ffffff' }}>
                <td className={`sticky left-0 z-10 px-4 py-1 whitespace-nowrap border-r border-gray-100 bg-white group-hover:bg-gray-50 transition-colors ${
                  bold ? 'text-xs font-bold text-gray-800' : 'text-[11px] text-gray-600'
                }`}>{label}</td>
                {dailyCols.map((col, ci) => {
                  const value = col.type === 'day'
                    ? (map[col.dateKey] ?? 0)
                    : col.wDateKeys.reduce((sum, k) => sum + (map[k] ?? 0), 0);
                  return (
                    <td key={ci} className="py-1 text-right tabular-nums text-[11px]"
                      style={col.type === 'day'
                        ? { paddingLeft: 4, paddingRight: 8 }
                        : { paddingLeft: 4, paddingRight: 6, backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' }}>
                      {show(value)}
                    </td>
                  );
                })}
                <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft: 4, paddingRight: 8 }}>
                  {show(qTotal)}
                </td>
              </tr>
            );
          };

          /**
           * One Webshop line. Counts print plain, money in the reported blue,
           * and the average is derived per column rather than summed — an
           * average of averages would be wrong for a week or a quarter.
           */
          const webshopLineRow = (
            key: string, label: string, maps: WebshopLineMaps,
            valueFor: (orders: number, net: number) => number | null,
            opts: { bold?: boolean; money?: boolean } = {},
          ) => {
            const { bold = false, money = true } = opts;
            const sumOver = (keys: string[]) => keys.reduce(
              (acc, k) => ({ orders: acc.orders + (maps.orders[k] ?? 0), net: acc.net + (maps.net[k] ?? 0) }),
              { orders: 0, net: 0 },
            );
            const dayKeys = dailyCols.filter(c => c.type === 'day').map(c => (c as { dateKey: string }).dateKey);
            const qAgg    = sumOver(dayKeys);
            const show = (v: number | null) => v === null || v === 0
              ? <span className="text-gray-300">—</span>
              : <span className="text-blue-600">{money ? fmtNum(v) : v}</span>;

            return (
              <tr key={key} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor: '#ffffff' }}>
                <td className={`sticky left-0 z-10 px-4 py-1 whitespace-nowrap border-r border-gray-100 bg-white group-hover:bg-gray-50 transition-colors ${
                  bold ? 'text-xs font-bold text-gray-800' : 'text-[11px] text-gray-600'
                }`}>{label}</td>
                {dailyCols.map((col, ci) => {
                  const agg = col.type === 'day'
                    ? { orders: maps.orders[col.dateKey] ?? 0, net: maps.net[col.dateKey] ?? 0 }
                    : sumOver(col.wDateKeys);
                  return (
                    <td key={ci} className="py-1 text-right tabular-nums text-[11px]"
                      style={col.type === 'day'
                        ? { paddingLeft: 4, paddingRight: 8 }
                        : { paddingLeft: 4, paddingRight: 6, backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' }}>
                      {show(valueFor(agg.orders, agg.net))}
                    </td>
                  );
                })}
                <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft: 4, paddingRight: 8 }}>
                  {show(valueFor(qAgg.orders, qAgg.net))}
                </td>
              </tr>
            );
          };

          const WEBSHOP_BLOCKS: [keyof typeof webshopMaps, string][] = [
            ['lunch',  'Webshop · Lunch'],
            ['dinner', 'Webshop · Dinner'],
            ['day',    'Webshop · All day'],
          ];

          const webshopTbody = () => (
            <tbody>
              {sectionBannerRow('4) Webshop')}
              {WEBSHOP_BLOCKS.map(([blockKey, blockLabel], bi) => (
                <Fragment key={blockKey}>
                  {bi > 0 && <tr><td colSpan={totalCols} style={{ height: 10, backgroundColor: '#f9fafb' }} /></tr>}
                  <tr className="border-b border-gray-200 hover:bg-gray-50/60 group" style={{ backgroundColor: '#eef2ff' }}>
                    <td className="sticky left-0 z-10 px-4 py-1.5 whitespace-nowrap border-r border-gray-100 bg-[#eef2ff] group-hover:bg-gray-50 transition-colors text-xs font-bold text-gray-800">{blockLabel}</td>
                    {woltEmptyCells()}
                  </tr>
                  {webshopLineRow(`${blockKey}-orders`, '# orders', webshopMaps[blockKey],
                    (orders) => orders || null, { money: false })}
                  {webshopLineRow(`${blockKey}-aov`, 'Av. order value (netto)', webshopMaps[blockKey],
                    (orders, net) => (orders > 0 ? net / orders : null))}
                  {webshopLineRow(`${blockKey}-net`, 'Net sales', webshopMaps[blockKey],
                    (_orders, net) => net || null, { bold: true })}
                </Fragment>
              ))}
            </tbody>
          );

          /**
           * A plain count — no currency formatting, no minus signs.
           */
          const woltCountRow = (key: string, label: string, map: Record<string, number>) => (
            woltLineRow(key, label, map, { count: true, bold: true })
          );

          /**
           * Net sales per order.
           *
           * Divided per column rather than stored: a week's figure is the week's
           * sales over the week's orders, which is not the average of the daily
           * averages.
           */
          const woltRatioRow = (
            key: string, label: string,
            numerator: Record<string, number>, denominator: Record<string, number>,
          ) => {
            const sumOver = (keys: string[]) => ({
              num: keys.reduce((t, k) => t + (numerator[k]   ?? 0), 0),
              den: keys.reduce((t, k) => t + (denominator[k] ?? 0), 0),
            });
            const dayKeys = dailyCols.filter(c => c.type === 'day').map(c => (c as { dateKey: string }).dateKey);
            const q = sumOver(dayKeys);
            const show = (num: number, den: number) => den === 0
              ? <span className="text-gray-300">—</span>
              : <span className="text-blue-600">{fmtNum(num / den)}</span>;
            return (
              <tr key={key} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor: '#ffffff' }}>
                <td className="sticky left-0 z-10 px-4 py-1 whitespace-nowrap border-r border-gray-100 bg-white group-hover:bg-gray-50 transition-colors text-[11px] text-gray-600">{label}</td>
                {dailyCols.map((col, ci) => {
                  const agg = col.type === 'day'
                    ? { num: numerator[col.dateKey] ?? 0, den: denominator[col.dateKey] ?? 0 }
                    : sumOver(col.wDateKeys);
                  return (
                    <td key={ci} className="py-1 text-right tabular-nums text-[11px]"
                      style={col.type === 'day'
                        ? { paddingLeft: 4, paddingRight: 8 }
                        : { paddingLeft: 4, paddingRight: 6, backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' }}>
                      {show(agg.num, agg.den)}
                    </td>
                  );
                })}
                <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft: 4, paddingRight: 8 }}>
                  {show(q.num, q.den)}
                </td>
              </tr>
            );
          };

          /**
           * A cost as a share of sales.
           *
           * All of these measure against sales BEFORE refunds, so the three of
           * them share a denominator and can be compared and added. It does mean
           * the commission share reads slightly below Wolt's own rate, which is
           * charged on sales after refunds.
           *
           * Summed then divided per column, so a week's rate is the week's cost
           * over the week's sales rather than a mean of daily rates.
           */
          const woltPercentRow = (
            key: string, label: string,
            cost: Record<string, number>, sales: Record<string, number>,
            opts: { bold?: boolean } = {},
          ) => {
            const { bold = false } = opts;
            const sumOver = (keys: string[]) => ({
              cost:  keys.reduce((t, k) => t + (cost[k]  ?? 0), 0),
              sales: keys.reduce((t, k) => t + (sales[k] ?? 0), 0),
            });
            const dayKeys = dailyCols.filter(c => c.type === 'day').map(c => (c as { dateKey: string }).dateKey);
            const q = sumOver(dayKeys);
            const show = (c: number, sl: number) => sl === 0
              ? <span className="text-gray-300">—</span>
              : <span className={bold ? 'text-gray-800 font-bold' : 'text-gray-600'}>
                  {(c / sl * 100).toFixed(1).replace('.', ',')}%
                </span>;
            return (
              <tr key={key} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor: '#ffffff' }}>
                <td className={`sticky left-0 z-10 px-4 py-1 whitespace-nowrap border-r border-gray-100 bg-white group-hover:bg-gray-50 transition-colors text-[11px] italic ${
                  bold ? 'font-bold text-gray-700' : 'text-gray-500'
                }`}>{label}</td>
                {dailyCols.map((col, ci) => {
                  const agg = col.type === 'day'
                    ? { cost: cost[col.dateKey] ?? 0, sales: sales[col.dateKey] ?? 0 }
                    : sumOver(col.wDateKeys);
                  return (
                    <td key={ci} className="py-1 text-right tabular-nums text-[11px]"
                      style={col.type === 'day'
                        ? { paddingLeft: 4, paddingRight: 8 }
                        : { paddingLeft: 4, paddingRight: 6, backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' }}>
                      {show(agg.cost, agg.sales)}
                    </td>
                  );
                })}
                <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft: 4, paddingRight: 8 }}>
                  {show(q.cost, q.sales)}
                </td>
              </tr>
            );
          };

          const woltEmptyCells = () => (
            <>
              {dailyCols.map((col, ci) => (
                <td key={ci} className="py-1 text-right tabular-nums text-[11px]"
                  style={col.type === 'day'
                    ? { paddingLeft: 4, paddingRight: 8 }
                    : { paddingLeft: 4, paddingRight: 6, backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' }}>
                  <span className="text-gray-200">—</span>
                </td>
              ))}
              <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft: 4, paddingRight: 8 }}>
                <span className="text-gray-200">—</span>
              </td>
            </>
          );

          /** The same seven lines and ratios for any delivery platform. */
          const platformTbody = (banner: string, blocks: ReturnType<typeof platformBlocks>, maps: typeof woltMaps) => (
            <tbody>
              {sectionBannerRow(banner)}
              {blocks.map(([blockKey, blockLabel, blockShift], bi) => (
                <Fragment key={blockKey}>
                  {bi > 0 && <tr><td colSpan={totalCols} style={{ height: 10, backgroundColor: '#f9fafb' }} /></tr>}
                  <tr className="border-b border-gray-200 hover:bg-gray-50/60 group" style={{ backgroundColor: '#eef2ff' }}>
                    <td className="sticky left-0 z-10 px-4 py-1.5 whitespace-nowrap border-r border-gray-100 bg-[#eef2ff] group-hover:bg-gray-50 transition-colors text-xs font-bold text-gray-800">{blockLabel}</td>
                    {woltEmptyCells()}
                  </tr>
                  {woltCountRow(`${blockKey}-orders`, '# Orders', maps[blockShift].orders)}
                  {woltRatioRow(`${blockKey}-per-order`, 'Net sales / order',
                    maps[blockShift].preRefunds, maps[blockShift].orders)}
                  {WOLT_ROWS.flatMap(([label, bold, line, deduction]) => [
                    woltLineRow(`${blockKey}-${line}`, label, maps[blockShift][line], { bold, deduction }),
                    /* Lieferando's stamp cards sit under Refunds; Wolt has none, so no row. */
                    ...(line === 'refunds' && Object.keys(maps[blockShift].stampCards).length > 0
                      ? [woltLineRow(`${blockKey}-stamp`, 'Stamp cards', maps[blockShift].stampCards, { deduction: true })]
                      : []),
                  ])}
                  <tr key={`${blockKey}-gap`}><td colSpan={totalCols} style={{ height: 6, backgroundColor: '#ffffff' }} /></tr>
                  {woltPercentRow(`${blockKey}-ref-pct`, 'Refunds as % of sales',
                    maps[blockShift].refunds, maps[blockShift].preRefunds)}
                  {Object.keys(maps[blockShift].stampCards).length > 0 && woltPercentRow(`${blockKey}-stamp-pct`, 'Stamp cards as % of sales',
                    maps[blockShift].stampCards, maps[blockShift].preRefunds)}
                  {woltPercentRow(`${blockKey}-com-pct`, 'Commission as % of sales',
                    maps[blockShift].commission, maps[blockShift].preRefunds)}
                  {woltPercentRow(`${blockKey}-ads-pct`, 'Advertising as % of sales',
                    maps[blockShift].advertising, maps[blockShift].preRefunds)}
                  {woltPercentRow(`${blockKey}-total-pct`, 'Total cost (%)',
                    sumMaps(
                      maps[blockShift].refunds,
                      maps[blockShift].stampCards,
                      maps[blockShift].commission,
                      maps[blockShift].advertising,
                    ),
                    maps[blockShift].preRefunds,
                    { bold: true })}
                </Fragment>
              ))}
            </tbody>
          );

          /** A numbered section banner spanning the full table. The label is
           *  pinned to the left edge so it stays readable when scrolled right. */
          const sectionBannerRow = (label: string) => (
            <tr>
              <td colSpan={totalCols}
                className="px-0 py-2 text-xs font-bold uppercase tracking-widest text-white"
                style={{ backgroundColor: '#0f172a' }}>
                <div className="sticky left-0 w-fit px-4">{label}</div>
              </td>
            </tr>
          );
          const todayKey  = `${todayYear}-${String(todayMonth).padStart(2,'0')}-${String(todayDay).padStart(2,'0')}`;

          // Helper: render one P&L block (lunch / dinner / total) as a <tbody>
          const renderBlock = (
            map:      Record<string, DayAgg>,
            mTotal:   DayAgg | null,
            label:    string,
            headerBg: string,
          ) => (
            <tbody key={label}>
              {/* Block banner — sticky left so label stays visible when scrolling right */}
              <tr>
                <td colSpan={totalCols}
                  className="sticky left-0 px-4 py-2 text-xs font-bold uppercase tracking-widest text-white"
                  style={{ backgroundColor: headerBg }}>
                  {label}
                </td>
              </tr>
              {DAILY_ROWS.map((row, i) => {
                if (row.type === 'section') {
                  return (
                    <tr key={i}>
                      <td colSpan={totalCols}
                        className="sticky left-0 px-4 py-1.5 text-xs font-semibold uppercase tracking-widest"
                        style={{ backgroundColor:'#f3f4f6', color:'#6b7280', letterSpacing:'0.07em' }}>
                        {row.label}
                      </td>
                    </tr>
                  );
                }
                const isBold = row.type === 'bold';
                const isPct  = row.type === 'pct';
                const bg     = isBold ? '#f0fdf4' : '#ffffff';
                return (
                  <tr key={i} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor:bg }}>
                    <td className={`sticky left-0 z-10 px-4 py-2 whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors ${
                      isBold ? 'font-bold text-gray-900' : isPct ? 'pl-8 text-gray-400 italic' : 'text-gray-700'
                    }`} style={{ backgroundColor:bg }}>
                      {row.label}
                    </td>
                    {dailyCols.map((col, ci) => {
                      if (col.type === 'day') {
                        const todayKey = `${todayYear}-${String(todayMonth).padStart(2,'0')}-${String(todayDay).padStart(2,'0')}`;
                        const isCurDay = col.dateKey === todayKey;
                        return (
                          <td key={ci} className={`py-2 text-right tabular-nums ${isBold ? 'font-bold' : ''}`}
                            style={{ paddingLeft:4, paddingRight:8, backgroundColor: isCurDay ? 'rgba(59,130,246,0.04)' : undefined }}>
                            {renderDayCell(row, map[col.dateKey] ?? null)}
                          </td>
                        );
                      } else {
                        const present = col.wDateKeys.filter(k => map[k]);
                        const wAgg = present.length > 0
                          ? present.reduce<DayAgg>((acc, k) => addAgg(acc, map[k]), { ...EMPTY_AGG })
                          : null;
                        return (
                          <td key={ci} className={`py-2 text-right tabular-nums ${isBold ? 'font-bold' : ''}`}
                            style={{ paddingLeft:4, paddingRight:6, backgroundColor:'#fffbeb', borderLeft:'1px solid #fde68a', borderRight:'1px solid #fde68a' }}>
                            {isPct ? <span className="text-gray-300">—</span> : renderDayCell(row, wAgg)}
                          </td>
                        );
                      }
                    })}
                    <td className={`py-2 text-right tabular-nums border-l border-gray-200 ${isBold ? 'font-bold' : ''}`}
                      style={{ paddingLeft:4, paddingRight:8 }}>
                      {isPct || !mTotal
                        ? <span className="text-gray-300">—</span>
                        : renderDayCell(row, mTotal)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          );

          return (
            <div className="shrink-0 flex flex-col border border-gray-200 rounded-xl overflow-hidden shadow-sm" style={{ height: 'calc(100vh - 280px)', minHeight: 480 }}>
              <div ref={dailyScrollRef} className="flex-1 min-h-0 overflow-x-scroll overflow-y-auto scrollbar-always">
                <table className="text-xs border-collapse" style={{ minWidth: LABEL_W + (dailyCols.length + 1) * COL_W_D }}>
                  {/* Sticky column header */}
                  <thead className="sticky top-0 z-30">
                    <tr style={{ backgroundColor:'#111827' }}>
                      <th className="sticky left-0 z-20 px-4 py-3 text-left text-xs font-semibold text-gray-400 uppercase tracking-wider whitespace-nowrap border-r border-gray-700"
                        style={{ backgroundColor:'#111827', minWidth:LABEL_W, width:LABEL_W }}>
                        METRIC / DAY · Q{quarter} {year}
                      </th>
                      {dailyCols.map((col, ci) => {
                        if (col.type === 'day') {
                          const todayKey   = `${todayYear}-${String(todayMonth).padStart(2,'0')}-${String(todayDay).padStart(2,'0')}`;
                          const hasData    = !!totalMap[col.dateKey];
                          const isCurDay   = col.dateKey === todayKey;
                          const isSun      = col.dow === 'Sun';
                          const isClosed   = closureSet.has(`lunch:${col.dateKey}`) && closureSet.has(`dinner:${col.dateKey}`);
                          return (
                            <th key={ci}
                              onClick={() => setActiveDayKey(col.dateKey)}
                              {...(isCurDay ? { 'data-today': 'true' } : {})}
                              className="py-2 text-right font-bold whitespace-nowrap tabular-nums cursor-pointer select-none"
                              title={`Click to edit/delete data for ${col.dateKey}`}
                              style={{ minWidth:COL_W_D, width:COL_W_D, paddingLeft:4, paddingRight:8,
                                color: isClosed ? '#f87171' : isCurDay ? '#ffffff' : hasData ? '#93c5fd' : '#4b5563',
                                backgroundColor: activeDayKey === col.dateKey ? 'rgba(99,102,241,0.25)' : isClosed ? 'rgba(239,68,68,0.12)' : undefined,
                                borderBottom: isCurDay ? '2px solid #3b82f6' : isSun ? '2px solid #7c3aed' : isClosed ? '2px solid #ef4444' : 'none',
                                borderLeft: col.day === 1 && col.month !== QUARTER_MONTHS[quarter-1][0] ? '2px solid #4b5563' : undefined,
                                borderRight: isSun ? '1px solid #374151' : undefined }}>
                              <div style={{ fontSize:9, fontWeight:600, marginBottom:1 }}>
                                {isClosed ? '🚫' : col.dow}
                              </div>
                              <div>{col.day} {MONTHS[col.month-1]}</div>
                            </th>
                          );
                        } else {
                          return (
                            <th key={ci} className="py-2 text-right font-bold whitespace-nowrap tabular-nums"
                              style={{ minWidth:COL_W_D, width:COL_W_D, paddingLeft:4, paddingRight:8,
                                color:'#fbbf24', backgroundColor:'#1c1917',
                                borderLeft:'1px solid #374151', borderRight:'1px solid #374151' }}>
                              <div style={{ fontSize:9, fontWeight:400, opacity:0.6, marginBottom:1 }}>WEEK</div>
                              <div>{col.label}</div>
                            </th>
                          );
                        }
                      })}
                      <th className="py-2 text-right font-bold whitespace-nowrap border-l border-gray-700"
                        style={{ minWidth:COL_W_D+8, paddingLeft:4, paddingRight:8, color:'#e5e7eb' }}>
                        <div style={{ fontSize:9, fontWeight:400, opacity:0.55, marginBottom:1 }}>TOTAL</div>
                        <div>Q{quarter}</div>
                      </th>
                    </tr>
                  </thead>

                  {/* ── Summary P&L ── */}
                  <tbody>
                    {plSection === 'summary' && sectionBannerRow('1) Summary')}
                    {(() => {
                      const todayKey = `${todayYear}-${String(todayMonth).padStart(2,'0')}-${String(todayDay).padStart(2,'0')}`;

                      // Render a standard POS net-revenue row (with forecast support)
                      /**
                       * @param compact in the Summary every source is one row of the same
                       *   size; the detail section below keeps the roomier form.
                       */
                      const posRow = (label: string, posMap: typeof lunchMap, fcastMap: Record<string,number>, qTotal: typeof lunchQtrTotal, shift?: 'lunch' | 'dinner', compact = false) => {
                        const padY  = compact ? 'py-1' : 'py-2';
                        const small = compact ? ' text-[11px]' : '';
                        const hasFcast    = Object.keys(fcastMap).length > 0;
                        const qActualSum  = qTotal?.netTotal ?? 0;
                        const qFcastRem   = hasFcast ? dailyCols.filter(c => c.type === 'day' && c.dateKey >= todayKey && !(posMap as any)[c.dateKey]).reduce((s, c) => s + (fcastMap[(c as any).dateKey] ?? 0), 0) : 0;
                        const qDisplayVal = qActualSum + qFcastRem;
                        const qHasMix     = qActualSum > 0 && qFcastRem > 0;
                        return (
                          <tr key={`${shift ?? 'day'}-${label}`} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor:'#ffffff' }}>
                            <td className={`sticky left-0 z-10 ${compact ? 'pl-8 pr-4' : 'px-4'} ${padY} whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors ${compact ? 'text-[11px] text-gray-600' : 'text-gray-700'}`} style={{ backgroundColor:'#ffffff' }}>{label}</td>
                            {dailyCols.map((col, ci) => {
                              if (col.type === 'day') {
                                const isFuture = col.dateKey >= todayKey;
                                const actual   = posMap[col.dateKey]?.netTotal ?? 0;
                                const fcast    = fcastMap[col.dateKey] ?? null;
                                const hasActual = actual > 0;
                                const showFcast = !hasActual && isFuture && fcast !== null && fcast > 0;
                                const notes = shiftComments[`${shift ?? 'day'}:${col.dateKey}`];
                                return (
                                  <td key={ci} className={`${padY} text-right tabular-nums${small}`} style={{ paddingLeft:4, paddingRight:8, ...colStyle(shift, col.dateKey) }}>
                                    {/* A comment on the shift: a marker, with the note on hover — open the day to read it. */}
                                    {notes && <span title={notes.join('\n')} className="mr-1 cursor-help text-[10px]">💬</span>}
                                    {hasActual ? <span className="text-blue-700">{fmtNum(actual)}</span>
                                      : showFcast ? <span className="text-amber-500 italic text-[10px]">{fmtNum(fcast!)}</span>
                                      : <span className="text-gray-300">—</span>}
                                  </td>
                                );
                              } else {
                                const wActual = col.wDateKeys.filter(k => (posMap[k]?.netTotal ?? 0) > 0).reduce((s, k) => s + (posMap[k].netTotal ?? 0), 0);
                                const wFcast  = hasFcast ? col.wDateKeys.filter(k => !posMap[k] && k >= todayKey).reduce((s, k) => s + (fcastMap[k] ?? 0), 0) : 0;
                                const wTotal  = wActual + wFcast;
                                const wMix    = wActual > 0 && wFcast > 0;
                                return (
                                  <td key={ci} className={`${padY} text-right tabular-nums${small}`} style={{ paddingLeft:4, paddingRight:6, backgroundColor:'#fffbeb', borderLeft:'1px solid #fde68a', borderRight:'1px solid #fde68a' }}>
                                    {wTotal > 0 ? <span className={wMix ? 'text-amber-600' : 'text-blue-700'}>{fmtNum(wTotal)}</span> : <span className="text-gray-300">—</span>}
                                  </td>
                                );
                              }
                            })}
                            <td className={`${padY} text-right tabular-nums${small} border-l border-gray-200`} style={{ paddingLeft:4, paddingRight:8 }}>
                              {qDisplayVal > 0 ? <span className={qHasMix ? 'text-amber-600' : 'text-blue-700'}>{fmtNum(qDisplayVal)}</span> : <span className="text-gray-300">—</span>}
                            </td>
                          </tr>
                        );
                      };

                      // Render a Bills row (large-group invoices, no forecast)
                      const billsRow = (label: string, billsMap: Record<string,number>, shift?: 'lunch' | 'dinner', compact = false) => {
                        const padY  = compact ? 'py-1' : 'py-2';
                        const small = compact ? ' text-[11px]' : '';
                        const qBills = Object.entries(billsMap).filter(([k]) => dailyCols.some(c => c.type === 'day' && (c as any).dateKey === k)).reduce((s, [,v]) => s + v, 0);
                        return (
                          <tr key={label} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor: '#ffffff' }}>
                            <td className={`sticky left-0 z-10 ${compact ? 'pl-8 pr-4' : 'px-4'} ${padY} whitespace-nowrap border-r border-gray-100 bg-white group-hover:bg-gray-50 transition-colors ${compact ? 'text-[11px] text-gray-600' : 'text-gray-700'}`}>{label}</td>
                            {dailyCols.map((col, ci) => {
                              if (col.type === 'day') {
                                const val = billsMap[col.dateKey] ?? 0;
                                return (
                                  <td key={ci} className={`${padY} text-right tabular-nums${small}`} style={{ paddingLeft:4, paddingRight:8, ...colStyle(shift, col.dateKey) }}>
                                    {val > 0 ? <span className="text-blue-600">{fmtNum(val)}</span> : <span className="text-gray-300">—</span>}
                                  </td>
                                );
                              } else {
                                const wTotal = col.wDateKeys.reduce((s, k) => s + (billsMap[k] ?? 0), 0);
                                return (
                                  <td key={ci} className={`${padY} text-right tabular-nums${small}`} style={{ paddingLeft:4, paddingRight:6, backgroundColor:'#fffbeb', borderLeft:'1px solid #fde68a', borderRight:'1px solid #fde68a' }}>
                                    {wTotal > 0 ? <span className="text-blue-600">{fmtNum(wTotal)}</span> : <span className="text-gray-300">—</span>}
                                  </td>
                                );
                              }
                            })}
                            <td className={`${padY} text-right tabular-nums${small} border-l border-gray-200`} style={{ paddingLeft:4, paddingRight:8 }}>
                              {qBills > 0 ? <span className="text-blue-600">{fmtNum(qBills)}</span> : <span className="text-gray-300">—</span>}
                            </td>
                          </tr>
                        );
                      };

                      /* Render a bold combined total row: POS actual or forecast, plus Bills,
                         plus whatever the old Simply partner delivered before May 2026 — that
                         revenue was real, so it stays in the historic totals. */
                      const totalRow = (label: string, posMap: typeof lunchMap, fcastMap: Record<string,number>, delivMap: Record<string,number>, qTotal: typeof lunchQtrTotal, bg: string, color: string, billsMap: Record<string,number> = {}, shift?: 'lunch' | 'dinner') => {
                        const hasFcast   = Object.keys(fcastMap).length > 0;
                        const qPosActual = qTotal?.netTotal ?? 0;
                        const qDel       = Object.entries(delivMap).filter(([k]) => dailyCols.some(c => c.type === 'day' && (c as any).dateKey === k)).reduce((s, [,v]) => s + v, 0);
                        const qBills     = Object.entries(billsMap).filter(([k]) => dailyCols.some(c => c.type === 'day' && (c as any).dateKey === k)).reduce((s, [,v]) => s + v, 0);
                        const qFcastRem  = hasFcast ? dailyCols.filter(c => c.type === 'day' && (c as any).dateKey >= todayKey && !(posMap as any)[(c as any).dateKey]).reduce((s, c) => s + (fcastMap[(c as any).dateKey] ?? 0), 0) : 0;
                        const qDisplayVal = qPosActual + qDel + qBills + qFcastRem;
                        const qHasMix    = (qPosActual + qDel + qBills) > 0 && qFcastRem > 0;
                        return (
                          <tr key={label} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor: bg }}>
                            <td className="sticky left-0 z-10 px-4 py-2 whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors font-bold" style={{ backgroundColor: bg, color }}>{label}</td>
                            {dailyCols.map((col, ci) => {
                              if (col.type === 'day') {
                                const isFuture   = col.dateKey >= todayKey;
                                const posActual  = posMap[col.dateKey]?.netTotal ?? 0;
                                const simply     = delivMap[col.dateKey] ?? 0;
                                const bills      = billsMap[col.dateKey] ?? 0;
                                const obFcast    = !posActual && isFuture ? (fcastMap[col.dateKey] ?? 0) : 0;
                                const actuals    = posActual + simply + bills;
                                const forecasts  = obFcast;
                                const displayVal = actuals + forecasts;
                                const hasActual  = actuals > 0;
                                const hasMix     = actuals > 0 && forecasts > 0;
                                const allFcast   = actuals === 0 && forecasts > 0;
                                return (
                                  <td key={ci} className="py-2 text-right tabular-nums font-bold" style={{ paddingLeft:4, paddingRight:8, ...colStyle(shift, col.dateKey) }}>
                                    {displayVal > 0
                                      ? hasMix
                                        ? <span className="text-amber-500 italic text-[10px]">{fmtNum(displayVal)}</span>
                                        : allFcast
                                          ? <span className="text-amber-500 italic text-[10px]">{fmtNum(displayVal)}</span>
                                          : <span style={{ color }}>{fmtNum(displayVal)}</span>
                                      : <span className="text-gray-300">—</span>}
                                  </td>
                                );
                              } else {
                                const wPosActual   = col.wDateKeys.filter(k => (posMap[k]?.netTotal ?? 0) > 0).reduce((s, k) => s + (posMap[k].netTotal ?? 0), 0);
                                const wSimply      = col.wDateKeys.reduce((s, k) => s + (delivMap[k] ?? 0), 0);
                                const wBills       = col.wDateKeys.reduce((s, k) => s + (billsMap[k] ?? 0), 0);
                                const wFcast       = hasFcast ? col.wDateKeys.filter(k => !posMap[k] && k >= todayKey).reduce((s, k) => s + (fcastMap[k] ?? 0), 0) : 0;
                                const wActuals     = wPosActual + wSimply + wBills;
                                const wForecasts   = wFcast;
                                const wTotal       = wActuals + wForecasts;
                                const wMix         = wActuals > 0 && wForecasts > 0;
                                return (
                                  <td key={ci} className="py-2 text-right tabular-nums font-bold" style={{ paddingLeft:4, paddingRight:6, backgroundColor:'#fffbeb', borderLeft:'1px solid #fde68a', borderRight:'1px solid #fde68a' }}>
                                    {wTotal > 0 ? <span style={{ color: wMix ? '#d97706' : color }}>{fmtNum(wTotal)}</span> : <span className="text-gray-300">—</span>}
                                  </td>
                                );
                              }
                            })}
                            <td className="py-2 text-right tabular-nums font-bold border-l border-gray-200" style={{ paddingLeft:4, paddingRight:8 }}>
                              {qDisplayVal > 0 ? <span style={{ color: qHasMix ? '#d97706' : color }}>{fmtNum(qDisplayVal)}</span> : <span className="text-gray-300">—</span>}
                            </td>
                          </tr>
                        );
                      };

                      // Render a lightweight metric row (guests or per-guest value, no forecast)
                      const fmtPG = (v: number) =>
                        new Intl.NumberFormat('de-DE', { style:'currency', currency:'EUR', minimumFractionDigits:2, maximumFractionDigits:2 }).format(v);

                      // ── Inline booking cell ──────────────────────────────
                      const bookingCell = (date: string, shift: 'lunch' | 'dinner', field: 'bookings' | 'walk_ins', value: number | null, fromOpenTable = false) => {
                        const isEditing = editingBookingCell?.date === date && editingBookingCell?.shift === shift && editingBookingCell?.field === field;
                        if (isEditing) {
                          return (
                            <input
                              autoFocus
                              type="number" min="0"
                              value={editingBookingCell.draft}
                              onChange={e => setEditingBookingCell(prev => prev ? { ...prev, draft: e.target.value } : prev)}
                              onBlur={() => saveBooking(date, shift, field, editingBookingCell.draft)}
                              onKeyDown={e => {
                                if (e.key === 'Enter') saveBooking(date, shift, field, editingBookingCell.draft);
                                if (e.key === 'Escape') setEditingBookingCell(null);
                              }}
                              className="w-full text-right text-[11px] bg-transparent border-b border-blue-400 outline-none tabular-nums"
                              style={{ padding: '0 8px 0 4px' }}
                            />
                          );
                        }
                        return (
                          <span
                            onClick={() => setEditingBookingCell({ date, shift, field, draft: value != null ? String(value) : '' })}
                            className="cursor-text block w-full text-right tabular-nums text-[11px] hover:bg-indigo-50/60 rounded"
                            style={{ padding: '0 8px 0 4px', minHeight: 16 }}
                            title={fromOpenTable ? 'Booked covers from OpenTable — click to override' : 'Click to edit'}
                          >
                            {value != null && value > 0
                              ? <span className={fromOpenTable ? 'text-blue-500 font-medium' : 'text-indigo-500 font-medium'}>{fmtNum(value)}</span>
                              : <span className="text-gray-200">—</span>}
                          </span>
                        );
                      };

                      const bookingsRow = (label: string, bMap: Record<string, number>, shift: 'lunch' | 'dinner', qTotal: number, otMap: Record<string, number> = {}) => (
                        <tr key={label} className="border-b border-indigo-100 hover:bg-indigo-50/30 group" style={{ backgroundColor: '#f5f3ff' }}>
                          <td className="sticky left-0 z-10 px-4 py-0.5 whitespace-nowrap border-r border-indigo-100 bg-[#f5f3ff] group-hover:bg-indigo-50/30 transition-colors text-[11px] text-indigo-400 italic">{label}</td>
                          {dailyCols.map((col, ci) => {
                            if (col.type === 'day') {
                              return (
                                <td key={ci} className="py-0.5 tabular-nums" style={{ paddingLeft:0, paddingRight:0, ...colStyle(shift, col.dateKey) }}>
                                  {bookingCell(col.dateKey, shift, 'bookings', bMap[col.dateKey] ?? null, otMap[col.dateKey] != null)}
                                </td>
                              );
                            } else {
                              const wVal = col.wDateKeys.reduce((s, k) => s + (bMap[k] ?? 0), 0);
                              return (
                                <td key={ci} className="py-1 text-right tabular-nums text-[11px]" style={{ paddingLeft:4, paddingRight:6, backgroundColor:'#fffbeb', borderLeft:'1px solid #fde68a', borderRight:'1px solid #fde68a' }}>
                                  {wVal > 0 ? <span className="text-gray-500">{fmtNum(wVal)}</span> : <span className="text-gray-200">—</span>}
                                </td>
                              );
                            }
                          })}
                          <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft:4, paddingRight:8 }}>
                            {qTotal > 0 ? <span className="text-gray-600 font-medium">{fmtNum(qTotal)}</span> : <span className="text-gray-200">—</span>}
                          </td>
                        </tr>
                      );

                      const walkInsRow = (label: string, wMap: Record<string, number>, bMap: Record<string, number>, shift: 'lunch' | 'dinner', qTotal: number) => (
                        <tr key={label} className="border-b border-purple-100 hover:bg-purple-50/20 group" style={{ backgroundColor: '#faf5ff' }}>
                          <td className="sticky left-0 z-10 px-4 py-0.5 whitespace-nowrap border-r border-purple-100 bg-[#faf5ff] group-hover:bg-purple-50/20 transition-colors text-[11px] text-purple-400 italic">{label}</td>
                          {dailyCols.map((col, ci) => {
                            if (col.type === 'day') {
                              const isFuture = col.dateKey > todayKey;
                              const val = wMap[col.dateKey] ?? null;
                              return (
                                <td key={ci} className="py-0.5 tabular-nums" style={{ paddingLeft:0, paddingRight:0, ...colStyle(shift, col.dateKey) }}>
                                  {isFuture
                                    ? bookingCell(col.dateKey, shift, 'walk_ins', val)
                                    : val != null
                                      ? <span className="block w-full text-right text-[11px] text-gray-400 italic tabular-nums" style={{ padding: '0 8px 0 4px' }}>{fmtNum(val)}</span>
                                      : bMap[col.dateKey] != null
                                        ? <span className="block w-full text-right text-[11px] text-gray-300 tabular-nums" style={{ padding: '0 8px 0 4px' }}>0</span>
                                        : <span className="block w-full text-right text-[11px] text-gray-200 tabular-nums" style={{ padding: '0 8px 0 4px' }}>—</span>}
                                </td>
                              );
                            } else {
                              const wVal = col.wDateKeys.reduce((s, k) => s + (wMap[k] ?? 0), 0);
                              return (
                                <td key={ci} className="py-1 text-right tabular-nums text-[11px]" style={{ paddingLeft:4, paddingRight:6, backgroundColor:'#fffbeb', borderLeft:'1px solid #fde68a', borderRight:'1px solid #fde68a' }}>
                                  {wVal > 0 ? <span className="text-gray-500">{fmtNum(wVal)}</span> : <span className="text-gray-200">—</span>}
                                </td>
                              );
                            }
                          })}
                          <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft:4, paddingRight:8 }}>
                            {qTotal > 0 ? <span className="text-gray-600 font-medium">{fmtNum(qTotal)}</span> : <span className="text-gray-200">—</span>}
                          </td>
                        </tr>
                      );

                      /* ── Net sales block (placeholders) ──────────────────────────────
                         Rows and labels only for now — every cell renders an em dash until
                         the figures behind them are wired up. Column structure mirrors
                         metricRow so they line up with the rest of the table. */
                      const emptyCells = (shift?: 'lunch' | 'dinner') => (
                        <>
                          {dailyCols.map((col, ci) => (
                            <td key={ci} className="py-1 text-right tabular-nums text-[11px]"
                              style={col.type === 'day'
                                ? { paddingLeft: 4, paddingRight: 8, ...colStyle(shift, col.dateKey) }
                                : { paddingLeft: 4, paddingRight: 6, backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' }}>
                              <span className="text-gray-200">—</span>
                            </td>
                          ))}
                          <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft: 4, paddingRight: 8 }}>
                            <span className="text-gray-200">—</span>
                          </td>
                        </>
                      );

                      /** A "Net sales - Lunch/Dinner" heading row. */
                      const netSalesHeaderRow = (label: string, shift?: 'lunch' | 'dinner') => (
                        <tr key={label} className="border-b border-gray-200 hover:bg-gray-50/60 group" style={{ backgroundColor: '#eef2ff' }}>
                          <td className="sticky left-0 z-10 px-4 py-1.5 whitespace-nowrap border-r border-gray-100 bg-[#eef2ff] group-hover:bg-gray-50 transition-colors text-xs font-bold text-gray-800">{label}</td>
                          {emptyCells(shift)}
                        </tr>
                      );

                      /**
                       * A revenue source with figures behind it, laid out exactly like the
                       * placeholder rows so a wired-up source does not shift the block.
                       */
                      const netSalesValueRow = (label: string, map: Record<string, number>, shift?: 'lunch' | 'dinner', forecast = false) => {
                        const qTotal = Object.entries(map)
                          .filter(([k]) => dailyCols.some(c => c.type === 'day' && (c as { dateKey?: string }).dateKey === k))
                          .reduce((sum, [, v]) => sum + v, 0);
                        const show = (v: number) => v === 0
                          ? <span className="text-gray-300">—</span>
                          : <span className={forecast ? 'text-orange-500 italic' : 'text-blue-600'}>{fmtNum(v)}</span>;
                        return (
                          <tr key={`${shift ?? 'day'}-${label}`} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor: '#ffffff' }}>
                            <td className={`sticky left-0 z-10 px-4 py-1 whitespace-nowrap border-r border-gray-100 bg-white group-hover:bg-gray-50 transition-colors text-[11px] pl-8 ${forecast ? 'text-orange-500 italic' : 'text-gray-600'}`}>{label}</td>
                            {dailyCols.map((col, ci) => {
                              if (col.type === 'day') {
                                /* A shift's forecast can be overridden by hand — one restaurant at a
                                   time, from today on, while the till has not yet reported it. */
                                const dk = col.dateKey;
                                const editable = forecast && !!shift && !isGroup && dk >= todayKey && !closureSet.has(`${shift}:${dk}`)
                                  && !(shift === 'lunch' ? lunchMap : dinnerMap)[dk];
                                const editing = editable && salesFcstEdit?.date === dk && salesFcstEdit.shift === shift;
                                return (
                                  <td key={ci} className="py-1 text-right tabular-nums text-[11px]"
                                    style={{ paddingLeft: 4, paddingRight: 8, ...colStyle(shift, dk) }}>
                                    {editing ? (
                                      <span className="inline-flex items-center gap-1">
                                        <input autoFocus type="text" inputMode="decimal" value={salesFcstEdit!.draft}
                                          onChange={e => setSalesFcstEdit(x => x ? { ...x, draft: e.target.value } : x)}
                                          onKeyDown={e => {
                                            if (e.key === 'Enter') void saveSalesFcst(dk, shift!, salesFcstEdit!.draft);
                                            if (e.key === 'Escape') setSalesFcstEdit(null);
                                          }}
                                          className="w-16 text-right text-[11px] border border-orange-300 rounded px-1 outline-none focus:ring-1 focus:ring-orange-400" />
                                        <button onClick={() => void saveSalesFcst(dk, shift!, salesFcstEdit!.draft)}
                                          className="text-[10px] font-semibold text-white bg-orange-500 hover:bg-orange-600 rounded px-1.5 py-0.5">Save</button>
                                      </span>
                                    ) : editable ? (
                                      <button onClick={() => setSalesFcstEdit({ date: dk, shift: shift!, draft: String(Math.round(map[dk] ?? 0)) })}
                                        title="Click to override this shift's forecast"
                                        className="hover:bg-orange-50 rounded px-1 cursor-text">
                                        {map[dk] ? show(map[dk]) : <span className="text-orange-300">+ add</span>}
                                      </button>
                                    ) : show(map[dk] ?? 0)}
                                  </td>
                                );
                              }
                              return (
                                <td key={ci} className="py-1 text-right tabular-nums text-[11px]"
                                  style={{ paddingLeft: 4, paddingRight: 6, backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' }}>
                                  {show(col.wDateKeys.reduce((sum, k) => sum + (map[k] ?? 0), 0))}
                                </td>
                              );
                            })}
                            <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft: 4, paddingRight: 8 }}>
                              {show(qTotal)}
                            </td>
                          </tr>
                        );
                      };

                      /** The bold "Total net sales" row closing a block. */
                      /**
                       * Every channel's net sales for one day, added up.
                       *
                       * Orderbird follows the same actual-or-forecast rule its own row
                       * uses, so the total always equals what is printed above it rather
                       * than a second opinion computed from different inputs. Sources with
                       * no data yet contribute nothing.
                       */
                      const netSalesTotalMap = (
                        posMap: typeof lunchMap, fcastMap: Record<string, number>,
                        webshopNet: Record<string, number>, woltNet: Record<string, number>,
                        billsMap: Record<string, number>, lieferandoNet: Record<string, number> = {},
                        salesForecast: Record<string, number> = {},
                        tgtgNet: Record<string, number> = {},
                      ) => {
                        const m: Record<string, number> = {};
                        for (const col of dailyCols) {
                          if (col.type !== 'day') continue;
                          const k = col.dateKey;
                          const actual = posMap[k]?.netTotal ?? 0;
                          const orderbird = actual > 0
                            ? actual
                            : (k >= todayKey ? (fcastMap[k] ?? 0) : 0);
                          const total = orderbird + (webshopNet[k] ?? 0) + (woltNet[k] ?? 0) + (lieferandoNet[k] ?? 0) + (billsMap[k] ?? 0)
                            + (salesForecast[k] ?? 0) + (tgtgNet[k] ?? 0);
                          if (total !== 0) m[k] = total;
                        }
                        return m;
                      };

                      /** The bold "Total net sales" row closing a block. */
                      const netSalesTotalRow = (
                        key: string, label: string, map: Record<string, number>, shift?: 'lunch' | 'dinner',
                      ) => {
                        const qTotal = Object.entries(map)
                          .filter(([k]) => dailyCols.some(c => c.type === 'day' && (c as { dateKey?: string }).dateKey === k))
                          .reduce((sum, [, v]) => sum + v, 0);
                        const show = (v: number) => v === 0
                          ? <span className="text-gray-300">—</span>
                          : <span className="text-[#1B5E20] font-bold">{fmtNum(v)}</span>;
                        return (
                          <tr key={key} className="border-b-2 border-gray-200 hover:bg-gray-50/60 group" style={{ backgroundColor: '#f0fdf4' }}>
                            <td className="sticky left-0 z-10 px-4 py-1.5 whitespace-nowrap border-r border-gray-100 bg-[#f0fdf4] group-hover:bg-gray-50 transition-colors text-xs font-bold text-[#1B5E20]">{label}</td>
                            {dailyCols.map((col, ci) => {
                              const value = col.type === 'day'
                                ? (map[col.dateKey] ?? 0)
                                : col.wDateKeys.reduce((sum, k) => sum + (map[k] ?? 0), 0);
                              return (
                                <td key={ci} className="py-1.5 text-right tabular-nums text-[11px]"
                                  style={col.type === 'day'
                                    ? { paddingLeft: 4, paddingRight: 8, ...colStyle(shift, col.dateKey) }
                                    : { paddingLeft: 4, paddingRight: 6, backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' }}>
                                  {show(value)}
                                </td>
                              );
                            })}
                            <td className="py-1.5 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft: 4, paddingRight: 8 }}>
                              {show(qTotal)}
                            </td>
                          </tr>
                        );
                      };

                      /** Customers of one channel. Orange where any day in it is an estimate. */
                      const customerRow = (label: string, channel: 'orderbird' | 'webshop' | 'wolt' | 'lieferando' | 'bills' | 'forecast', sh: 'lunch' | 'dinner' | 'day') => {
                        const map = customerMaps[sh][channel];
                        const shift = sh === 'day' ? undefined : sh;
                        const isFcst = channel === 'forecast';
                        const days = dailyCols.flatMap(c => (c.type === 'day' ? [c.dateKey] : []));
                        const cell = (keys: string[]) => {
                          const v = keys.reduce((t, k) => t + (map[k] ?? 0), 0);
                          if (!v) return <span className="text-gray-300">—</span>;
                          const est = keys.some(k => customerMaps.estimated.has(`${channel}|${k}|${sh}`));
                          return (
                            <span className={isFcst ? 'text-orange-500 italic' : est ? 'text-orange-500' : 'text-blue-600'}
                              title={est ? 'Estimated from the order value' : undefined}>{fmtNum(v)}</span>
                          );
                        };
                        return (
                          <tr key={`customers-${sh}-${channel}`} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor: '#ffffff' }}>
                            <td className={`sticky left-0 z-10 px-4 py-1 whitespace-nowrap border-r border-gray-100 bg-white group-hover:bg-gray-50 transition-colors text-[11px] pl-8 ${isFcst ? 'text-orange-500 italic' : 'text-gray-600'}`}>{label}</td>
                            {dailyCols.map((col, ci) => (
                              <td key={ci} className="py-1 text-right tabular-nums text-[11px]"
                                style={col.type === 'day'
                                  ? { paddingLeft: 4, paddingRight: 8, ...colStyle(shift, col.dateKey) }
                                  : { paddingLeft: 4, paddingRight: 6, backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' }}>
                                {cell(col.type === 'day' ? [col.dateKey] : col.wDateKeys)}
                              </td>
                            ))}
                            <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft: 4, paddingRight: 8 }}>{cell(days)}</td>
                          </tr>
                        );
                      };
                      const customerBlock = (title: string, sh: 'lunch' | 'dinner' | 'day') => {
                        const shift = sh === 'day' ? undefined : sh;
                        return (
                          <Fragment key={`customers-${sh}`}>
                            {netSalesHeaderRow(`Customers · ${title}`, shift)}
                            {customerRow('Orderbird', 'orderbird', sh)}
                            {customerRow('Webshop', 'webshop', sh)}
                            {customerRow('Wolt', 'wolt', sh)}
                            {customerRow('Lieferando', 'lieferando', sh)}
                            {customerRow('Bills', 'bills', sh)}
                            {customerRow('Forecast (not yet reported)', 'forecast', sh)}
                            {netSalesTotalRow(`total-customers-${sh}`, `Total customers · ${sh === 'day' ? 'All day' : title}`, customerMaps[sh].total, shift)}
                            {netSalesSpacerRow(`customers-gap-${sh}`)}
                          </Fragment>
                        );
                      };

                      /** Visual gap between the two blocks. */
                      const netSalesSpacerRow = (key: string) => (
                        <tr key={key}><td colSpan={totalCols} style={{ height: 10, backgroundColor: '#f9fafb' }} /></tr>
                      );


                      // Lunch + Dinner per date, for the all-day block.
                      const orderbirdDayMap = (() => {
                        const m: Record<string, { netTotal: number }> = {};
                        for (const [k, v] of Object.entries(lunchMap))  m[k] = { netTotal: (m[k]?.netTotal ?? 0) + ((v as any)?.netTotal ?? 0) };
                        for (const [k, v] of Object.entries(dinnerMap)) m[k] = { netTotal: (m[k]?.netTotal ?? 0) + ((v as any)?.netTotal ?? 0) };
                        return m as unknown as typeof lunchMap;
                      })();
                      const withoutSalesFcst = (m: Record<string, number>, sh: 'lunch' | 'dinner') =>
                        Object.fromEntries(Object.entries(m).filter(([k]) => !(k in salesFcst[sh])));
                      const obLunchFcst  = withoutSalesFcst(lunchForecastMap, 'lunch');
                      const obDinnerFcst = withoutSalesFcst(dinnerForecastMap, 'dinner');
                      const orderbirdDayForecast: Record<string, number> = (() => {
                        const m: Record<string, number> = {};
                        for (const [k, v] of Object.entries(obLunchFcst))  m[k] = (m[k] ?? 0) + v;
                        for (const [k, v] of Object.entries(obDinnerFcst)) m[k] = (m[k] ?? 0) + v;
                        return m;
                      })();
                      const orderbirdDayQtr = {
                        netTotal: (lunchQtrTotal?.netTotal ?? 0) + (dinnerQtrTotal?.netTotal ?? 0),
                      } as unknown as typeof lunchQtrTotal;

                      const billsDayMap: Record<string, number> = (() => {
                        const merged: Record<string, number> = {};
                        for (const [k, v] of Object.entries(billsLunchMap))  merged[k] = (merged[k] ?? 0) + v;
                        for (const [k, v] of Object.entries(billsDinnerMap)) merged[k] = (merged[k] ?? 0) + v;
                        return merged;
                      })();


                      // A week's figure per guest is its sales over its guests, so a day counts
                      // by how many guests it had — not every day the same.
                      const perGuestAvg = (days: { value: number; guests: number }[]): number | null => {
                        if (days.length === 0) return null;
                        const guests = days.reduce((t, d) => t + d.guests, 0);
                        return guests > 0
                          ? days.reduce((t, d) => t + d.value * d.guests, 0) / guests
                          : days.reduce((t, d) => t + d.value, 0) / days.length;
                      };
                      const guestsOn = (shift: 'lunch' | 'dinner' | undefined, dk: string) =>
                        (shift === 'dinner' ? dinnerGuestsMap : lunchGuestsMap)[dk] ?? 0;

                      const metricRow = (label: string, valMap: Record<string, number>, qVal: number | null, format: 'count' | 'currency' = 'count', shift?: 'lunch' | 'dinner') => (
                        <tr key={label} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor:'#f8fafc' }}>
                          <td className="sticky left-0 z-10 px-4 py-1 whitespace-nowrap border-r border-gray-100 bg-[#f8fafc] group-hover:bg-gray-50 transition-colors text-[11px] text-gray-400 italic">{label}</td>
                          {dailyCols.map((col, ci) => {
                            if (col.type === 'day') {
                              const val = valMap[col.dateKey] ?? null;
                              return (
                                <td key={ci} className="py-1 text-right tabular-nums text-[11px]" style={{ paddingLeft:4, paddingRight:8, ...colStyle(shift, col.dateKey) }}>
                                  {val != null && val > 0
                                    ? <span className="text-gray-500">{format === 'count' ? fmtNum(val) : fmtPG(val)}</span>
                                    : <span className="text-gray-200">—</span>}
                                </td>
                              );
                            } else {
                              const wKeys = col.wDateKeys.filter(k => valMap[k] != null);
                              const wVal  = format === 'count'
                                ? wKeys.reduce((s, k) => s + valMap[k], 0)
                                : perGuestAvg(wKeys.map(k => ({ value: valMap[k], guests: guestsOn(shift, k) }))) ?? 0;
                              return (
                                <td key={ci} className="py-1 text-right tabular-nums text-[11px]" style={{ paddingLeft:4, paddingRight:6, backgroundColor:'#fffbeb', borderLeft:'1px solid #fde68a', borderRight:'1px solid #fde68a' }}>
                                  {wVal > 0
                                    ? <span className="text-gray-500">{format === 'count' ? fmtNum(wVal) : fmtPG(wVal)}</span>
                                    : <span className="text-gray-200">—</span>}
                                </td>
                              );
                            }
                          })}
                          <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft:4, paddingRight:8 }}>
                            {qVal != null && qVal > 0
                              ? <span className="text-gray-600 font-medium">{format === 'count' ? fmtNum(qVal) : fmtPG(qVal)}</span>
                              : <span className="text-gray-200">—</span>}
                          </td>
                        </tr>
                      );

                      // Inline editable cell for Forecast Guests / Spend per Guest
                      const fcstCell = (date: string, shift: 'lunch' | 'dinner', field: 'est_guests' | 'spend_per_guest', storedVal: number | null, fallbackVal: number | null) => {
                        const isFuture = date >= todayKey;
                        if (!isFuture) return <span className="block w-full text-right text-[11px] text-gray-200 tabular-nums" style={{ padding: '0 8px 0 4px' }}>—</span>;
                        const isEditing = editingFcstCell?.date === date && editingFcstCell?.shift === shift && editingFcstCell?.field === field;
                        if (isEditing) {
                          return (
                            <input
                              autoFocus
                              type="number" min="0" step={field === 'spend_per_guest' ? '0.01' : '1'}
                              value={editingFcstCell.draft}
                              onChange={e => setEditingFcstCell(prev => prev ? { ...prev, draft: e.target.value } : prev)}
                              onBlur={() => saveDailyForecast(date, shift, field, editingFcstCell.draft)}
                              onKeyDown={e => {
                                if (e.key === 'Enter') saveDailyForecast(date, shift, field, editingFcstCell.draft);
                                if (e.key === 'Escape') setEditingFcstCell(null);
                              }}
                              className="w-full text-right text-[11px] bg-transparent border-b border-amber-400 outline-none tabular-nums"
                              style={{ padding: '0 8px 0 4px' }}
                            />
                          );
                        }
                        const displayVal = storedVal ?? fallbackVal;
                        const isDefault  = storedVal == null && fallbackVal != null;
                        const displayStr = displayVal != null ? (field === 'est_guests' ? fmtNum(displayVal) : fmtPG(displayVal)) : null;
                        return (
                          <span
                            onClick={() => setEditingFcstCell({ date, shift, field, draft: storedVal != null ? String(storedVal) : '' })}
                            className="cursor-text block w-full text-right tabular-nums text-[11px] hover:bg-amber-50/60 rounded"
                            style={{ padding: '0 8px 0 4px', minHeight: 16 }}
                            title={isDefault ? 'Default — click to override' : 'Click to edit'}
                          >
                            {displayStr
                              ? <span className={isDefault ? 'text-amber-300' : 'text-amber-600 font-medium'}>{displayStr}</span>
                              : <span className="text-gray-200">—</span>}
                          </span>
                        );
                      };

                      // Dual-mode Est. Guests row: actuals for past dates, dow-default or override for future
                      const estGuestsRow = (label: string, actualMap: Record<string, number>, shift: 'lunch' | 'dinner', qActual: number) => {
                        const fcstSettings = shift === 'lunch' ? lunchFcstSettings : dinnerFcstSettings;
                        const qFcst = dailyCols.filter(c => c.type === 'day' && (c as DayCol).dateKey >= todayKey && !actualMap[(c as DayCol).dateKey])
                          .reduce((s, c) => {
                            const dk = (c as DayCol).dateKey;
                            const stored = dailyFcstMap[`${shift}:${dk}`]?.est_guests;
                            return s + (stored ?? getDowGuests(fcstSettings, dk) ?? 0);
                          }, 0);
                        const qTotal = qActual + qFcst;
                        return (
                          <tr key={label} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor:'#f8fafc' }}>
                            <td className="sticky left-0 z-10 px-4 py-1 whitespace-nowrap border-r border-gray-100 bg-[#f8fafc] group-hover:bg-gray-50 transition-colors text-[11px] text-gray-400 italic">{label}</td>
                            {dailyCols.map((col, ci) => {
                              if (col.type === 'day') {
                                const isCurDay = col.dateKey === todayKey;
                                const isFuture = col.dateKey >= todayKey;
                                const isClosed = closureSet.has(`${shift}:${col.dateKey}`);
                                const actual   = actualMap[col.dateKey] ?? null;
                                if (!isFuture || actual != null || isClosed) {
                                  return (
                                    <td key={ci} className="py-1 text-right tabular-nums text-[11px]" style={{ paddingLeft:4, paddingRight:8, ...colStyle(shift, col.dateKey) }}>
                                      {actual != null && actual > 0 ? <span className="text-gray-500">{fmtNum(actual)}</span> : <span className="text-gray-200">—</span>}
                                    </td>
                                  );
                                }
                                const f = dailyFcstMap[`${shift}:${col.dateKey}`];
                                const storedGuests = f?.est_guests ?? null;
                                const defaultGuests = getDowGuests(fcstSettings, col.dateKey);
                                const displayGuests = storedGuests ?? defaultGuests;
                                const isDefault = storedGuests == null && defaultGuests != null;
                                return (
                                  <td key={ci} className="py-1 text-right tabular-nums text-[11px]" style={{ paddingLeft:4, paddingRight:8, ...colStyle(shift, col.dateKey) }}>
                                    {displayGuests != null && displayGuests > 0
                                      ? <span className={isDefault ? 'text-amber-300' : 'text-amber-600 font-medium'}>{fmtNum(displayGuests)}</span>
                                      : <span className="text-gray-200">—</span>}
                                  </td>
                                );
                              } else {
                                const wActual = col.wDateKeys.reduce((s, k) => s + (actualMap[k] ?? 0), 0);
                                const wFcst   = col.wDateKeys.filter(k => k >= todayKey && !actualMap[k] && !closureSet.has(`${shift}:${k}`)).reduce((s, k) => {
                                  const stored = dailyFcstMap[`${shift}:${k}`]?.est_guests;
                                  return s + (stored ?? getDowGuests(fcstSettings, k) ?? 0);
                                }, 0);
                                const wTotal  = wActual + wFcst;
                                return (
                                  <td key={ci} className="py-1 text-right tabular-nums text-[11px]" style={{ paddingLeft:4, paddingRight:6, backgroundColor:'#fffbeb', borderLeft:'1px solid #fde68a', borderRight:'1px solid #fde68a' }}>
                                    {wTotal > 0 ? <span className="text-gray-500">{fmtNum(wTotal)}</span> : <span className="text-gray-200">—</span>}
                                  </td>
                                );
                              }
                            })}
                            <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft:4, paddingRight:8 }}>
                              {qTotal > 0 ? <span className="text-gray-600 font-medium">{fmtNum(qTotal)}</span> : <span className="text-gray-200">—</span>}
                            </td>
                          </tr>
                        );
                      };

                      // Dual-mode Net Total/Guest row: actuals for past dates, editable spend/guest for future
                      const netPerGuestRow = (label: string, actualMap: Record<string, number>, shift: 'lunch' | 'dinner', defaultSpend: number | null, qMetrics: { guests: number; netFood: number; netDrinks: number }) => {
                        const qActualVal = qMetrics.guests > 0 ? (qMetrics.netFood + qMetrics.netDrinks) / qMetrics.guests : null;
                        return (
                          <tr key={label} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor:'#f8fafc' }}>
                            <td className="sticky left-0 z-10 px-4 py-1 whitespace-nowrap border-r border-gray-100 bg-[#f8fafc] group-hover:bg-gray-50 transition-colors text-[11px] text-gray-400 italic">{label}</td>
                            {dailyCols.map((col, ci) => {
                              if (col.type === 'day') {
                                const isCurDay = col.dateKey === todayKey;
                                const isFuture = col.dateKey >= todayKey;
                                const isClosed = closureSet.has(`${shift}:${col.dateKey}`);
                                const actual   = actualMap[col.dateKey] ?? null;
                                if (!isFuture || actual != null || isClosed) {
                                  return (
                                    <td key={ci} className="py-1 text-right tabular-nums text-[11px]" style={{ paddingLeft:4, paddingRight:8, ...colStyle(shift, col.dateKey) }}>
                                      {actual != null && actual > 0 ? <span className="text-gray-500">{fmtPG(actual)}</span> : <span className="text-gray-200">—</span>}
                                    </td>
                                  );
                                }
                                const f = dailyFcstMap[`${shift}:${col.dateKey}`];
                                return (
                                  <td key={ci} className="py-0.5 tabular-nums" style={{ paddingLeft:0, paddingRight:0, ...colStyle(shift, col.dateKey) }}>
                                    {fcstCell(col.dateKey, shift, 'spend_per_guest', f?.spend_per_guest ?? null, defaultSpend)}
                                  </td>
                                );
                              } else {
                                const fcstGuests = shift === 'lunch' ? lunchFcstSettings : dinnerFcstSettings;
                                const actualVals = col.wDateKeys.filter(k => actualMap[k] > 0).map(k => ({ value: actualMap[k], guests: guestsOn(shift, k) }));
                                const fcstVals   = col.wDateKeys.filter(k => k >= todayKey && !actualMap[k] && !closureSet.has(`${shift}:${k}`)).map(k => {
                                  const f = dailyFcstMap[`${shift}:${k}`];
                                  return { value: f?.spend_per_guest ?? defaultSpend, guests: f?.est_guests ?? getDowGuests(fcstGuests, k) ?? 0 };
                                }).filter((d): d is { value: number; guests: number } => d.value != null);
                                const avg        = perGuestAvg([...actualVals, ...fcstVals]);
                                return (
                                  <td key={ci} className="py-1 text-right tabular-nums text-[11px]" style={{ paddingLeft:4, paddingRight:6, backgroundColor:'#fffbeb', borderLeft:'1px solid #fde68a', borderRight:'1px solid #fde68a' }}>
                                    {avg != null ? <span className="text-gray-500">{fmtPG(avg)}</span> : <span className="text-gray-200">—</span>}
                                  </td>
                                );
                              }
                            })}
                            <td className="py-1 text-right tabular-nums text-[11px] border-l border-gray-200" style={{ paddingLeft:4, paddingRight:8 }}>
                              {qActualVal != null ? <span className="text-gray-600 font-medium">{fmtPG(qActualVal)}</span> : <span className="text-gray-200">—</span>}
                            </td>
                          </tr>
                        );
                      };

                      // Cell style helper — diagonal stripe for closed columns, blue-tint for today
                      const colStyle = (shift: 'lunch' | 'dinner' | undefined, dk: string): React.CSSProperties => {
                        if (shift && closureSet.has(`${shift}:${dk}`)) return {
                          backgroundImage: 'repeating-linear-gradient(-45deg, #e0e3e8 0px, #e0e3e8 1.5px, #f4f5f7 1.5px, #f4f5f7 7px)',
                        };
                        if (dk === todayKey) return { backgroundColor: 'rgba(59,130,246,0.04)' };
                        return {};
                      };

                      return (
                        <>
                          {/* ── Net sales, by source — labels only for now ── */}
                          {plSection === 'summary' && <>
                          {netSalesHeaderRow('Net sales · Lunch', 'lunch')}
                          {posRow('Orderbird', lunchMap, obLunchFcst, lunchQtrTotal, 'lunch', true)}
                          {netSalesValueRow('Webshop', webshopMaps.lunch.net, 'lunch')}
                          {netSalesValueRow('Wolt', woltMaps.lunch.net, 'lunch')}
                          {netSalesValueRow('Lieferando', lieferandoMaps.lunch.net, 'lunch')}
                          {billsRow('Bills', billsLunchMap, 'lunch', true)}
                          {netSalesValueRow('Too Good To Go', tgtgMaps.lunch, 'lunch')}
                          {netSalesValueRow('Forecast (not yet reported)', salesFcst.lunch, 'lunch', true)}
                          {netSalesTotalRow('total-net-sales-lunch', 'Total net sales · Lunch',
                            netSalesTotalMap(lunchMap, obLunchFcst, webshopMaps.lunch.net, woltMaps.lunch.net, billsLunchMap, lieferandoMaps.lunch.net, salesFcst.lunch, tgtgMaps.lunch), 'lunch')}
                          {netSalesSpacerRow('net-sales-gap')}
                          {netSalesHeaderRow('Net sales · Dinner', 'dinner')}
                          {posRow('Orderbird', dinnerMap, obDinnerFcst, dinnerQtrTotal, 'dinner', true)}
                          {netSalesValueRow('Webshop', webshopMaps.dinner.net, 'dinner')}
                          {netSalesValueRow('Wolt', woltMaps.dinner.net, 'dinner')}
                          {netSalesValueRow('Lieferando', lieferandoMaps.dinner.net, 'dinner')}
                          {billsRow('Bills', billsDinnerMap, 'dinner', true)}
                          {netSalesValueRow('Too Good To Go', tgtgMaps.dinner, 'dinner')}
                          {netSalesValueRow('Forecast (not yet reported)', salesFcst.dinner, 'dinner', true)}
                          {netSalesTotalRow('total-net-sales-dinner', 'Total net sales · Dinner',
                            netSalesTotalMap(dinnerMap, obDinnerFcst, webshopMaps.dinner.net, woltMaps.dinner.net, billsDinnerMap, lieferandoMaps.dinner.net, salesFcst.dinner, tgtgMaps.dinner), 'dinner')}
                          {netSalesSpacerRow('net-sales-gap-2')}
                          {netSalesHeaderRow('Net sales · Day')}
                          {posRow('Orderbird', orderbirdDayMap, orderbirdDayForecast, orderbirdDayQtr, undefined, true)}
                          {netSalesValueRow('Webshop', webshopMaps.day.net)}
                          {netSalesValueRow('Wolt', woltMaps.day.net)}
                          {netSalesValueRow('Lieferando', lieferandoMaps.day.net)}
                          {billsRow('Bills', billsDayMap, undefined, true)}
                          {netSalesValueRow('Too Good To Go', tgtgMaps.day)}
                          {netSalesValueRow('Forecast (not yet reported)', salesFcst.day, undefined, true)}
                          {netSalesTotalRow('total-net-sales-day', 'Total net sales · All day',
                            netSalesTotalMap(orderbirdDayMap, orderbirdDayForecast, webshopMaps.day.net, woltMaps.day.net, billsDayMap, lieferandoMaps.day.net, salesFcst.day, tgtgMaps.day))}
                          {netSalesSpacerRow('net-sales-gap-3')}
                          {sectionBannerRow('Customers — one main course = 1, half portion = 0.5 · orange = estimate')}
                          {customerBlock('Lunch', 'lunch')}
                          {customerBlock('Dinner', 'dinner')}
                          {customerBlock('Day', 'day')}
                          </>}

                          {/* ── 2) Orderbird — the detail behind the Orderbird summary rows ── */}
                          {plSection === 'orderbird' && sectionBannerRow('2) Orderbird')}
                          {plSection === 'orderbird' && <>
                          {estGuestsRow('↳ Est. Guests · Lunch',       effectiveLunchGuestsMap,  'lunch', lunchQEffGuests)}
                          {metricRow('↳ Net Food / Guest · Lunch',    lunchNetFoodPGMap,   lunchQMetrics.guests > 0 ? lunchQMetrics.netFood   / lunchQMetrics.guests : null, 'currency', 'lunch')}
                          {metricRow('↳ Net Drinks / Guest · Lunch',  lunchNetDrinksPGMap, lunchQMetrics.guests > 0 ? lunchQMetrics.netDrinks / lunchQMetrics.guests : null, 'currency', 'lunch')}
                          {netPerGuestRow('↳ Net Total / Guest · Lunch', lunchNetTotalPGMap, 'lunch', defaultLunchSpend, lunchQMetrics)}
                          {posRow('☀️  Orderbird · Lunch',  lunchMap,  lunchForecastMap,  lunchQtrTotal, 'lunch')}
                          {totalRow('☀️  Total Lunch',  lunchMap,  lunchForecastMap,  deliveryLunchMap,  lunchQtrTotal,  '#f0fdf4', '#1B5E20', billsLunchMap, 'lunch')}
                          {bookingsRow('↳ Bookings · Dinner',  dinnerBookingsDisplayMap, 'dinner', dinnerQBookings, openTableDinnerMap)}
                          {walkInsRow( '↳ Walk-ins · Dinner', dinnerWalkInsMap, dinnerBookingsMap, 'dinner', dinnerQWalkIns)}
                          {estGuestsRow('↳ Est. Guests · Dinner',      effectiveDinnerGuestsMap, 'dinner', dinnerQEffGuests)}
                          {metricRow('↳ Net Food / Guest · Dinner',   dinnerNetFoodPGMap,   dinnerQMetrics.guests > 0 ? dinnerQMetrics.netFood   / dinnerQMetrics.guests : null, 'currency', 'dinner')}
                          {metricRow('↳ Net Drinks / Guest · Dinner', dinnerNetDrinksPGMap, dinnerQMetrics.guests > 0 ? dinnerQMetrics.netDrinks / dinnerQMetrics.guests : null, 'currency', 'dinner')}
                          {netPerGuestRow('↳ Net Total / Guest · Dinner', dinnerNetTotalPGMap, 'dinner', defaultDinnerSpend, dinnerQMetrics)}
                          {posRow('🌙  Orderbird · Dinner', dinnerMap, dinnerForecastMap, dinnerQtrTotal, 'dinner')}
                          {totalRow('🌙  Total Dinner', dinnerMap, dinnerForecastMap, deliveryDinnerMap, dinnerQtrTotal, '#f0fdf4', '#1B5E20', billsDinnerMap, 'dinner')}
                          {totalRow('∑   Daily Total',  totalMap,  totalForecastMap,  deliveryTotalMap,  totalQtrTotal,  '#f0fdf4', '#1B5E20', billsTotalMap)}
                          </>}
                        </>
                      );
                    })()}
                  </tbody>

                  {plSection === 'orderbird' && (
                    <>
                      <tbody><tr><td colSpan={totalCols} style={{ height: 12, backgroundColor:'#f9fafb' }} /></tr></tbody>
                      {renderBlock(lunchMap,  lunchQtrTotal,  '☀️  Lunch Shift',  '#92400E')}
                      {renderBlock(dinnerMap, dinnerQtrTotal, '🌙  Dinner Shift', '#1E3A5F')}
                      {renderBlock(totalMap,  totalQtrTotal,  '∑   Daily Total',  '#111827')}
                    </>
                  )}

                  {plSection === 'wolt'       && platformTbody('3) Wolt', platformBlocks('wolt', 'Wolt'), woltMaps)}
                  {plSection === 'lieferando' && platformTbody('5) Lieferando', platformBlocks('lieferando', 'Lieferando'), lieferandoMaps)}
                  {plSection === 'webshop' && webshopTbody()}
                </table>
              </div>
              <div className="px-4 py-2.5 bg-gray-50 border-t border-gray-100 flex items-center justify-between">
                <span className="text-xs text-gray-400">
                  {shiftRows.length} shift report{shiftRows.length !== 1 ? 's' : ''} ·{' '}
                  {Object.keys(totalMap).length} day{Object.keys(totalMap).length !== 1 ? 's' : ''} with data
                </span>
                {totalQtrTotal && (
                  <span className="text-xs text-gray-400">
                    Q{quarter} gross: <span className="font-bold text-[#1B5E20]">{fmt(totalQtrTotal.grossTotal)}</span>
                  </span>
                )}
              </div>
            </div>
          );
        })()}
        </div>
        )}

        {/* ── Day edit/delete modal ── */}
        {activeDayKey && (() => {
          const dayShifts   = shiftRows.filter(s => s.report_date === activeDayKey);
          const dayDeliveries = deliveryReports.filter(r => r.report_date === activeDayKey);
          const dayDelivery = dayDeliveries[0] ?? null;
          const dowLabel    = new Date(activeDayKey + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday:'long' });
          const numFields: { key: string; label: string; isInt?: boolean }[] = [
            { key:'gross_total',         label:'Gross Total'         },
            { key:'gross_food',          label:'Food (7% VAT)'       },
            { key:'gross_beverages',     label:'Drinks (19% VAT)'    },
            { key:'net_total',           label:'Net Revenue'         },
            { key:'vat_total',           label:'VAT'                 },
            { key:'tips',                label:'Tips'                },
            { key:'inhouse_total',       label:'In-house'            },
            { key:'takeaway_total',      label:'Takeaway'            },
            { key:'cancellations_count', label:'Cancels (count)', isInt:true },
            { key:'cancellations_total', label:'Cancels (value)'     },
          ];
          return (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
              onClick={closeModal}>
              <div className="bg-white rounded-2xl shadow-2xl w-[560px] max-h-[85vh] overflow-y-auto"
                onClick={e => e.stopPropagation()}>

                {/* Modal header */}
                <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between sticky top-0 bg-white z-10">
                  <div>
                    <p className="font-bold text-gray-900 text-base">{fmtDate(activeDayKey)}</p>
                    <p className="text-xs text-gray-400">{dowLabel}</p>
                  </div>
                  <button onClick={closeModal} className="text-gray-400 hover:text-gray-600 text-xl font-bold leading-none">✕</button>
                </div>

                <div className="p-6 space-y-4">
                  {/* ── Open a shift the weekly pattern shuts, for this day only ── */}
                  {(() => {
                    const dow = ['sun','mon','tue','wed','thu','fri','sat'][new Date(activeDayKey + 'T12:00:00Z').getUTCDay()];
                    const shutByPattern = (sh: 'lunch' | 'dinner') =>
                      (forecastSettings.find(f => f.shift_type === sh)?.closed_weekdays ?? []).includes(dow);
                    const openRow = (sh: 'lunch' | 'dinner') =>
                      closureDays.find(c => c.kind === 'open' && c.closure_date === activeDayKey && (c.shift_type === sh || c.shift_type === 'all'));
                    const rows = (['lunch', 'dinner'] as const).filter(sh => shutByPattern(sh)).map(sh => {
                      const open = openRow(sh);
                      return (
                        <div key={sh} className={`flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl border ${
                          open ? 'bg-green-50 border-green-200' : 'bg-gray-50 border-gray-200'
                        }`}>
                          <div className="text-xs">
                            <span className="font-semibold text-gray-800">{sh === 'lunch' ? '☀️ Lunch' : '🌙 Dinner'}</span>
                            <span className="text-gray-500 ml-2">
                              {open ? 'opened for this day' : `normally closed on ${dowLabel}s`}
                            </span>
                          </div>
                          {open ? (
                            <button onClick={() => handleDeleteClosure(open.id)}
                              className="text-xs font-semibold text-gray-500 hover:text-red-600 transition-colors">
                              Undo
                            </button>
                          ) : (
                            <button onClick={() => handleOpenShift(activeDayKey, sh)}
                              className="px-3 py-1 rounded-lg bg-[#1B5E20] text-white text-xs font-bold hover:bg-[#2E7D32] transition-colors">
                              Open {sh} for this day
                            </button>
                          )}
                        </div>
                      );
                    });
                    return rows.length > 0 ? <div className="space-y-2">{rows}</div> : null;
                  })()}

                  {dayShifts.length === 0 && !dayDelivery && (
                    <p className="text-sm text-gray-400 text-center py-6">No data stored for this day.</p>
                  )}

                  {/* ── Shift cards ── */}
                  {dayShifts.map(shift => {
                    const isLunch      = (editingShiftId === shift.id ? editDraft.shift_type : shift.shift_type) === 'lunch';
                    const isEditing    = editingShiftId === shift.id;
                    const isDeleting   = confirmDeleteId === shift.id;
                    const isReassigning = reassignId === shift.id;
                    return (
                      <div key={shift.id} className="border border-gray-200 rounded-xl overflow-hidden">
                        {/* Card header */}
                        <div className={`px-4 py-3 flex items-center justify-between ${isLunch ? 'bg-amber-50 border-b border-amber-100' : 'bg-blue-50 border-b border-blue-100'}`}>
                          <div className="flex items-center gap-3">
                            {isEditing ? (
                              <div className="flex items-center gap-1">
                                <button onClick={() => setEditDraft(d => ({ ...d, shift_type: 'lunch' }))}
                                  className={`px-2 py-0.5 rounded-full text-xs font-bold border transition-colors ${editDraft.shift_type === 'lunch' ? 'bg-amber-400 text-white border-amber-400' : 'bg-white text-amber-600 border-amber-300 hover:bg-amber-50'}`}>
                                  ☀️ Lunch
                                </button>
                                <button onClick={() => setEditDraft(d => ({ ...d, shift_type: 'dinner' }))}
                                  className={`px-2 py-0.5 rounded-full text-xs font-bold border transition-colors ${editDraft.shift_type === 'dinner' ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-blue-700 border-blue-300 hover:bg-blue-50'}`}>
                                  🌙 Dinner
                                </button>
                              </div>
                            ) : (
                              <span className="text-sm font-bold">{isLunch ? '☀️ Lunch' : '🌙 Dinner'}</span>
                            )}
                            <span className="text-xs text-gray-400">Z-{shift.z_report_number || '?'}</span>
                          </div>
                          <div className="flex items-center gap-2 flex-wrap justify-end">
                            {/* Reassign date UI */}
                            {isReassigning ? (
                              <span className="flex items-center gap-1.5">
                                <input
                                  type="date"
                                  value={reassignDate}
                                  onChange={e => setReassignDate(e.target.value)}
                                  className="text-xs border border-violet-300 rounded-lg px-2 py-1 focus:outline-none focus:ring-2 focus:ring-violet-400"
                                />
                                <button
                                  onClick={handleReassignDate}
                                  disabled={!reassignDate || savingReassign}
                                  className="text-xs px-2.5 py-1 bg-violet-600 text-white rounded-lg font-bold hover:bg-violet-700 transition-colors disabled:opacity-40">
                                  {savingReassign ? '…' : 'Move'}
                                </button>
                                <button onClick={() => { setReassignId(null); setReassignDate(''); }}
                                  className="text-xs px-2 py-1 border border-gray-200 rounded-lg text-gray-500 hover:bg-gray-50 transition-colors">✕</button>
                              </span>
                            ) : !isEditing && !isDeleting && (
                              <button onClick={() => { setReassignId(shift.id); setReassignDate(shift.report_date); setEditingShiftId(null); setConfirmDeleteId(null); }}
                                className="text-xs px-2.5 py-1 rounded-lg border border-violet-200 text-violet-600 hover:bg-violet-50 transition-colors font-semibold">
                                📅 Move
                              </button>
                            )}
                            {!isEditing && !isDeleting && !isReassigning && (
                              <button onClick={() => startEditShift(shift)}
                                className="text-xs px-2.5 py-1 rounded-lg border border-gray-200 text-gray-500 hover:border-indigo-400 hover:text-indigo-600 transition-colors font-semibold">
                                ✏️ Edit
                              </button>
                            )}
                            {!isEditing && !isReassigning && (
                              isDeleting ? (
                                <span className="flex items-center gap-1.5">
                                  <span className="text-xs text-red-600 font-semibold">Delete?</span>
                                  <button onClick={() => handleDeleteShift(shift.id)}
                                    className="text-xs px-2.5 py-1 bg-red-600 text-white rounded-lg font-bold hover:bg-red-700 transition-colors">Yes</button>
                                  <button onClick={() => setConfirmDeleteId(null)}
                                    className="text-xs px-2.5 py-1 border border-gray-200 rounded-lg text-gray-500 hover:bg-gray-50 transition-colors">No</button>
                                </span>
                              ) : (
                                <button onClick={() => { setConfirmDeleteId(shift.id); setEditingShiftId(null); }}
                                  className="text-xs px-2.5 py-1 rounded-lg border border-red-200 text-red-500 hover:bg-red-50 transition-colors font-semibold">
                                  🗑 Delete
                                </button>
                              )
                            )}
                          </div>
                        </div>

                        {/* Card body — edit form or read-only */}
                        {isEditing ? (
                          <div className="px-4 py-4 space-y-3">
                            <div className="grid grid-cols-2 gap-3">
                              {numFields.map(({ key, label, isInt }) => (
                                <div key={key}>
                                  <p className="text-xs text-gray-400 mb-1">{label}</p>
                                  <input
                                    type="number" step={isInt ? '1' : '0.01'} min="0"
                                    value={editDraft[key] ?? '0'}
                                    onChange={e => setEditDraft(d => ({ ...d, [key]: e.target.value }))}
                                    className="w-full text-right text-sm font-semibold border border-gray-200 rounded-lg px-3 py-2 tabular-nums focus:outline-none focus:border-indigo-400"
                                  />
                                </div>
                              ))}
                            </div>
                            <div className="flex items-center justify-end gap-2 pt-1 border-t border-gray-100">
                              <button onClick={() => setEditingShiftId(null)}
                                className="px-4 py-1.5 text-xs font-semibold border border-gray-200 rounded-lg text-gray-500 hover:bg-gray-50 transition-colors">
                                Cancel
                              </button>
                              <button onClick={handleSaveEditShift} disabled={savingEdit}
                                className="px-4 py-1.5 text-xs font-bold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors disabled:opacity-50 flex items-center gap-1.5">
                                {savingEdit ? <Loader2 size={12} className="animate-spin" /> : <DatabaseZap size={12} />}
                                {savingEdit ? 'Saving…' : 'Save changes'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="px-4 py-3">
                            <div className="grid grid-cols-3 gap-x-3 gap-y-1.5 text-xs">
                              {[
                                { label:'Gross',    val: shift.gross_total,         bold:true  },
                                { label:'Net',      val: shift.net_total,            bold:true  },
                                { label:'VAT',      val: shift.vat_total,            bold:false },
                                { label:'Food',     val: shift.gross_food,           bold:false },
                                { label:'Drinks',   val: shift.gross_beverages,      bold:false },
                                { label:'Tips',     val: shift.tips,                 bold:false },
                                { label:'In-house', val: shift.inhouse_total,        bold:false },
                                { label:'Takeaway', val: shift.takeaway_total,       bold:false },
                                { label:'Cancels',  val: shift.cancellations_total,  bold:false },
                              ].map(({ label, val, bold }) => (
                                <div key={label} className="flex items-center justify-between gap-1">
                                  <span className="text-gray-400">{label}</span>
                                  <span className={`tabular-nums ${bold ? 'font-bold text-gray-900' : 'text-gray-600'}`}>
                                    {fmt(val ?? 0)}
                                  </span>
                                </div>
                              ))}
                            </div>

                            {/* ── Comment ── */}
                            {commentEditId === shift.id ? (
                              <div className="mt-3 pt-3 border-t border-gray-100">
                                <textarea
                                  autoFocus
                                  value={commentDraft}
                                  onChange={e => setCommentDraft(e.target.value)}
                                  rows={3}
                                  placeholder="What happened on this shift? An event, a problem, why the number looks odd…"
                                  className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-indigo-400 resize-y"
                                />
                                <div className="flex items-center justify-end gap-2 mt-2">
                                  {shift.comment && (
                                    <button onClick={() => void handleSaveComment(shift.id, '')}
                                      className="mr-auto text-xs font-semibold text-red-500 hover:text-red-700 transition-colors">
                                      Remove comment
                                    </button>
                                  )}
                                  <button onClick={() => { setCommentEditId(null); setCommentDraft(''); }}
                                    className="px-3 py-1.5 text-xs font-semibold border border-gray-200 rounded-lg text-gray-500 hover:bg-gray-50 transition-colors">
                                    Cancel
                                  </button>
                                  <button onClick={() => handleSaveComment(shift.id)} disabled={savingComment}
                                    className="px-3 py-1.5 text-xs font-bold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors disabled:opacity-50">
                                    {savingComment ? 'Saving…' : 'Save comment'}
                                  </button>
                                </div>
                              </div>
                            ) : shift.comment ? (
                              <div className="mt-3 pt-3 border-t border-gray-100 flex items-start gap-2">
                                <span className="text-sm">💬</span>
                                <p className="flex-1 text-sm text-gray-700 whitespace-pre-wrap">{shift.comment}</p>
                                <button onClick={() => { setCommentEditId(shift.id); setCommentDraft(shift.comment ?? ''); }}
                                  className="text-xs font-semibold text-gray-400 hover:text-indigo-600 transition-colors">
                                  Edit
                                </button>
                              </div>
                            ) : (
                              <div className="mt-2 pt-2 border-t border-gray-100">
                                <button onClick={() => { setCommentEditId(shift.id); setCommentDraft(''); }}
                                  className="text-xs font-semibold text-gray-400 hover:text-indigo-600 transition-colors">
                                  💬 Add comment
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* ── Forecast section ── the old guests x spend system; it stands down on a day the sales
                     forecast covers, which is edited in the sheet itself (the orange Forecast row). */}
                  {forecastSettings.length > 0 && !rawForecastRows.some(r => r.forecast_date === activeDayKey) && (() => {
                    const isEditingFcst = dayFcstDraft != null;
                    const initDayDraft = () => {
                      const lf = dailyFcstMap[`lunch:${activeDayKey}`];
                      const df = dailyFcstMap[`dinner:${activeDayKey}`];
                      setDayFcstDraft({
                        lunchGuests:  lf?.est_guests      != null ? String(lf.est_guests)      : (getDowGuests(lunchFcstSettings,  activeDayKey!) != null ? String(getDowGuests(lunchFcstSettings,  activeDayKey!)) : ''),
                        lunchSpend:   lf?.spend_per_guest != null ? String(lf.spend_per_guest)  : (defaultLunchSpend  != null ? String(defaultLunchSpend)  : ''),
                        dinnerGuests: df?.est_guests      != null ? String(df.est_guests)       : (getDowGuests(dinnerFcstSettings, activeDayKey!) != null ? String(getDowGuests(dinnerFcstSettings, activeDayKey!)) : ''),
                        dinnerSpend:  df?.spend_per_guest != null ? String(df.spend_per_guest)  : (defaultDinnerSpend != null ? String(defaultDinnerSpend) : ''),
                      });
                    };
                    const shiftRows = [
                      { key: 'lunch'  as const, emoji: '☀️', label: 'Lunch',
                        storedGuests: dailyFcstMap[`lunch:${activeDayKey}`]?.est_guests   ?? null,
                        storedSpend:  dailyFcstMap[`lunch:${activeDayKey}`]?.spend_per_guest ?? null,
                        defGuests:    getDowGuests(lunchFcstSettings,  activeDayKey!),
                        defSpend:     defaultLunchSpend,
                        draftGuests:  dayFcstDraft?.lunchGuests  ?? '',
                        draftSpend:   dayFcstDraft?.lunchSpend   ?? '',
                        setGuests: (v: string) => setDayFcstDraft(p => p ? { ...p, lunchGuests: v }  : p),
                        setSpend:  (v: string) => setDayFcstDraft(p => p ? { ...p, lunchSpend:  v }  : p),
                      },
                      { key: 'dinner' as const, emoji: '🌙', label: 'Dinner',
                        storedGuests: dailyFcstMap[`dinner:${activeDayKey}`]?.est_guests   ?? null,
                        storedSpend:  dailyFcstMap[`dinner:${activeDayKey}`]?.spend_per_guest ?? null,
                        defGuests:    getDowGuests(dinnerFcstSettings, activeDayKey!),
                        defSpend:     defaultDinnerSpend,
                        draftGuests:  dayFcstDraft?.dinnerGuests ?? '',
                        draftSpend:   dayFcstDraft?.dinnerSpend  ?? '',
                        setGuests: (v: string) => setDayFcstDraft(p => p ? { ...p, dinnerGuests: v } : p),
                        setSpend:  (v: string) => setDayFcstDraft(p => p ? { ...p, dinnerSpend:  v } : p),
                      },
                    ];
                    return (
                      <div className="border border-amber-200 rounded-xl overflow-hidden">
                        <div className="px-4 py-3 bg-amber-50 border-b border-amber-100 flex items-center justify-between">
                          <div>
                            <span className="text-sm font-bold text-amber-800">📈 Forecast</span>
                            <span className="text-xs text-amber-500 ml-2">Guests × Spend / Guest</span>
                          </div>
                          {!isEditingFcst ? (
                            <div className="flex items-center gap-2">
                              {confirmResetDayFcst ? (
                                <span className="flex items-center gap-1.5">
                                  <span className="text-xs text-red-600 font-semibold">Reset to defaults?</span>
                                  <button onClick={resetDayForecast} disabled={resettingDayFcst}
                                    className="text-xs px-2.5 py-1 bg-red-600 text-white rounded-lg font-bold hover:bg-red-700 transition-colors disabled:opacity-50">
                                    {resettingDayFcst ? '…' : 'Yes'}
                                  </button>
                                  <button onClick={() => setConfirmResetDayFcst(false)}
                                    className="text-xs px-2.5 py-1 border border-gray-200 rounded-lg text-gray-500 hover:bg-gray-50 transition-colors">
                                    No
                                  </button>
                                </span>
                              ) : (
                                <>
                                  <button onClick={() => setConfirmResetDayFcst(true)}
                                    className="text-xs px-2.5 py-1 rounded-lg border border-red-200 text-red-500 hover:bg-red-50 transition-colors font-semibold">
                                    🔄 Reset
                                  </button>
                                  <button onClick={initDayDraft}
                                    className="text-xs px-2.5 py-1 rounded-lg border border-amber-300 text-amber-700 hover:bg-amber-100 transition-colors font-semibold">
                                    ✏️ Edit
                                  </button>
                                </>
                              )}
                            </div>
                          ) : (
                            <div className="flex items-center gap-2">
                              <button onClick={() => setDayFcstDraft(null)}
                                className="text-xs px-2.5 py-1 border border-gray-200 rounded-lg text-gray-500 hover:bg-gray-50 font-semibold transition-colors">
                                Cancel
                              </button>
                              <button onClick={saveDayForecast} disabled={savingDayFcst}
                                className="text-xs px-3 py-1 bg-[#1B5E20] text-white rounded-lg font-bold hover:bg-[#2E7D32] transition-colors disabled:opacity-50 flex items-center gap-1">
                                {savingDayFcst ? <Loader2 size={11} className="animate-spin" /> : <DatabaseZap size={11} />}
                                {savingDayFcst ? 'Saving…' : 'Save'}
                              </button>
                            </div>
                          )}
                        </div>
                        <div className="divide-y divide-amber-50">
                          {shiftRows.map(sh => {
                            if (closureSet.has(`${sh.key}:${activeDayKey}`)) return null;
                            const guests = sh.storedGuests ?? sh.defGuests;
                            const spend  = sh.storedSpend  ?? sh.defSpend;
                            const total  = guests != null && spend != null ? guests * spend : null;
                            const gIsDefault = sh.storedGuests == null && sh.defGuests != null;
                            const sIsDefault = sh.storedSpend  == null && sh.defSpend  != null;
                            return (
                              <div key={sh.key} className="px-4 py-3">
                                <div className="flex items-center justify-between mb-2">
                                  <span className="text-sm font-semibold text-gray-700">{sh.emoji} {sh.label}</span>
                                  {(sh.storedGuests != null || sh.storedSpend != null) && (
                                    <span className="text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 font-semibold">Override</span>
                                  )}
                                </div>
                                {isEditingFcst ? (
                                  <div className="grid grid-cols-2 gap-3">
                                    <div>
                                      <p className="text-xs text-gray-400 mb-1">Est. Guests</p>
                                      <input type="number" min="0" step="1"
                                        value={sh.draftGuests}
                                        onChange={e => sh.setGuests(e.target.value)}
                                        className="w-full text-right text-sm font-semibold border border-amber-300 rounded-lg px-3 py-2 tabular-nums focus:outline-none focus:border-amber-500"
                                      />
                                    </div>
                                    <div>
                                      <p className="text-xs text-gray-400 mb-1">Spend / Guest (€)</p>
                                      <input type="number" min="0" step="0.01"
                                        value={sh.draftSpend}
                                        onChange={e => sh.setSpend(e.target.value)}
                                        className="w-full text-right text-sm font-semibold border border-amber-300 rounded-lg px-3 py-2 tabular-nums focus:outline-none focus:border-amber-500"
                                      />
                                    </div>
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className={`text-sm tabular-nums font-medium ${gIsDefault ? 'text-amber-300' : guests != null ? 'text-amber-700' : 'text-gray-300'}`}>
                                      {guests != null ? `${fmtNum(guests)} guests` : '— guests'}
                                    </span>
                                    <span className="text-gray-300 text-xs">×</span>
                                    <span className={`text-sm tabular-nums font-medium ${sIsDefault ? 'text-amber-300' : spend != null ? 'text-amber-700' : 'text-gray-300'}`}>
                                      {spend != null ? fmt(spend) : '—'}
                                    </span>
                                    <span className="text-gray-300 text-xs">=</span>
                                    <span className="text-lg font-bold tabular-nums text-amber-600">
                                      {total != null ? fmt(total) : <span className="text-gray-300 text-sm font-normal">—</span>}
                                    </span>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}

                  {/* ── Delivery cards (one per shift) ── */}
                  {dayDeliveries.map((dr) => (
                    <div key={dr.id} className="border border-orange-200 rounded-xl overflow-hidden">
                      <div className="px-4 py-3 bg-orange-50 border-b border-orange-100 flex items-center justify-between">
                        <span className="text-sm font-bold text-orange-700">
                          🛵 Simply · {dr.shift_type === 'dinner' ? '🌙 Dinner' : '☀️ Lunch'}
                        </span>
                        <div className="flex items-center gap-2">
                          {confirmDelDelivery ? (
                            <span className="flex items-center gap-1.5">
                              <span className="text-xs text-red-600 font-semibold">Delete?</span>
                              <button onClick={() => handleDeleteDelivery(dr.id)}
                                className="text-xs px-2.5 py-1 bg-red-600 text-white rounded-lg font-bold hover:bg-red-700 transition-colors">Yes</button>
                              <button onClick={() => setConfirmDelDelivery(false)}
                                className="text-xs px-2.5 py-1 border border-gray-200 rounded-lg text-gray-500 hover:bg-gray-50 transition-colors">No</button>
                            </span>
                          ) : (
                            <button onClick={() => setConfirmDelDelivery(true)}
                              className="text-xs px-2.5 py-1 rounded-lg border border-red-200 text-red-500 hover:bg-red-50 transition-colors font-semibold">
                              🗑 Delete
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="px-4 py-3">
                        <div className="grid grid-cols-3 gap-x-3 gap-y-1.5 text-xs">
                          {[
                            { label:'Store',  val: dr.store_name },
                            { label:'Orders', val: String(dr.orders_count) },
                            { label:'Net',    val: fmt(dr.net_revenue) },
                            { label:'Gross',  val: fmt(dr.gross_revenue) },
                          ].map(({ label, val }) => (
                            <div key={label} className="flex items-center justify-between gap-1">
                              <span className="text-gray-400">{label}</span>
                              <span className="tabular-nums text-gray-700 font-semibold">{val}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          );
        })()}

        {/* ── Weekly P&L ───────────────────────────────────────────────── */}
        {subTab === 'weekly' && (!location ? (
          <div className="flex flex-col items-center justify-center h-64 text-gray-400 gap-2 border border-dashed border-gray-200 rounded-xl">
            <MapPin size={36} className="text-gray-200" />
            <p className="text-sm">Select a location to view the weekly P&amp;L</p>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col border border-gray-200 rounded-xl overflow-hidden shadow-sm">
              {/* Bounded by the flex parent rather than a viewport calculation, so
                  the horizontal scrollbar sits on screen instead of below the fold. */}
              <div className="flex-1 min-h-0 overflow-x-scroll overflow-y-auto scrollbar-always">
                <table className="text-xs border-collapse" style={{ minWidth: LABEL_W + (totalWeeks + 1) * COL_W_WK }}>
                  <thead className="sticky top-0 z-30">
                    <tr style={{ backgroundColor:'#111827' }}>
                      <th className="sticky left-0 z-20 px-4 py-3 text-left text-xs font-semibold text-gray-400 uppercase tracking-wider whitespace-nowrap border-r border-gray-700"
                        style={{ backgroundColor:'#111827', minWidth:LABEL_W, width:LABEL_W }}>
                        METRIC / PERIOD · {year}
                      </th>
                      {Array.from({ length: totalWeeks }, (_, i) => i+1).map(kw => {
                        const hasWeek    = !!weekMap[kw];
                        const hasFcast   = !hasWeek && !!weekForecastNetMap[kw];
                        const isCurWk   = kw === cwk;
                        return (
                          <th key={kw} className="py-3 text-right font-bold whitespace-nowrap tabular-nums"
                            style={{ minWidth:COL_W_WK, width:COL_W_WK, paddingLeft:4, paddingRight:10,
                              color: isCurWk ? '#ffffff' : hasWeek ? '#93c5fd' : hasFcast ? '#a5b4fc' : '#4b5563',
                              borderBottom: isCurWk ? '2px solid #3b82f6' : hasFcast ? '1px solid rgba(165,180,252,0.3)' : 'none',
                              fontStyle: hasFcast ? 'italic' : 'normal' }}>
                            KW{kw}
                            {/* A week number alone does not say when it was. */}
                            <span className="block font-normal text-[9px] tracking-normal text-gray-500">
                              {isoWeekRange(year, kw)}
                            </span>
                          </th>
                        );
                      })}
                      <th className="py-3 text-right font-bold whitespace-nowrap border-l border-gray-700 align-top"
                        style={{ minWidth:COL_W_WK+8, paddingLeft:4, paddingRight:10, color:'#e5e7eb' }}>
                        FY {year}
                        <span className="block font-normal text-[9px] tracking-normal text-gray-500">full year</span>
                      </th>
                    </tr>
                  </thead>
                  {/* ── Net sales by channel — the same blocks as the monthly view ── */}
                  {(() => {
                    type Ch = 'orderbird' | 'webshop' | 'wolt' | 'lieferando' | 'bills' | 'tgtg' | 'forecast';
                    type Sh = 'lunch' | 'dinner' | 'day';
                    const wk  = (kw: number, y = year) => `${y}-W${String(kw).padStart(2, '0')}`;
                    const cell = (kw: number, sh: Sh, ch: Ch) => weeklySummary[wk(kw)]?.[sh][ch] ?? 0;
                    const totalOf = (x: ChannelSums) =>
                      x.orderbird + x.webshop + x.wolt + x.lieferando + x.bills + x.tgtg + x.forecast;
                    const cellTotal = (kw: number, sh: Sh, y = year) =>
                      weeklySummary[wk(kw, y)] ? totalOf(weeklySummary[wk(kw, y)][sh]) : 0;
                    const fyCell  = (sh: Sh, ch: Ch) => Object.entries(weeklySummary)
                      .filter(([k]) => k.startsWith(`${year}-W`)).reduce((t, [, m]) => t + m[sh][ch], 0);
                    const fyTotal = (sh: Sh) => Object.entries(weeklySummary)
                      .filter(([k]) => k.startsWith(`${year}-W`)).reduce((t, [, m]) => t + totalOf(m[sh]), 0);
                    const shiftsIn = (kw: number, sh: 'lunch' | 'dinner', y = year) =>
                      weeklySummary[wk(kw, y)]?.shifts[sh].size ?? 0;
                    const shiftsFy = (sh: 'lunch' | 'dinner') => Object.entries(weeklySummary)
                      .filter(([k]) => k.startsWith(`${year}-W`)).reduce((t, [, m]) => t + m.shifts[sh].size, 0);
                    const perShift = (total: number, n: number) => (n > 0 ? total / n : 0);
                    /* The same week a year earlier. ISO weeks do not line up with
                       calendar dates, but KW39 against KW39 is the comparison a
                       trading week is actually judged by. */
                    const yoy = (now: number, before: number) =>
                      now > 0 && before > 0 ? ((now - before) / before) * 100 : NaN;

                    const line = (
                      key: string, label: string,
                      week: (kw: number) => number, fy: () => number,
                      opts: { header?: boolean; total?: boolean; derived?: boolean; count?: boolean; pctDelta?: boolean; forecast?: boolean } = {},
                    ) => {
                      const bg = opts.header ? '#eef2ff' : opts.total ? '#f0fdf4' : '#ffffff';
                      const labelCls = opts.header  ? 'text-xs font-bold text-gray-800'
                                     : opts.total   ? 'text-xs font-bold text-[#1B5E20]'
                                     : opts.derived ? 'text-[11px] text-gray-400 italic pl-8'
                                     : opts.forecast ? 'text-[11px] text-orange-500 italic pl-8'
                                                    : 'text-[11px] text-gray-600 pl-8';
                      const valCls = opts.total ? 'font-bold text-[#1B5E20]' : opts.derived ? 'text-gray-500' : opts.forecast ? 'text-orange-500 italic' : 'text-blue-700';
                      return (
                        <tr key={key} className={`border-b ${opts.header ? 'border-gray-200' : 'border-gray-100'} hover:bg-gray-50/60 group`} style={{ backgroundColor: bg }}>
                          <td className={`sticky left-0 z-10 px-4 ${opts.header ? 'py-1.5' : 'py-1'} whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors ${labelCls}`}
                            style={{ backgroundColor: bg }}>
                            {label}
                          </td>
                          {Array.from({ length: totalWeeks }, (_, i) => i + 1).map(kw => {
                            const isCurWk = kw === cwk;
                            const v = opts.header ? 0 : week(kw);
                            return (
                              <td key={kw} className={`${opts.header ? 'py-1.5' : 'py-1'} text-right tabular-nums text-xs`}
                                style={{ paddingLeft: 4, paddingRight: 10, backgroundColor: isCurWk ? 'rgba(59,130,246,0.04)' : undefined }}>
                                {opts.header ? null
                                  : opts.count ? (v > 0 ? <span className={valCls}>{v}</span> : <span className="text-gray-300">—</span>)
                                  : opts.pctDelta ? (Number.isFinite(v)
                                      ? <span className={v >= 0 ? 'text-green-600' : 'text-red-500'}>{v >= 0 ? '+' : ''}{v.toFixed(0)}%</span>
                                      : <span className="text-gray-300">—</span>)
                                  : v > 0 ? <span className={valCls}>{fmtNum(v)}</span> : <span className="text-gray-300">—</span>}
                              </td>
                            );
                          })}
                          <td className={`${opts.header ? 'py-1.5' : 'py-1'} text-right tabular-nums text-xs border-l border-gray-200`}
                            style={{ paddingLeft: 4, paddingRight: 10, backgroundColor: opts.total ? '#ecfdf5' : '#f8fafc' }}>
                            {(() => {
                              if (opts.header) return null;
                              const v = fy();
                              if (opts.count)    return v > 0 ? <span className={valCls}>{v}</span> : <span className="text-gray-300">—</span>;
                              if (opts.pctDelta) return <span className="text-gray-300">—</span>;
                              return v > 0 ? <span className={valCls}>{fmtNum(v)}</span> : <span className="text-gray-300">—</span>;
                            })()}
                          </td>
                        </tr>
                      );
                    };

                    const block = (sh: Sh, title: string, totalLabel: string) => [
                      line(`w-${sh}-hdr`, title, () => 0, () => 0, { header: true }),
                      line(`w-${sh}-ob`, 'Orderbird',  kw => cell(kw, sh, 'orderbird'),  () => fyCell(sh, 'orderbird')),
                      line(`w-${sh}-ws`, 'Webshop',    kw => cell(kw, sh, 'webshop'),    () => fyCell(sh, 'webshop')),
                      line(`w-${sh}-wo`, 'Wolt',       kw => cell(kw, sh, 'wolt'),       () => fyCell(sh, 'wolt')),
                      line(`w-${sh}-li`, 'Lieferando', kw => cell(kw, sh, 'lieferando'), () => fyCell(sh, 'lieferando')),
                      line(`w-${sh}-bi`, 'Bills',      kw => cell(kw, sh, 'bills'),      () => fyCell(sh, 'bills')),
                      line(`w-${sh}-tg`, 'Too Good To Go', kw => cell(kw, sh, 'tgtg'), () => fyCell(sh, 'tgtg')),
                      line(`w-${sh}-fc`, 'Forecast (not yet reported)', kw => cell(kw, sh, 'forecast'), () => fyCell(sh, 'forecast'), { forecast: true }),
                      line(`w-${sh}-tot`, totalLabel, kw => cellTotal(kw, sh), () => fyTotal(sh), { total: true }),
                      ...(sh === 'day' ? [
                        line('w-day-yoy', 'Y/Y Sales growth (%)',
                          kw => yoy(cellTotal(kw, 'day'), cellTotal(kw, 'day', year - 1)),
                          () => NaN, { derived: true, pctDelta: true }),
                      ] : [
                        line(`w-${sh}-n`, '# of Shifts',
                          kw => shiftsIn(kw, sh), () => shiftsFy(sh), { derived: true, count: true }),
                        line(`w-${sh}-avg`, 'Av. net sales / Shift',
                          kw => perShift(cellTotal(kw, sh), shiftsIn(kw, sh)),
                          () => perShift(fyTotal(sh), shiftsFy(sh)), { derived: true }),
                        line(`w-${sh}-yoy`, 'Y/Y Sales growth (%)',
                          kw => yoy(perShift(cellTotal(kw, sh), shiftsIn(kw, sh)),
                                    perShift(cellTotal(kw, sh, year - 1), shiftsIn(kw, sh, year - 1))),
                          () => NaN, { derived: true, pctDelta: true }),
                      ]),
                      <tr key={`w-${sh}-gap`}><td colSpan={totalWeeks + 2} style={{ height: 8, backgroundColor: '#f9fafb' }} /></tr>,
                    ];

                    return (
                      <tbody>
                        <tr>
                          <td colSpan={totalWeeks + 2}
                            className="sticky left-0 px-4 py-2 text-xs font-bold uppercase tracking-widest text-white"
                            style={{ backgroundColor: '#0f172a' }}>
                            Net sales by channel
                          </td>
                        </tr>
                        {block('lunch',  'Net sales · Lunch',  'Total net sales · Lunch')}
                        {block('dinner', 'Net sales · Dinner', 'Total net sales · Dinner')}
                        {block('day',    'Net sales · Week',   'Total net sales · Week')}
                      </tbody>
                    );
                  })()}

                  {/* ── Weekly summary (lunch / dinner / total net revenue) ── */}
                  <tbody>
                    <tr>
                      <td colSpan={totalWeeks + 2}
                        className="sticky left-0 px-4 py-2 text-xs font-bold uppercase tracking-widest text-white"
                        style={{ backgroundColor: '#0f172a' }}>
                        Orderbird · Summary
                      </td>
                    </tr>
                    {([
                      { label: '☀️  Lunch · Net Revenue',  wMap: lunchWeekCombinedMap,  fMap: lunchWeekIsForecastMap,  fy: lunchFYNet,  bold: false, cntMap: lunchWeekCombinedCountMap },
                      // The shift count sits above the average it divides by, so a
                      // week short of a holiday reads as fewer shifts rather than a slump.
                      { label: '     # of Shifts',         wMap: lunchWeekCombinedMap,  fMap: lunchWeekIsForecastMap,  fy: 0,           bold: false, cntMap: lunchWeekCombinedCountMap,  countOnly: true },
                      { label: '     Net Sales / Shift',   wMap: lunchWeekCombinedMap,  fMap: lunchWeekIsForecastMap,  fy: 0,           bold: false, cntMap: lunchWeekCombinedCountMap,  perDay: true },
                      { label: '🌙  Dinner · Net Revenue', wMap: dinnerWeekCombinedMap, fMap: dinnerWeekIsForecastMap, fy: dinnerFYNet, bold: false, cntMap: dinnerWeekCombinedCountMap },
                      { label: '     # of Shifts',         wMap: dinnerWeekCombinedMap, fMap: dinnerWeekIsForecastMap, fy: 0,           bold: false, cntMap: dinnerWeekCombinedCountMap, countOnly: true },
                      { label: '     Net Sales / Shift',   wMap: dinnerWeekCombinedMap, fMap: dinnerWeekIsForecastMap, fy: 0,           bold: false, cntMap: dinnerWeekCombinedCountMap, perDay: true },
                      { label: '∑   Total · Net Revenue',  wMap: totalWeekCombinedMap,  fMap: totalWeekIsForecastMap,  fy: totalFYNet,  bold: true,  cntMap: null },
                    ] as { label: string; wMap: Record<number,number>; fMap: Record<number,boolean>; fy: number; bold: boolean; perDay?: boolean; countOnly?: boolean; cntMap: Record<number,number>|null }[]).map((row, i) => {
                      const bg = row.bold ? '#f0fdf4' : '#ffffff';
                      return (
                        <tr key={i} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor: bg }}>
                          <td className={`sticky left-0 z-10 px-4 py-2 whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors ${row.bold ? 'font-bold text-gray-900' : (row.perDay || row.countOnly) ? 'pl-8 text-gray-400 italic text-[11px]' : 'text-gray-700'}`}
                            style={{ backgroundColor: bg }}>
                            {row.label}
                          </td>
                          {Array.from({ length: totalWeeks }, (_, j) => j + 1).map(kw => {
                            const isCurWk = kw === cwk;
                            const val        = row.wMap[kw] ?? null;
                            const isForecast = (row.fMap as Record<number,boolean>)[kw] ?? false;
                            let cell: React.ReactNode;
                            if (row.countOnly) {
                              const cnt = row.cntMap?.[kw] ?? null;
                              cell = cnt && cnt > 0
                                ? <span className={`text-[11px] ${isForecast ? 'italic text-gray-500' : 'text-gray-500'}`}>{cnt}</span>
                                : <span className="text-gray-300">—</span>;
                            } else if (row.perDay) {
                              const cnt = row.cntMap?.[kw] ?? null;
                              if (val !== null && val > 0 && cnt && cnt > 0)
                                cell = <span className={`text-[11px] ${isForecast ? 'italic text-gray-900' : 'text-gray-900'}`}>{fmtNum(val / cnt)}</span>;
                              else
                                cell = <span className="text-gray-300">—</span>;
                            } else {
                              if (val !== null && val > 0)
                                cell = isForecast
                                  ? <span className={`italic ${row.bold ? 'text-indigo-500' : 'text-indigo-400'}`}>{fmtNum(val)}</span>
                                  : <span className={row.bold ? 'text-[#1B5E20]' : 'text-blue-700'}>{fmtNum(val)}</span>;
                              else
                                cell = <span className="text-gray-300">—</span>;
                            }
                            return (
                              <td key={kw} className={`py-2 text-right tabular-nums ${row.bold ? 'font-bold' : ''}`}
                                style={{ paddingLeft:4, paddingRight:10, backgroundColor: isCurWk ? 'rgba(59,130,246,0.04)' : undefined }}>
                                {cell}
                              </td>
                            );
                          })}
                          <td className={`py-2 text-right tabular-nums border-l border-gray-200 ${row.bold ? 'font-bold' : ''}`}
                            style={{ paddingLeft:4, paddingRight:10 }}>
                            {(() => {
                              if (row.countOnly) {
                                const total = Object.values(row.cntMap ?? {}).reduce((t, n) => t + n, 0);
                                return total > 0
                                  ? <span className="text-[11px] text-gray-500">{total}</span>
                                  : <span className="text-gray-300">—</span>;
                              }
                              return row.fy > 0
                                ? <span className={row.bold ? 'text-[#1B5E20]' : 'text-blue-700'}>{fmtNum(row.fy)}</span>
                                : <span className="text-gray-300">—</span>;
                            })()}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>

                  {/* Spacer */}
                  <tbody><tr><td colSpan={totalWeeks + 2} style={{ height: 12, backgroundColor:'#f9fafb' }} /></tr></tbody>

                  <tbody>
                    {WEEKLY_ROWS.map((row, i) => {
                      if (row.type === 'section') {
                        return (
                          <tr key={i}>
                            <td colSpan={totalWeeks + 2} className="sticky left-0 px-4 py-2 text-xs font-bold uppercase tracking-widest"
                              style={{ backgroundColor:'#f3f4f6', color:'#374151', letterSpacing:'0.08em' }}>
                              {row.label}
                            </td>
                          </tr>
                        );
                      }
                      const isBold = row.type === 'bold';
                      const isPct  = row.type === 'pct';
                      const bg     = isBold ? '#f0fdf4' : '#ffffff';
                      return (
                        <tr key={i} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor:bg }}>
                          <td className={`sticky left-0 z-10 px-4 py-2 whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors ${
                            isBold ? 'font-bold text-gray-900' : isPct ? 'pl-8 text-gray-400 italic' : 'text-gray-700'
                          }`} style={{ backgroundColor:bg }}>
                            {row.label}
                          </td>
                          {Array.from({ length: totalWeeks }, (_, j) => j+1).map(kw => {
                            const isCurWk = kw === cwk;
                            return (
                              <td key={kw} className={`py-2 text-right tabular-nums ${isBold ? 'font-bold' : ''}`}
                                style={{ paddingLeft:4, paddingRight:10, backgroundColor: isCurWk ? 'rgba(59,130,246,0.04)' : undefined }}>
                                {renderWeeklyCell(row, kw)}
                              </td>
                            );
                          })}
                          <td className={`py-2 text-right tabular-nums border-l border-gray-200 ${isBold ? 'font-bold' : ''}`}
                            style={{ paddingLeft:4, paddingRight:10 }}>
                            {isPct || !yearTotal ? <span className="text-gray-300">—</span> : (() => {
                              const val = row.getValue?.(yearTotal, null) ?? null;
                              if (val === null) return <span className="text-gray-300">—</span>;
                              if (row.format === 'currency') return <span className={row.color==='blue'?'text-blue-700':'text-gray-900'}>{fmtNum(val)}</span>;
                              return <span className="text-gray-300">—</span>;
                            })()}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="px-4 py-2.5 bg-gray-50 border-t border-gray-100 flex items-center justify-between">
                <span className="text-xs text-gray-400">{weeklyImports.length} week{weeklyImports.length!==1?'s':''} imported</span>
                {yearTotal && (
                  <span className="text-xs text-gray-400">
                    Total gross {year}: <span className="font-bold text-[#1B5E20]">{fmt(yearTotal.total_revenue)}</span>
                  </span>
                )}
              </div>
            </div>
        ))}

        {/* ── Monthly P&L ──────────────────────────────────────────────── */}
        {subTab === 'monthly' && (!location ? (
          <div className="flex flex-col items-center justify-center h-64 text-gray-400 gap-2 border border-dashed border-gray-200 rounded-xl">
            <MapPin size={36} className="text-gray-200" />
            <p className="text-sm">Select a location to view the monthly P&amp;L</p>
          </div>
        ) : isGroup ? (
          /* ── Group: the restaurants side by side ──────────────────────────
             One location's monthly sheet is a P&L; the group's job is the
             comparison, so each block carries a column per restaurant and the
             total beside them. */
          groupMonthCols.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-40 text-gray-400 gap-2 border border-dashed border-gray-200 rounded-xl">
              <TableProperties size={28} className="text-gray-200" />
              <p className="text-sm font-medium">No sales recorded for any restaurant yet</p>
            </div>
          ) : (() => {
            const ZERO: GroupBucket = { lunch: 0, dinner: 0, total: 0 };
            const cellFor = (colKey: string, locId: string): GroupBucket => {
              if (!colKey.startsWith('FY')) return groupMonthly[colKey]?.[locId] ?? ZERO;
              const year = colKey.slice(2);
              return Object.entries(groupMonthly)
                .filter(([k]) => k.startsWith(year + '-'))
                .reduce<GroupBucket>((acc, [, byLoc]) => {
                  const b = byLoc[locId];
                  return b ? { lunch: acc.lunch + b.lunch, dinner: acc.dinner + b.dinner, total: acc.total + b.total } : acc;
                }, { ...ZERO });
            };
            const sumAll = (colKey: string): GroupBucket =>
              groupRestaurants.reduce<GroupBucket>((acc, l) => {
                const b = cellFor(colKey, l.id);
                return { lunch: acc.lunch + b.lunch, dinner: acc.dinner + b.dinner, total: acc.total + b.total };
              }, { ...ZERO });

            const MONTH_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
            const show = (v: number) => v === 0
              ? <span className="text-gray-300">—</span>
              : <span className="text-gray-800">{fmtNum(v)}</span>;

            /** One restaurant's line inside a block, or the bold total closing it. */
            const line = (
              blockKey: string, label: string, pick: (b: GroupBucket) => number,
              get: (colKey: string) => GroupBucket, bold: boolean, onCell?: (colKey: string) => void,
            ) => (
              <tr key={blockKey + '-' + label} className="border-b border-gray-100 hover:bg-gray-50/60 group"
                style={{ backgroundColor: bold ? '#f9fafb' : '#ffffff' }}>
                <td className={'sticky left-0 z-10 px-4 whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors ' + (bold ? 'py-1.5 text-xs font-bold text-gray-800' : 'py-1 pl-8 text-[11px] text-gray-600')}
                  style={{ backgroundColor: bold ? '#f9fafb' : '#ffffff' }}>
                  {label}
                </td>
                {groupMonthCols.map(col => {
                  const fy = col.type === 'fy';
                  const figure = groupForecastMonths.has(col.key) && pick(get(col.key)) !== 0
                    ? <span className="text-orange-500 italic" title="Includes forecast for days not yet reported">{fmtNum(Math.round(pick(get(col.key))))}</span>
                    : show(Math.round(pick(get(col.key))));
                  return (
                    <td key={col.key}
                      className={'text-right tabular-nums ' + (bold ? 'py-1.5 text-xs font-bold' : 'py-1 text-[11px]')}
                      style={{ paddingLeft: 4, paddingRight: fy ? 6 : 8,
                        ...(fy ? { backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' } : {}) }}>
                      {onCell && pick(get(col.key)) !== 0
                        ? <button type="button" onClick={() => onCell(col.key)} title="Show the individual caterings"
                            className="cursor-pointer underline decoration-dotted decoration-gray-400 underline-offset-2 hover:decoration-solid">{figure}</button>
                        : figure}
                    </td>
                  );
                })}
              </tr>
            );

            /* Catering sold out of no particular store, and the group figure
               that lands once it is added to what the stores took. */
            const cateringFor = (colKey: string) => cellFor(colKey, CATERING_KEY);
            const grandTotal = (colKey: string): GroupBucket => {
              const s = sumAll(colKey), c = cateringFor(colKey);
              return { lunch: s.lunch + c.lunch, dinner: s.dinner + c.dinner, total: s.total + c.total };
            };

            /* ── Cost of goods, and what is left after it ────────────────────
               A month before COGS_FROM has no cost line: the bills for it were
               never all collected, so the figure would be a fiction and the
               margin beside it flattering. Those cells stay blank. */
            const cogsFor = (colKey: string): CogsBucket | null => {
              const add = (a: CogsBucket, b: CogsBucket): CogsBucket => ({
                food: a.food + b.food, drinks: a.drinks + b.drinks,
                packaging: a.packaging + b.packaging, total: a.total + b.total,
              });
              if (!colKey.startsWith('FY')) {
                return colKey >= COGS_FROM && gmDriver(colKey) === null ? (groupCogs[colKey] ?? null) : null;
              }
              /* A month still on its forecast margin is left out: its COGS come from there. */
              const months = Object.entries(groupCogs).filter(([k]) => k.startsWith(colKey.slice(2) + '-') && gmDriver(k) === null);
              if (months.length === 0) return null;
              return months.reduce<CogsBucket>((acc, [, v]) => add(acc, v), { food: 0, drinks: 0, packaging: 0, total: 0 });
            };

            /* ── The cost forecast: a margin per month drives COGS ──────────── */
            /** The margin set for a month, until the month is closed and its bills are in — then they win. */
            const openFrom = firstOpenMonth();
            const gmDriver = (colKey: string): number | null =>
              colKey.startsWith('FY') || (colKey < openFrom && groupCogs[colKey]) ? null : (GM_FORECAST[colKey] ?? null);
            const cogsForecastMonth = (month: string): number | null => {
              const g = gmDriver(month);
              return g === null ? null : grandTotal(month).total * (1 - g / 100);
            };
            const forecastCogsMonths = (year: string) =>
              Object.keys(GM_FORECAST).filter(m => m.startsWith(year + '-') && gmDriver(m) !== null);
            /** COGS in total: the bills where they are in, the margin's figure where not. */
            const cogsTotal = (colKey: string): number | null => {
              if (!colKey.startsWith('FY')) {
                const f = cogsForecastMonth(colKey);
                if (f !== null) return f;
                const c = cogsFor(colKey);
                return c ? c.total : null;
              }
              const actual = cogsFor(colKey)?.total ?? null;
              const fc = forecastCogsMonths(colKey.slice(2)).map(cogsForecastMonth).filter((v): v is number => v !== null);
              if (actual === null && !fc.length) return null;
              return (actual ?? 0) + fc.reduce((t, v) => t + v, 0);
            };
            /** Forecast months of a column that carry a split into food, drinks and packaging. */
            const splitMonths = (colKey: string) => Object.keys(COGS_SPLIT)
              .filter(m => (colKey.startsWith('FY') ? m.startsWith(colKey.slice(2)) : m === colKey) && gmDriver(m) !== null);
            /** The three COGS lines: the bills, plus the split of any forecast month that has one. */
            const cogsParts = (colKey: string): CogsBucket | null => {
              const split = splitMonths(colKey);
              const booked = cogsFor(colKey);
              if (!split.length) return booked;
              return split.reduce<CogsBucket>((a, m) => {
                const v = cogsForecastMonth(m) ?? 0, s = COGS_SPLIT[m];
                return { food: a.food + v * s.food, drinks: a.drinks + v * s.drinks, packaging: a.packaging + v * s.packaging, total: a.total + v };
              }, booked ?? { food: 0, drinks: 0, packaging: 0, total: 0 });
            };
            /** Whether a column's COGS rests on the margin forecast, wholly or in part. */
            const cogsIsForecast = (colKey: string) =>
              colKey.startsWith('FY') ? forecastCogsMonths(colKey.slice(2)).length > 0 : gmDriver(colKey) !== null;

            /** A row whose cells are plain numbers, blank where there is nothing to say. */
            const valueLine = (
              rowKey: string, label: string, get: (colKey: string) => number | null,
              /* `drill` makes each figure a button that opens the suppliers
                 behind it. Only the COGS lines use it. `assumed` turns a cell
                 red: a figure somebody entered and will replace, not one the
                 bills or the till produced. */
              opts: { bold?: boolean; indent?: boolean; pct?: boolean; drill?: string;
                      assumed?: (colKey: string) => boolean;
                      /** Orange: worked out from the forecast, like the forecast sales above. */
                      forecast?: (colKey: string) => boolean;
                      drillAssumed?: boolean;
                      /** A zero here is a check that passed, and says so. */
                      zeroIsReconciled?: boolean;
                      /** Blue: a figure taken as printed from a company document, not calculated. */
                      reported?: boolean;
                      /** Every figure opens and closes rows below the line (all months at once). */
                      toggle?: { open: boolean; onClick: () => void; label: string };
                      /** One step further in than indent. */
                      indent2?: boolean } = {},
            ) => (
              <tr key={rowKey} className="border-b border-gray-100 hover:bg-gray-50/60 group"
                style={{ backgroundColor: opts.bold ? '#f9fafb' : '#ffffff' }}>
                <td className={'sticky left-0 z-10 px-4 whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors ' + (opts.bold ? 'py-1.5 text-xs font-bold text-gray-800' : 'py-1 text-[11px] text-gray-600') + (opts.indent2 ? ' pl-12' : opts.indent ? ' pl-8' : '')}
                  style={{ backgroundColor: opts.bold ? '#f9fafb' : '#ffffff' }}>
                  {label}
                  {opts.drill && cogsDrill?.part === opts.drill && (
                    <span className="ml-1 text-[10px] font-normal text-gray-400">by supplier ▾</span>
                  )}
                  {opts.toggle?.open && (
                    <span className="ml-1 text-[10px] font-normal text-gray-400">{opts.toggle.label} ▾</span>
                  )}
                </td>
                {groupMonthCols.map(col => {
                  const fy = col.type === 'fy';
                  const v = get(col.key);
                  const open = !!opts.drill && cogsDrill?.part === opts.drill && cogsDrill.colKey === col.key;
                  const red = !!opts.assumed?.(col.key);
                  const fcst = !red && !!opts.forecast?.(col.key);
                  /* A figure entered by hand has no bills to open — unless the
                     line mixes one with real bills, as staff costs does, where
                     the fold-out names the placeholder among them. A forecast
                     has none either. */
                  const canDrill = !!opts.drill && v !== null && v !== 0 && !fcst && (!red || !!opts.drillAssumed);
                  const tone = red ? 'text-red-600' : fcst ? 'text-orange-500 italic' : opts.reported ? 'text-blue-700' : 'text-gray-800';
                  const body = v === null
                    ? <span className="text-gray-300">—</span>
                    : opts.zeroIsReconciled && v === 0
                      ? <span className="text-green-700 font-semibold" title="Abgestimmt: Anfangssaldo plus alle Bewegungen ergibt genau den Endsaldo des Kontoauszugs">✓ 0</span>
                    : opts.pct
                      ? <span className={tone}>{v.toFixed(1).replace('.', ',')}%</span>
                      : <span className={tone} title={red ? 'Placeholder — to be replaced' : undefined}>
                          {fmtNum(Math.round(v))}
                        </span>;
                  return (
                    <td key={col.key}
                      className={'text-right tabular-nums ' + (opts.bold ? 'py-1.5 text-xs font-bold' : 'py-1 text-[11px]')}
                      style={{ paddingLeft: 4, paddingRight: fy ? 6 : 8,
                        ...(open ? { backgroundColor: '#e0e7ff' }
                          : fy ? { backgroundColor: '#fffbeb', borderLeft: '1px solid #fde68a', borderRight: '1px solid #fde68a' } : {}) }}>
                      {opts.toggle && v !== null && v !== 0 ? (
                        <button onClick={opts.toggle.onClick}
                          title={opts.toggle.open ? 'Hide the ' + opts.toggle.label : 'Show the ' + opts.toggle.label}
                          className="hover:underline decoration-dotted cursor-pointer">
                          {body}
                        </button>
                      ) : canDrill ? (
                        <button
                          onClick={() => setCogsDrill(open ? null : { part: opts.drill!, colKey: col.key })}
                          title={open ? 'Hide the suppliers' : 'Show the suppliers behind this figure'}
                          className="hover:underline decoration-dotted cursor-pointer">
                          {body}
                        </button>
                      ) : body}
                    </td>
                  );
                })}
              </tr>
            );

            const headingRow = (rowKey: string, heading: string) => (
              <tr key={rowKey} className="border-b border-gray-200" style={{ backgroundColor: '#eef2ff' }}>
                <td className="sticky left-0 z-10 px-4 py-1.5 whitespace-nowrap border-r border-gray-100 text-xs font-bold text-gray-800"
                  style={{ backgroundColor: '#eef2ff' }}>{heading}</td>
                {groupMonthCols.map(col => <td key={col.key} style={{ backgroundColor: '#eef2ff' }} />)}
              </tr>
            );

            const spacerRow = (rowKey: string) => (
              <tr key={rowKey} style={{ height: 10 }}>
                <td className="sticky left-0 z-10 bg-white border-r border-gray-100" />
                {groupMonthCols.map(col => <td key={col.key} className="bg-white" />)}
              </tr>
            );

            const cogsPart = (pick: (c: CogsBucket) => number) => (colKey: string) => {
              const c = cogsParts(colKey);
              return c ? pick(c) : null;
            };

            /**
             * The suppliers behind one COGS cell, largest first.
             *
             * `part` is a line of the block — food, drinks, packaging — or
             * 'total' for the three together. A column may be one month or a
             * whole year; both are just a prefix of the invoice date.
             */
            const cogsSuppliers = (part: string, colKey: string) => {
              const prefix = colKey.startsWith('FY') ? colKey.slice(2) + '-' : colKey;
              /* Which bill categories a fold-out covers. The cost-of-goods
                 lines, every SG&A line, and repairs all open the same way. */
              const wanted: string[] = part === 'staff'
                ? [STAFF_CATEGORY]
                : part.startsWith('sga-')
                ? (part === 'sga-total'
                    ? SGA_LINES.flatMap(l => l.categories)
                    : (SGA_LINES.find(l => 'sga-' + l.key === part)?.categories ?? []))
                : Object.entries(COGS_CATEGORIES)
                      .filter(([, key]) => part === 'total' || key === part)
                      .map(([cat]) => cat);
              /* Keyed on the name in lower case: the same supplier is spelled
                 both "Bier-Zentrale Leleithner GmbH" and "BIER-ZENTRALE
                 Leleithner GmbH" across its own invoices, and two lines for one
                 supplier would misread as two suppliers. The spelling shown is
                 whichever the most invoices use. */
              const by = new Map<string, { net: number; bills: number; names: Map<string, number> }>();
              for (const b of gmCostBills) {
                const date = String(b.invoice_date ?? '');
                if (!date.startsWith(prefix) || date.slice(0, 7) < COGS_FROM) continue;
                if (!wanted.includes(String(b.category ?? ''))) continue;
                if (part.startsWith('sga-') && (PAYMENT_PROVIDER.test(String(b.supplier_name ?? '')) || NETTED_IN_SALES.test(String(b.supplier_name ?? '')))) continue;
                const name = String(b.supplier_name ?? '—').trim();
                const key = name.toLowerCase();
                const cur = by.get(key) ?? { net: 0, bills: 0, names: new Map<string, number>() };
                cur.net += billNet(b);
                cur.bills += 1;
                cur.names.set(name, (cur.names.get(name) ?? 0) + 1);
                by.set(key, cur);
              }
              return [...by.values()]
                .map(v => ({
                  name: [...v.names.entries()].sort((a, z) => z[1] - a[1])[0][0],
                  net: v.net,
                  bills: v.bills,
                }))
                .sort((a, z) => z.net - a.net);
            };

            /** The opened-out rows sitting under a COGS line. */
            /**
             * The bookings behind one cash flow cell.
             *
             * A handful of payments reads better one by one — Financing is
             * three Zinsrückzahlungen, and collapsing them to one line for
             * Peters loses what they were. A couple of hundred does not, so
             * past a point they are gathered by counterparty instead.
             */
            const cashflowItems = (bucket: string, colKey: string) => {
              const prefix = colKey.startsWith('FY') ? colKey.slice(2) + '-' : colKey;
              const FINANCING = /darl\.-leistung|zinsr[üu]ckzahlung|gesellschafterdarlehen|darlehen vom/i;
              /* One cost line: the operating payments that belong to it. A staff
                 group is the staff line, narrowed to that group's payees. */
              const staffGroup = bucket.startsWith('staff-') ? bucket.slice(6) : null;
              const costLine = bucket.startsWith('line-') ? bucket.slice(5) : staffGroup ? 'staff' : null;
              const partOf = (t: Record<string, unknown>, line: string) =>
                (cashParts?.(t as unknown as CashTx) ?? [])
                  .filter(p => p.line === line).reduce((s, p) => s + p.amount, 0);
              /* Signed like the line above: out negative, in positive. */
              const value = (t: Record<string, unknown>) => {
                const sign = t.direction === 'in' ? 1 : -1;
                if (costLine) return sign * partOf(t, costLine);
                if (bucket === 'vat') return sign * partOf(t, VAT_LINE);
                const whole = Math.abs(Number(t.amount_cents ?? 0)) / 100;
                return sign * (bucket === 'financing' ? whole : whole - partOf(t, VAT_LINE));
              };
              const hits = (gmFinancing as Record<string, unknown>[]).filter(t => {
                if (!String(t.date ?? '').startsWith(prefix)) return false;
                const narrative = `${t.counterparty ?? ''} ${t.description ?? ''}`;
                const isFin = FINANCING.test(narrative) || t.category === 'C - Financing';
                const isIn = t.direction === 'in';
                const where = isFin ? 'financing'
                  : cashLines?.isRefund(t as unknown as CashTx) ? 'operating'
                  : isIn ? (String(t.category ?? '').startsWith('S - ') ? 'sales' : 'otherIncome')
                  : 'operating';
                return (costLine ? where === 'operating' : bucket === 'vat' ? !isFin : where === bucket)
                  && (!staffGroup || staffGroupOf(t as unknown as CashTx) === staffGroup)
                  && Math.abs(value(t)) >= 0.005;
              });

              /* The Wolt lending is in these two lines but never in the bank,
                 so it has no booking to list. Without a row of its own the
                 fold-out would not add up to the figure above it. */
              const capital = (gmWoltCapital as Record<string, unknown>[])
                .filter(p => String(p.invoice_date ?? '').startsWith(prefix))
                .reduce((s, p) => s + Number(p.wolt_capital ?? 0), 0);
              /* PayPal Working Capital is grossed up exactly the same way, and
                 was missing here: the fold-out came to 8.782 under a Financing
                 line of 10.220. See groupCashflow for the gross-up itself. */
              const paypalWc = (gmBalances as Record<string, unknown>[])
                .filter(d => d.kind === 'paypal' && String(d.month ?? '').startsWith(prefix))
                .reduce((s, d) => s + Number(d.working_capital ?? 0), 0);

              const synthetic = (bucket === 'sales' || bucket === 'financing')
                ? [
                    ...(capital ? [{
                      name: bucket === 'sales'
                        ? 'Wolt Capital — von Wolt einbehalten, nie auf dem Konto'
                        : 'Wolt Capital — Tilgung, vom Auszahlungsbetrag einbehalten',
                      net: bucket === 'sales' ? capital : -capital, bills: 0,
                    }] : []),
                    ...(paypalWc ? [{
                      name: bucket === 'sales'
                        ? 'PayPal Working Capital — im PayPal-Konto einbehalten, nie auf dem Konto'
                        : 'PayPal Working Capital — Tilgung, von jedem Verkauf einbehalten',
                      net: bucket === 'sales' ? paypalWc : -paypalWc, bills: 0,
                    }] : []),
                  ]
                : [];

              if (hits.length <= 25) {
                return hits
                  .map(t => ({
                    name: `${String(t.date).slice(8, 10)}.${String(t.date).slice(5, 7)}. · ${String(t.counterparty ?? '—').slice(0, 34)}`
                      + (t.description ? ` — ${String(t.description).slice(0, 44)}` : ''),
                    net: value(t), bills: 1,
                  }))
                  .concat(synthetic)
                  .sort((a, z) => Math.abs(z.net) - Math.abs(a.net));
              }
              const by = new Map<string, { net: number; bills: number; name: string }>();
              for (const t of hits) {
                /* What came back stands apart from what was paid, or the
                   Krankenkassen's sick pay would vanish inside their contributions. */
                const name = (cashLines?.isRefund(t as unknown as CashTx) ? 'Erstattung · ' : '')
                  + (String(t.counterparty ?? '—').trim() || '—');
                const cur = by.get(name.toLowerCase()) ?? { net: 0, bills: 0, name };
                cur.net += value(t);
                cur.bills += 1;
                by.set(name.toLowerCase(), cur);
              }

              /*
               * On the sales side the withheld loan repayment belongs inside
               * the platform's own line, not beside it. Listed separately it
               * read as though Wolt Capital were a source of income; it is
               * sales money that went to a loan before it reached the bank.
               * So it is added to the Wolt (or PayPal) row, and the name says
               * how that row is made up. Financing keeps its own rows — there
               * the repayment IS the item.
               */
              if (bucket === 'sales') {
                const fold = (re: RegExp, extra: number, label: string) => {
                  if (!extra) return false;
                  const row = [...by.values()].find(r => re.test(r.name));
                  if (!row) return false;
                  const paid = row.net;
                  row.net += extra;
                  row.name = `${row.name} — ${fmtNum(Math.round(paid))} ausgezahlt + ${fmtNum(Math.round(extra))} ${label}`;
                  return true;
                };
                const woltDone = fold(/wolt/i, capital, 'Wolt Capital einbehalten');
                const ppDone = fold(/paypal/i, paypalWc, 'Working Capital einbehalten');
                const rest = synthetic.filter(s =>
                  !(woltDone && /^Wolt Capital/.test(s.name)) && !(ppDone && /^PayPal Working Capital/.test(s.name)));
                return [...by.values(), ...rest].sort((a, z) => Math.abs(z.net) - Math.abs(a.net));
              }
              return [...by.values(), ...synthetic].sort((a, z) => Math.abs(z.net) - Math.abs(a.net));
            };

            /**
             * The providers behind the payment-fee cell.
             *
             * These have no bills to open, so the fold-out is built from the
             * same statements the line itself is built from — otherwise the row
             * would read "No bills" over a figure that is plainly there.
             */
            const paymentFeeItems = (colKey: string) => {
              const match = (month: string) =>
                month >= COGS_FROM
                && (colKey.startsWith('FY') ? month.startsWith(colKey.slice(2)) : month === colKey);

              const by = new Map<string, { name: string; net: number; bills: number }>();
              const add = (name: string, net: number) => {
                if (!net) return;
                const cur = by.get(name) ?? { name, net: 0, bills: 0 };
                cur.net += net;
                cur.bills += 1;
                by.set(name, cur);
              };

              for (const n of gmNexi as Record<string, unknown>[]) {
                const month = String(n.period_end ?? n.period_start ?? '').slice(0, 7);
                if (month && match(month)) add('Nexi — Kartenentgelte (netto)', Number(n.fees_net ?? 0));
              }
              for (const d of gmBalances as Record<string, unknown>[]) {
                const kind = String(d.kind);
                if (!WITHHELD_FEES.includes(kind)) continue;
                const month = String(d.month ?? '').slice(0, 7);
                if (!month || !match(month)) continue;
                add(FEE_LABEL[kind] ?? kind, Math.abs(Number(d.fees ?? 0)));
              }
              return [...by.values()].sort((a, z) => z.net - a.net);
            };

            /**
             * What the staff line is made of.
             *
             * The placeholder is listed as a row of its own rather than left
             * implicit: it is most of the figure, and a reader should be able
             * to see at once how much of the line is a typed number and how
             * much is invoices.
             */
            const staffItems = (colKey: string) => {
              const rows = cogsSuppliers('staff', colKey);
              const entered = staffPlaceholder(colKey);
              const label = payrollTyped(colKey)
                ? 'Lohn + SV (Platzhalter)'
                : 'Lohn + SV (FiBu-Journal)';
              return (entered === null
                ? rows
                : [{ name: label, net: entered - staffBillsInTyped(colKey), bills: 0 }, ...staffLevies(colKey).map(l => ({ ...l, bills: 0 })), ...rows]
              ).sort((a, z) => z.net - a.net);
            };

            /**
             * Which bills moved cost into or out of this column, and why.
             *
             * Both halves are shown: the share a spread bill contributes here,
             * and the whole amount taken back out of the month that was
             * charged. Seeing only the net would make a line that says −5.500
             * unaccountable.
             */
            const adjustmentItems = (colKey: string) => {
              const inCol = (m: string) => colKey.startsWith('FY')
                ? m.startsWith(colKey.slice(2)) : m === colKey;
              const lineOf = new Map<string, string>();
              for (const l of SGA_LINES) for (const c of l.categories) lineOf.set(c, l.key);

              const rows: { name: string; net: number; bills: number }[] = [];
              for (const b of gmCostBills) {
                if (!lineOf.has(String(b.category ?? ''))) continue;
                const start = String(b.period_start ?? '').slice(0, 7);
                const end   = String(b.period_end ?? '').slice(0, 7);
                const booked = String(b.invoice_date ?? '').slice(0, 7);
                const net = Number(b.net_amount ?? 0);
                if (!start || !end || !booked || !net || (start === end && start === booked)) continue;

                const months: string[] = [];
                for (let [y, mo] = start.split('-').map(Number); ; ) {
                  const key = `${y}-${String(mo).padStart(2, '0')}`;
                  months.push(key);
                  if (key === end || months.length > 120) break;
                  if (++mo > 12) { mo = 1; y++; }
                }
                if (months.length < 2 && start === booked) continue;

                const who = String(b.supplier_name ?? '—').slice(0, 34);
                const share = net / months.length;
                const hereCount = months.filter(inCol).length;
                if (hereCount) {
                  rows.push({ name: `${who} · Anteil ${hereCount}/${months.length} Monate`, net: share * hereCount, bills: 1 });
                }
                if (inCol(booked)) {
                  rows.push({ name: `${who} · voller Betrag aus ${booked} herausgenommen`, net: -net, bills: 1 });
                }
              }
              return rows.sort((a, z) => Math.abs(z.net) - Math.abs(a.net));
            };

            const drillRows = (part: string) => {
              if (!cogsDrill || cogsDrill.part !== part) return [];
              const { colKey } = cogsDrill;
              const rows = part === 'sga-adj'
                ? adjustmentItems(colKey)
                : part === 'staff'
                ? staffItems(colKey)
                : part.startsWith('cf-')
                ? cashflowItems(part.slice(3), colKey)
                : part === 'sga-payment_fees'
                  ? paymentFeeItems(colKey)
                  : part === 'sga-total'
                    ? [...cogsSuppliers(part, colKey), ...paymentFeeItems(colKey)]
                        .sort((a, z) => z.net - a.net)
                    : cogsSuppliers(part, colKey);
              /* Shares are taken on magnitudes: against a signed net total a single
                 line can read 916%, which tells nobody anything. */
              const total = rows.reduce((t, r) => t + Math.abs(r.net), 0);
              const colLabel = colKey.startsWith('FY')
                ? 'FY ' + colKey.slice(2)
                : MONTH_ABBR[Number(colKey.slice(5)) - 1] + ' ' + colKey.slice(2, 4);
              if (rows.length === 0) {
                return [(
                  <tr key={part + '-drill-none'} style={{ backgroundColor: '#f8fafc' }}>
                    <td className="sticky left-0 z-10 px-4 py-1 pl-12 text-[11px] text-gray-400 border-r border-gray-100"
                      style={{ backgroundColor: '#f8fafc' }}>
                      {part.startsWith('cf-') ? 'Nothing in ' : 'No bills in '}{colLabel}
                    </td>
                    {groupMonthCols.map(col => <td key={col.key} style={{ backgroundColor: '#f8fafc' }} />)}
                  </tr>
                )];
              }
              return rows.map((r, i) => (
                <tr key={part + '-drill-' + i + r.name} style={{ backgroundColor: '#f8fafc' }}>
                  <td className="sticky left-0 z-10 px-4 py-1 pl-12 text-[11px] text-gray-500 border-r border-gray-100 truncate"
                    style={{ backgroundColor: '#f8fafc', maxWidth: LABEL_W }}
                    title={r.name + ' · ' + r.bills + ' bill' + (r.bills === 1 ? '' : 's')}>
                    <span className="text-gray-400 mr-1">{i + 1}.</span>{r.name}
                  </td>
                  {groupMonthCols.map(col => (
                    <td key={col.key} className="py-1 text-right tabular-nums text-[11px]"
                      style={{ paddingLeft: 4, paddingRight: col.type === 'fy' ? 6 : 8, backgroundColor: '#f8fafc' }}>
                      {col.key === colKey
                        ? <span className="text-gray-700">
                            {fmtNum(Math.round(r.net))}
                            <span className="text-gray-400 ml-1">{total > 0 ? Math.round(Math.abs(r.net) / total * 100) + '%' : ''}</span>
                          </span>
                        : null}
                    </td>
                  ))}
                </tr>
              ));
            };
            /** SG&A and repairs for one column, a month or a whole year. */
            const opexFor = (colKey: string): OpexBucket | null => {
              const add = (a: OpexBucket, b: OpexBucket): OpexBucket => {
                const lines = { ...a.lines };
                for (const [k, v] of Object.entries(b.lines)) lines[k] = (lines[k] ?? 0) + v;
                return { lines, total: a.total + b.total };
              };
              if (!colKey.startsWith('FY')) {
                return colKey >= COGS_FROM ? (groupOpex[colKey] ?? null) : null;
              }
              const months = Object.entries(groupOpex).filter(([k]) => k.startsWith(colKey.slice(2)));
              if (!months.length) return null;
              return months.reduce<OpexBucket>((acc, [, v]) => add(acc, v), { lines: {}, total: 0 });
            };

            /** A figure entered for this line and month: for good, or while the month is open and little is booked. */
            const sgaPlaceholder = (key: string, month: string): number | null => {
              const entered = SGA_PLACEHOLDER[`${key}|${month}`];
              if (entered !== undefined) return entered;
              const expected = SGA_EXPECTED[`${key}|${month}`];
              if (expected === undefined || month < openFrom) return null;
              return expected > (groupOpex[month]?.lines[key] ?? 0) ? expected : null;
            };
            /** The months of a column that have costs at all. */
            const costMonths = (colKey: string) => (colKey.startsWith('FY')
              ? Array.from({ length: 12 }, (_, i) => `${colKey.slice(2)}-${String(i + 1).padStart(2, '0')}`)
              : [colKey]).filter(m => m >= COGS_FROM);
            const sgaAssumed = (key: string, colKey: string) => costMonths(colKey).some(m => sgaPlaceholder(key, m) !== null);

            /** The providers' cut for a month, or a year's worth of months. */
            /* A month still to come: its share of the forecast sales, until the
               providers' statements are in. */
            const feeForecast = (month: string): number | null => {
              const base = PAYMENT_FEE_RATE_FROM[month];
              if (base) {
                const nexiIn = (gmNexi as Record<string, unknown>[]).some(n => String(n.period_end ?? n.period_start ?? '').startsWith(month));
                if (nexiIn) return null;
                const fees = base.reduce((t, m) => t + (groupPaymentFees[m] ?? 0), 0);
                const sales = base.reduce((t, m) => t + grandTotal(m).total, 0);
                return sales > 0 ? grandTotal(month).total * fees / sales : null;
              }
              const pct = PAYMENT_FEE_FORECAST_PCT[month];
              if (pct === undefined || groupPaymentFees[month] !== undefined) return null;
              return grandTotal(month).total * pct / 100;
            };
            const paymentFees = (colKey: string): number | null => {
              if (!colKey.startsWith('FY')) {
                const f = feeForecast(colKey);
                if (f !== null) return f;
                return colKey >= COGS_FROM ? (groupPaymentFees[colKey] ?? null) : null;
              }
              const year = colKey.slice(2);
              const hits = Object.entries(groupPaymentFees)
                .filter(([k]) => k.startsWith(year) && k >= COGS_FROM && feeForecast(k) === null).map(([, v]) => v);
              const fc = [...Object.keys(PAYMENT_FEE_FORECAST_PCT), ...Object.keys(PAYMENT_FEE_RATE_FROM)].filter(m => m.startsWith(year)).map(feeForecast).filter((v): v is number => v !== null);
              const all = [...hits, ...fc];
              return all.length ? all.reduce((t, v) => t + v, 0) : null;
            };
            const feesAreForecast = (colKey: string) => colKey.startsWith('FY')
              ? Object.keys(PAYMENT_FEE_FORECAST_PCT).some(m => m.startsWith(colKey.slice(2)) && feeForecast(m) !== null)
              : feeForecast(colKey) !== null;

            /* Blank, not zero, where no bill carried the category: see SGA_LINES.
               A placeholder stands in for the whole line, not beside it. */
            const sgaMonth = (key: string, month: string): number | null => {
              const entered = sgaPlaceholder(key, month);
              if (entered !== null) return entered;
              /* The one line the bills cannot supply — it comes off the
                 providers' own statements. See SGA_LINES. */
              if (key === 'payment_fees') return paymentFees(month);
              return groupOpex[month]?.lines[key] ?? null;
            };
            /* A year is the sum of its months, each on its own footing: rent typed
               for November does not replace the rent billed in September. */
            const sgaLine = (key: string) => (colKey: string) => {
              const hits = costMonths(colKey).map(m => sgaMonth(key, m)).filter((v): v is number => v !== null);
              return hits.length ? hits.reduce((t, v) => t + v, 0) : null;
            };
            const sgaTotal = (colKey: string) => {
              const hits = SGA_LINES.map(l => sgaLine(l.key)(colKey)).filter((v): v is number => v !== null);
              return hits.length ? hits.reduce((t, v) => t + v, 0) : null;
            };

            /**
             * The payroll for one month: the FiBu-Journal where one is filed,
             * the typed placeholder where not. The journal always wins — it is
             * the payroll's own reconciled figure, and the placeholder only
             * ever existed to stand in for it.
             */
            const payrollMonth = (month: string): { value: number; filed: boolean } | null => {
              const filed = groupPayroll[month];
              if (filed !== undefined) return { value: filed, filed: true };
              const typed = STAFF_PLACEHOLDER[month];
              if (typed === undefined) return null;
              if (!MONTHS_2027.includes(month) || month in STAFF_SET) return { value: typed, filed: false };
              const sales = grandTotal(month).total;
              const value = sales > 0
                ? Math.max(STAFF_BAND_2027.minEur,
                    Math.min(Math.max(typed, sales * STAFF_BAND_2027.floor), sales * STAFF_BAND_2027.cap))
                : typed;
              return { value, filed: false };
            };
            /** Every month a column covers that has a payroll figure of either kind. */
            const payrollMonths = (colKey: string) => {
              if (!colKey.startsWith('FY')) return [colKey];
              const year = colKey.slice(2);
              return [...new Set([...Object.keys(groupPayroll), ...Object.keys(STAFF_PLACEHOLDER)])]
                .filter(m => m.startsWith(year));
            };

            /** Wages, the funds, Lohnsteuer — filed or typed — for a column. */
            const staffPlaceholder = (colKey: string): number | null => {
              const hits = payrollMonths(colKey).map(payrollMonth).filter(Boolean) as { value: number }[];
              return hits.length ? hits.reduce((s, h) => s + h.value, 0) : null;
            };
            /** Whether any month in the column still rests on a typed figure. */
            const payrollTyped = (colKey: string) =>
              payrollMonths(colKey).some(m => payrollMonth(m)?.filed === false);

            /** The levies of the column's months that have a journal, one row each. */
            const staffLevies = (colKey: string) => {
              const by = new Map<string, number>();
              for (const m of payrollMonths(colKey)) {
                if (!payrollMonth(m)?.filed) continue;
                for (const l of staffLeviesFor(m)) by.set(l.name, (by.get(l.name) ?? 0) + l.net);
              }
              return [...by].map(([name, net]) => ({ name, net }));
            };

            /** Invoiced staff of the months still typed: part of the typed figure, not on top of it. */
            const staffBillsInTyped = (colKey: string) => payrollMonths(colKey)
              .filter(m => payrollMonth(m)?.filed === false)
              .reduce((s, m) => s + (groupStaffBills[m] ?? 0), 0);

            /** What the invoiced part of staff costs came to for a column. */
            const staffFromBills = (colKey: string): number | null => {
              if (!colKey.startsWith('FY')) {
                return colKey >= COGS_FROM ? (groupStaffBills[colKey] ?? null) : null;
              }
              const hits = Object.entries(groupStaffBills)
                .filter(([m]) => m.startsWith(colKey.slice(2)) && m >= COGS_FROM);
              return hits.length ? hits.reduce((t, [, v]) => t + v, 0) : null;
            };

            /**
             * Staff costs: the payroll that has no invoice, plus the part that does.
             *
             * Wages, the Krankenkassen and the Lohnsteuer leave as transfers and
             * stand in the placeholder until the payroll is wired in. The agency
             * hours and the benefit cards are invoiced, so they are read from the
             * bills and added — two different costs, not two readings of one.
             */
            const staffCost = (colKey: string): number | null => {
              if (STAFF_FROM_BILLS) return opexFor(colKey) ? 0 : null;
              const entered = staffPlaceholder(colKey);
              const billed = staffFromBills(colKey);
              if (entered === null && billed === null) return null;
              return (entered ?? 0) + (billed ?? 0) - staffBillsInTyped(colKey) + staffLevies(colKey).reduce((s, l) => s + l.net, 0);
            };
            /** Red while any payroll behind it is still a figure somebody typed. */
            const staffIsAssumed = (colKey: string) => payrollTyped(colKey);
            const staffPct = (colKey: string) => {
              const s = staffCost(colKey);
              const sales = grandTotal(colKey).total;
              return s === null || sales <= 0 ? null : (s / sales) * 100;
            };

            /** What the group kept: everything sold, less what the goods cost. */
            const grossProfit = (colKey: string) => {
              const c = cogsTotal(colKey);
              return c === null ? null : grandTotal(colKey).total - c;
            };
            const grossMarginPct = (colKey: string) => {
              const set = gmDriver(colKey);
              if (set !== null) return set;
              const c = cogsTotal(colKey);
              const sales = grandTotal(colKey).total;
              if (c === null || sales <= 0) return null;
              return ((sales - c) / sales) * 100;
            };

            /**
             * EBITDA: gross profit, less what it costs to keep the doors open.
             *
             * Staff counts as whatever its row shows, which for now is the
             * placeholder — so EBITDA rests on that figure wherever one is set,
             * and is overstated by a month's wages wherever one is not.
             */
            /** What periodisation moves into or out of this column. */
            const sgaAdjustment = (colKey: string): number | null => {
              const sum = (pred: (m: string) => boolean) => {
                const hits = Object.entries(groupSgaAdjustments).filter(([m]) => pred(m) && m >= COGS_FROM);
                if (!hits.length) return null;
                const v = hits.reduce((t, [, x]) => t + x, 0);
                /* Rounding in the shares leaves fractions of a cent behind;
                   a line reading 0 where nothing moved is noise. */
                return Math.abs(v) < 0.005 ? null : v;
              };
              return colKey.startsWith('FY')
                ? sum(m => m.startsWith(colKey.slice(2)))
                : (colKey >= COGS_FROM ? sum(m => m === colKey) : null);
            };

            /** SG&A as the month should carry it, once the periods are honoured. */
            const sgaAdjusted = (colKey: string): number | null => {
              const base = sgaTotal(colKey);
              if (base === null) return null;
              return base + (sgaAdjustment(colKey) ?? 0);
            };

            const ebitda = (colKey: string) => {
              const gp = grossProfit(colKey);
              /* The adjusted figure, not the raw one: a year's Wartung landing
                 whole in September is not what September cost to run. */
              const sga = sgaAdjusted(colKey);
              if (gp === null || sga === null) return null;
              return gp - (staffCost(colKey) ?? 0) - sga;
            };
            const ebitdaPct = (colKey: string) => {
              const e = ebitda(colKey);
              const sales = grandTotal(colKey).total;
              return e === null || sales <= 0 ? null : (e / sales) * 100;
            };

            /** A month of a map, or the year's worth for an FY column. */
            const monthOrYear = (map: Record<string, number>) => (colKey: string) => {
              if (!colKey.startsWith('FY')) return map[colKey] ?? null;
              const year = colKey.slice(2);
              const hits = Object.entries(map).filter(([m]) => m.startsWith(year));
              return hits.length ? hits.reduce((s, [, v]) => s + v, 0) : null;
            };

            /* ── Cash flow statement ──────────────────────────────────────
               Where the money went, as against what was earned. It opens and
               closes on the bank's own balances so the two can disagree and be
               seen to; a closing balance derived from the same movements would
               always tie and prove nothing. */
            const openingBalance = (colKey: string) => {
              if (!colKey.startsWith('FY')) return groupBalances[colKey]?.opening ?? null;
              const year = colKey.slice(2);
              const months = Object.keys(groupBalances).filter(m => m.startsWith(year)).sort();
              return months.length ? groupBalances[months[0]].opening : null;
            };
            const closingBalance = (colKey: string) => {
              if (!colKey.startsWith('FY')) return groupBalances[colKey]?.closing ?? null;
              /* A year closes where its last month closed. */
              const year = colKey.slice(2);
              const months = Object.keys(groupBalances).filter(m => m.startsWith(year)).sort();
              return months.length ? groupBalances[months[months.length - 1]].closing : null;
            };
            const regularSales = monthOrYear(groupCashflow.sales);
            const vatSettled   = monthOrYear(groupCashflow.vat);
            const salesAfterVat = (colKey: string) => {
              const s = regularSales(colKey), v = vatSettled(colKey);
              return s === null && v === null ? null : (s ?? 0) + (v ?? 0);
            };
            const otherIncome  = monthOrYear(groupCashflow.otherIncome);
            const operatingOut = monthOrYear(groupCashflow.operating);
            const financingOut = monthOrYear(groupCashflow.financing);

            /**
             * What the four lines fail to explain.
             *
             * Every booking lands in exactly one of them, so against a month
             * whose ledger matches its statement this is zero — September's is,
             * to the cent. It stops being zero when the ledger and the bank
             * disagree, which is the one thing worth being told about.
             */
            const unexplained = (colKey: string) => {
              const open = openingBalance(colKey), close = closingBalance(colKey);
              if (open === null || close === null) return null;
              /* Every line carries its own sign, so the movement is their sum. */
              const movement = (salesAfterVat(colKey) ?? 0) + (otherIncome(colKey) ?? 0)
                + (operatingOut(colKey) ?? 0) + (financingOut(colKey) ?? 0);
              const gap = close - (open + movement);
              /* Zero, not blank, when it reconciles: blank is kept for the months
                 that cannot be checked because no balances are on file. */
              return Math.abs(gap) < 0.005 ? 0 : gap;
            };

            /**
             * A block: the heading, a line per restaurant, then the total.
             *
             * The Total block closes differently — the stores' own total, the
             * catering on top of it, and the group figure — so that the three
             * can be read apart.
             */
            const block = (
              blockKey: string, heading: string, pick: (b: GroupBucket) => number, withCatering = false,
            ) => [
              <tr key={blockKey + '-head'} className="border-b border-gray-200" style={{ backgroundColor: '#eef2ff' }}>
                <td className="sticky left-0 z-10 px-4 py-1.5 whitespace-nowrap border-r border-gray-100 text-xs font-bold text-gray-800"
                  style={{ backgroundColor: '#eef2ff' }}>{heading}</td>
                {groupMonthCols.map(col => <td key={col.key} style={{ backgroundColor: '#eef2ff' }} />)}
              </tr>,
              ...groupRestaurants.map(l => line(blockKey, l.name, pick, k => cellFor(k, l.id), false)),
              line(blockKey, withCatering ? 'Total (stores)' : 'Total', pick, sumAll, true),
              ...(withCatering ? [
                line(blockKey, 'Caterings', pick, cateringFor, false, setCateringDetail),
                line(blockKey, 'Total', pick, grandTotal, true),
              ] : []),
              <tr key={blockKey + '-gap'} style={{ height: 10 }}>
                <td className="sticky left-0 z-10 bg-white border-r border-gray-100" />
                {groupMonthCols.map(col => <td key={col.key} className="bg-white" />)}
              </tr>,
            ];

            /** What stands behind one Caterings figure: every bill, till payments, and any forecast left. */
            const cateringPopup = (colKey: string) => {
              const prefix = colKey.startsWith('FY') ? colKey.slice(2) + '-' : colKey;
              const stores = new Set(groupRestaurants.map(l => l.name.toLowerCase()));
              type CateringRow = { key: string; date: string; customer: string; number: string; note: string; status: string; net: number; file: string };
              const rows: CateringRow[] = [
                ...gmBills
                  .filter(b => String(b.event_date ?? '').startsWith(prefix) && !stores.has(String(b.issuing_location ?? '').toLowerCase()))
                  .map(b => ({
                    key: String(b.id), date: String(b.event_date), customer: String(b.customer_name ?? '—'),
                    number: String(b.invoice_number ?? ''), note: String(b.notes ?? ''), status: String(b.status ?? ''),
                    net: Number(b.net_total ?? 0), file: String(b.file_path ?? ''),
                  })),
                ...TILL_CATERING.filter(c => c.date.startsWith(prefix)).map(c => ({
                  key: 'till-' + c.date, date: c.date, customer: 'Paid at the till', number: '', note: c.note,
                  status: 'paid', net: c.net, file: '',
                })),
              ].sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
              const total = cateringFor(colKey).total;
              const billed = rows.reduce((s, r) => s + r.net, 0);
              const forecast = total - billed;
              const title = colKey.startsWith('FY') ? colKey.slice(2)
                : new Date(colKey + '-15T12:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
              return (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setCateringDetail(null)}>
                  <div className="bg-white rounded-2xl shadow-2xl w-full max-w-[680px] max-h-[85vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
                    <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between sticky top-0 bg-white z-10">
                      <div>
                        <p className="font-bold text-gray-900 text-base">Caterings · {title}</p>
                        <p className="text-xs text-gray-400">{rows.length} catering{rows.length === 1 ? '' : 's'} · net, by event date</p>
                      </div>
                      <button type="button" onClick={() => setCateringDetail(null)} aria-label="Close"
                        className="text-gray-400 hover:text-gray-600 text-xl font-bold leading-none cursor-pointer">✕</button>
                    </div>
                    <table className="w-full text-xs">
                      <tbody>
                        {rows.map(r => (
                          <tr key={r.key} className="border-b border-gray-100 align-top">
                            <td className="pl-6 pr-3 py-2 whitespace-nowrap text-gray-500 tabular-nums">{fmtDate(r.date)}</td>
                            <td className="pr-3 py-2 break-words">
                              <span className="font-semibold text-gray-800">{r.customer}</span>
                              {r.status === 'pending' && <span className="ml-2 px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 text-[10px] font-semibold">unpaid</span>}
                              {r.note && <span className="block text-[11px] text-gray-400">{r.note}</span>}
                            </td>
                            <td className="pr-3 py-2 whitespace-nowrap">
                              {r.file
                                ? <a href={`${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/bills/${r.file}`} target="_blank" rel="noopener noreferrer"
                                    title="Open the bill" className="text-blue-600 hover:underline">{r.number || 'Bill'}</a>
                                : <span className="text-gray-500">{r.number}</span>}
                            </td>
                            <td className="pr-6 py-2 text-right whitespace-nowrap tabular-nums text-gray-800">{fmt(r.net)}</td>
                          </tr>
                        ))}
                        {forecast > 0.5 && (
                          <tr className="border-b border-gray-100 text-orange-500 italic">
                            <td className="pl-6 pr-3 py-2" />
                            <td className="pr-3 py-2" colSpan={2}>Forecast for the days still to come</td>
                            <td className="pr-6 py-2 text-right whitespace-nowrap tabular-nums">{fmt(forecast)}</td>
                          </tr>
                        )}
                        <tr className="bg-gray-50 font-bold text-gray-900">
                          <td className="pl-6 pr-3 py-2.5" colSpan={3}>Total</td>
                          <td className="pr-6 py-2.5 text-right whitespace-nowrap tabular-nums">{fmt(total)}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            };

            return (
              <div className="flex-1 min-h-0 flex flex-col border border-gray-200 rounded-xl overflow-hidden shadow-sm">
                {cateringDetail && cateringPopup(cateringDetail)}
                <div className="flex-1 min-h-0 overflow-x-scroll overflow-y-auto scrollbar-always">
                  <table className="text-xs border-collapse" style={{ minWidth: LABEL_W + groupMonthCols.length * COL_W_MN }}>
                    <thead className="sticky top-0 z-30">
                      <tr style={{ backgroundColor: '#111827' }}>
                        <th className="sticky left-0 z-20 px-4 py-3 text-left text-xs font-semibold text-gray-400 uppercase tracking-wider whitespace-nowrap border-r border-gray-700"
                          style={{ backgroundColor: '#111827', minWidth: LABEL_W, width: LABEL_W }}>
                          NET SALES / MONTH
                        </th>
                        {groupMonthCols.map(col => (
                          <th key={col.key} className="py-3 text-right font-bold whitespace-nowrap border-l border-gray-700"
                            style={{ minWidth: COL_W_MN, width: COL_W_MN, paddingLeft: 4, paddingRight: 8,
                              color: col.type === 'fy' ? '#e5e7eb' : '#9ca3af' }}>
                            {col.type === 'fy' ? 'FY ' + col.year : MONTH_ABBR[col.month - 1] + ' ' + String(col.year).slice(2)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {block('lunch',  'Net sales · Lunch',  b => b.lunch)}
                      {block('dinner', 'Net sales · Dinner', b => b.dinner)}
                      {block('total',  'Net sales · Total',  b => b.total, true)}
                      {headingRow('cogs-head', 'COGS')}
                      {valueLine('cogs-food',      'Food Cost',   cogsPart(c => c.food),      { indent: true, drill: 'food', forecast: c => splitMonths(c).length > 0 })}
                      {drillRows('food')}
                      {valueLine('cogs-drinks',    'Drinks Cost', cogsPart(c => c.drinks),    { indent: true, drill: 'drinks', forecast: c => splitMonths(c).length > 0 })}
                      {drillRows('drinks')}
                      {valueLine('cogs-packaging', 'Packaging',   cogsPart(c => c.packaging), { indent: true, drill: 'packaging', forecast: c => splitMonths(c).length > 0 })}
                      {drillRows('packaging')}
                      {valueLine('cogs-total',     'Total',       cogsTotal,                  { bold: true, drill: 'total', forecast: cogsIsForecast })}
                      {drillRows('total')}
                      {spacerRow('cogs-gap')}
                      {headingRow('gm-head', 'Gross margin')}
                      {valueLine('gm-abs', 'Gross profit',   grossProfit,    { bold: true, forecast: cogsIsForecast })}
                      {valueLine('gm-pct', 'Gross margin %', grossMarginPct, { indent: true, pct: true, assumed: c => gmDriver(c) !== null, forecast: cogsIsForecast })}
                      {spacerRow('gm-gap')}

                      {headingRow('staff-head', 'Staff costs')}
                      {valueLine('staff-abs', 'Staff costs',   staffCost, { bold: true, assumed: staffIsAssumed, drill: 'staff', drillAssumed: true })}
                      {drillRows('staff')}
                      {valueLine('staff-pct', 'as % of sales', staffPct,  { indent: true, pct: true, forecast: cogsIsForecast })}
                      {spacerRow('staff-gap')}

                      {headingRow('sga-head', 'SG&A')}
                      {SGA_LINES.flatMap(l => [
                        valueLine('sga-' + l.key, l.label, sgaLine(l.key), {
                          indent: true,
                          /* A placeholder has no bills behind it to open. */
                          drill: 'sga-' + l.key,
                          assumed: colKey => sgaAssumed(l.key, colKey)
                            || (l.key === 'payment_fees' && !colKey.startsWith('FY') && !!PAYMENT_FEE_RATE_FROM[colKey] && feeForecast(colKey) !== null),
                          forecast: l.key === 'payment_fees' ? feesAreForecast : undefined,
                        }),
                        ...drillRows('sga-' + l.key),
                      ])}
                      {valueLine('sga-total', 'Total SG&A', sgaTotal, { bold: true, drill: 'sga-total', forecast: cogsIsForecast })}
                      {drillRows('sga-total')}
                      {valueLine('sga-adj', 'Adjustments', sgaAdjustment, { indent: true, drill: 'sga-adj' })}
                      {drillRows('sga-adj')}
                      {valueLine('sga-adjusted', 'Total adjusted SG&A', sgaAdjusted, { bold: true, forecast: cogsIsForecast })}
                      {spacerRow('sga-gap')}

                      {headingRow('ebitda-head', 'EBITDA')}
                      {valueLine('ebitda-abs', 'EBITDA',          ebitda,    { bold: true, forecast: cogsIsForecast })}
                      {valueLine('ebitda-pct', 'EBITDA margin %', ebitdaPct, { indent: true, pct: true, forecast: cogsIsForecast })}
                      {spacerRow('ebitda-gap')}

                      {headingRow('cf-head', 'Cash Flow Statement')}
                      {valueLine('cf-open',  'Opening balance',  openingBalance, { bold: true, reported: true })}
                      {valueLine('cf-sales', 'Regular sales',   regularSales, { indent: true, drill: 'cf-sales' })}
                      {drillRows('cf-sales')}
                      {valueLine('cf-vat', 'VAT paid / refunded', vatSettled, { indent: true, drill: 'cf-vat' })}
                      {drillRows('cf-vat')}
                      {valueLine('cf-sales-net', 'Sales after VAT', salesAfterVat, { bold: true })}
                      {/* Only while money in has no category yet; everything else
                          has a place in sales or against its cost. */}
                      {Object.keys(groupCashflow.otherIncome).length > 0 && valueLine(
                        'cf-other', 'Other income (uncategorised)', otherIncome, { indent: true, drill: 'cf-otherIncome' })}
                      {drillRows('cf-otherIncome')}
                      {CASH_LINES.flatMap(l => l.key === 'staff' ? [
                        /* Staff costs opens into its four groups, each of which
                           opens into its payees for the month clicked. */
                        valueLine('cf-line-staff', l.label, monthOrYear(groupCashflow.lines.staff ?? {}), {
                          indent: true,
                          toggle: { open: staffSplit, label: 'by type', onClick: () => {
                            if (staffSplit && cogsDrill?.part.startsWith('cf-staff-')) setCogsDrill(null);
                            setStaffSplit(v => !v);
                          } },
                        }),
                        ...(staffSplit ? STAFF_GROUPS.flatMap(g => [
                          valueLine('cf-staff-' + g.key, g.label, monthOrYear(groupCashflow.staffGroups[g.key] ?? {}),
                            { indent2: true, drill: 'cf-staff-' + g.key }),
                          ...drillRows('cf-staff-' + g.key),
                        ]) : []),
                      ] : [
                        valueLine('cf-line-' + l.key, l.label, monthOrYear(groupCashflow.lines[l.key] ?? {}),
                          { indent: true, drill: 'cf-line-' + l.key }),
                        ...drillRows('cf-line-' + l.key),
                      ])}
                      {valueLine('cf-op',    'Total operating costs', operatingOut, { bold: true, drill: 'cf-operating' })}
                      {drillRows('cf-operating')}
                      {valueLine('cf-fin',   'Financing',       financingOut, { indent: true, drill: 'cf-financing' })}
                      {drillRows('cf-financing')}
                      {valueLine('cf-gap',   'Other (unexplained)', unexplained, { indent: true, zeroIsReconciled: true })}
                      {valueLine('cf-close', 'Closing balance',  closingBalance, { bold: true, reported: true })}
                    </tbody>
                  </table>
                </div>
                <div className="border-t border-gray-100 bg-gray-50">
                  <button onClick={() => setShowPnlNote(v => !v)}
                    className="w-full px-4 py-1.5 text-left text-[11px] font-semibold text-gray-500 hover:text-gray-700 cursor-pointer">
                    How these figures are built {showPnlNote ? '▴' : '▾'}
                  </button>
                </div>
                <div className={'px-4 py-2 border-t border-gray-100 bg-gray-50 text-[11px] text-gray-500 '
                  + (showPnlNote ? '' : 'hidden')}>
                  Net sales are the till plus Webshop, Wolt, Lieferando and catering invoices — the same figure as
                  &ldquo;Total net sales&rdquo; on the daily sheet. Total is every row of the month, so a shift left
                  unset counts in Total without landing in Lunch or Dinner. A catering invoice issued in a
                  restaurant&rsquo;s name counts to that restaurant; one issued as &ldquo;Catering&rdquo; or
                  &ldquo;Other&rdquo; was sold out of no store and sits on the Caterings line, so Total (stores)
                  stays exactly the sum of its columns and Total is the group.
                  {' '}COGS is the net of every incoming bill categorised Food Cost, Drinks Cost or Packaging,
                  by invoice date. It starts at {COGS_FROM} — earlier months are missing whole runs of supplier
                  invoices, and a cost line built on some of them would only flatter the margin, so those cells
                  are left empty and the gross margin with them.
                  {' '}SG&amp;A is read the same way, from the bills by invoice date, and a line shows blank
                  rather than zero where no bill carried its category that month — rent above all is still paid
                  without an invoice reaching the inbox, so a 0 would read as &ldquo;nothing was spent&rdquo;
                  when it means &ldquo;nothing was filed&rdquo;. Every cost line opens to show its suppliers.
                  {' '}EBITDA is gross profit less staff and SG&amp;A, repairs included: a ventilation
                  overhaul is lumpy but it is still a cost of keeping the doors open. The staff figure is a
                  placeholder, shown in red, and EBITDA rests on it until the payroll is wired in.
                  {' '}The cash flow statement is separate and answers a different question — where the money
                  went, not what was earned. It opens and closes on the bank&rsquo;s own balances, read off the
                  Kontoauszug, so that the ledger and the bank can disagree and be seen to; a closing balance
                  derived from the same movements would always tie and prove nothing. Every booking falls in
                  exactly one of the lines, which is why they reach the closing balance exactly —
                  September does, to the cent. &ldquo;Other&rdquo; is the residual and stays empty unless the
                  two disagree.
                  {' '}Operating costs are split into the P&amp;L&rsquo;s own cost lines: by the bill a payment is
                  linked to, else by what that payee&rsquo;s bills are usually booked as, else by the booking&rsquo;s
                  category. They are payments including VAT in the month they left the account, so they differ from
                  the P&amp;L, which is net and by invoice month. VAT paid to or refunded by the tax office
                  is not a cost: it adjusts sales. The Lohnsteuer part of the same debit counts to staff costs.
                  {' '}Money coming back on a cost is deducted from that cost: sick pay (U1/U2) from staff costs,
                  supplier refunds from COGS, the sub-tenant&rsquo;s rent from rent.
                  {' '}Every line carries its own sign: money in positive, money out negative, so the
                  movement is simply their sum.
                  {' '}Wolt and PayPal both withhold their lending from the payout, so that money never
                  reaches the account. It is added back to Regular sales and taken out again under Financing,
                  because it is borrowing repaid rather than trade not done. The two cancel, so the closing
                  balance is unaffected either way, and the P&amp;L&rsquo;s own sales figures are untouched —
                  those come from the till and the webshop, not from this statement.
                </div>
              </div>
            );
          })()
        ) : Object.keys(monthMapAll).length === 0 ? (
              <div className="flex flex-col items-center justify-center h-40 text-gray-400 gap-2 border border-dashed border-gray-200 rounded-xl">
                <TableProperties size={28} className="text-gray-200" />
                <p className="text-sm font-medium">No monthly reports for {location.name} · {year}</p>
                <p className="text-xs">Upload a monthly Z-report CSV in the Upload tab</p>
                <button onClick={() => setActiveTab('upload')}
                  className="mt-1 px-4 py-2 bg-[#1B5E20] text-white text-xs font-semibold rounded-lg hover:bg-[#2E7D32] transition-colors">
                  Go to Upload
                </button>
              </div>
            ) : (
              <div className="flex-1 min-h-0 flex flex-col border border-gray-200 rounded-xl overflow-hidden shadow-sm">
                {/* Bounded by the flex parent, as the daily and weekly tables are, so
                    the horizontal scrollbar sits on screen rather than below the fold. */}
                <div className="flex-1 min-h-0 overflow-x-scroll overflow-y-auto scrollbar-always">
                  <table className="text-xs border-collapse" style={{ minWidth: LABEL_W + monthCols.length * COL_W_MN }}>
                    <thead className="sticky top-0 z-30">
                      <tr style={{ backgroundColor:'#111827' }}>
                        <th className="sticky left-0 z-20 px-4 py-3 text-left text-xs font-semibold text-gray-400 uppercase tracking-wider whitespace-nowrap border-r border-gray-700"
                          style={{ backgroundColor:'#111827', minWidth:LABEL_W, width:LABEL_W }}>
                          METRIC / MONTH
                        </th>
                        {monthCols.map(col => {
                          if (col.type === 'fy') {
                            return (
                              <th key={col.key} className="py-3 text-right font-bold whitespace-nowrap border-l border-gray-700"
                                style={{ minWidth:COL_W_MN, width:COL_W_MN, paddingLeft:4, paddingRight:8, color:'#e5e7eb' }}>
                                FY {col.year}
                              </th>
                            );
                          }
                          const hasData  = !!monthMapAll[col.key];
                          const isCurMon = col.year === todayYear && col.month === todayMonth;
                          return (
                            <th key={col.key} className="py-3 text-right font-bold whitespace-nowrap tabular-nums"
                              style={{ minWidth:COL_W_MN, width:COL_W_MN, paddingLeft:4, paddingRight:8,
                                color: isCurMon ? '#ffffff' : hasData ? '#93c5fd' : '#4b5563',
                                borderBottom: isCurMon ? '2px solid #3b82f6' : 'none' }}>
                              {MONTHS[col.month - 1]}
                              {/* The year has to be on the column now that the table spans several. */}
                              <span className="block font-normal text-[9px] tracking-normal text-gray-500">
                                {col.year}
                              </span>
                            </th>
                          );
                        })}
                      </tr>
                    </thead>
                    {/* ── 1) Summary — the daily net-sales blocks, by month ── */}
                    {(() => {
                      type Ch = 'orderbird' | 'webshop' | 'wolt' | 'lieferando' | 'bills' | 'tgtg' | 'forecast';
                      type Sh = 'lunch' | 'dinner' | 'day';
                      const cell = (mk: string, sh: Sh, ch: Ch) => monthlySummary[mk]?.[sh][ch] ?? 0;
                      const fyCell = (y: number, sh: Sh, ch: Ch) =>
                        Object.entries(monthlySummary).filter(([k]) => k.startsWith(`${y}-`))
                          .reduce((t, [, m]) => t + m[sh][ch], 0);
                      const totalOf = (sums: ChannelSums) =>
                        sums.orderbird + sums.webshop + sums.wolt + sums.lieferando + sums.bills + sums.tgtg + sums.forecast;
                      const cellTotal = (mk: string, sh: Sh) => monthlySummary[mk] ? totalOf(monthlySummary[mk][sh]) : 0;
                      const fyTotal   = (y: number, sh: Sh) =>
                        Object.entries(monthlySummary).filter(([k]) => k.startsWith(`${y}-`))
                          .reduce((t, [, m]) => t + totalOf(m[sh]), 0);

                      const num = (v: number, cls: string) =>
                        v > 0 ? <span className={cls}>{fmtNum(v)}</span> : <span className="text-gray-300">—</span>;
                      const shiftsIn = (mk: string, sh: 'lunch' | 'dinner') => monthlySummary[mk]?.shifts[sh].size ?? 0;
                      const shiftsFy = (y: number, sh: 'lunch' | 'dinner') =>
                        Object.entries(monthlySummary).filter(([k]) => k.startsWith(`${y}-`))
                          .reduce((t, [, m]) => t + m.shifts[sh].size, 0);
                      /** Average over the shifts actually worked, so a short month is not a slump. */
                      const perShift = (total: number, shifts: number) => (shifts > 0 ? total / shifts : 0);
                      /** The same month a year earlier: "2026-03" → "2025-03". */
                      const yearAgo = (mk: string) => `${Number(mk.slice(0, 4)) - 1}${mk.slice(4)}`;
                      /** Percentage change, or NaN when either side is missing. */
                      const yoy = (now: number, before: number) =>
                        now > 0 && before > 0 ? ((now - before) / before) * 100 : NaN;

                      /** One row across every column, given a value per month and per year. */
                      const line = (
                        key: string, label: string,
                        month: (mk: string) => number, fy: (y: number) => number,
                        opts: { header?: boolean; total?: boolean; placeholder?: boolean; derived?: boolean; count?: boolean; pctDelta?: boolean; forecast?: boolean } = {},
                      ) => {
                        const bg = opts.header ? '#eef2ff' : opts.total ? '#f0fdf4' : '#ffffff';
                        const labelCls = opts.header  ? 'text-xs font-bold text-gray-800'
                                       : opts.total   ? 'text-xs font-bold text-[#1B5E20]'
                                       : opts.derived ? 'text-[11px] text-gray-400 italic pl-8'
                                       : opts.forecast ? 'text-[11px] text-orange-500 italic pl-8'
                                                      : 'text-[11px] text-gray-600 pl-8';
                        const valCls = opts.total ? 'font-bold text-[#1B5E20]' : opts.derived ? 'text-gray-500' : opts.forecast ? 'text-orange-500 italic' : 'text-blue-700';
                        return (
                          <tr key={key} className={`border-b ${opts.header ? 'border-gray-200' : 'border-gray-100'} hover:bg-gray-50/60 group`} style={{ backgroundColor: bg }}>
                            <td className={`sticky left-0 z-10 px-4 ${opts.header ? 'py-1.5' : 'py-1'} whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors ${labelCls}`}
                              style={{ backgroundColor: bg }}>
                              {label}
                            </td>
                            {monthCols.map(col => {
                              const isCurMon = col.type === 'month' && col.year === todayYear && col.month === todayMonth;
                              const v = opts.header || opts.placeholder ? 0
                                      : col.type === 'fy' ? fy(col.year) : month(col.key);
                              return (
                                <td key={col.key}
                                  className={`${opts.header ? 'py-1.5' : 'py-1'} text-right tabular-nums text-xs ${col.type === 'fy' ? 'border-l border-gray-200' : ''}`}
                                  style={{ paddingLeft:4, paddingRight:8,
                                    backgroundColor: col.type === 'fy' ? (opts.total ? '#ecfdf5' : '#f8fafc') : isCurMon ? 'rgba(59,130,246,0.04)' : undefined }}>
                                  {opts.header ? null
                                    : opts.count ? (v > 0 ? <span className={valCls}>{v}</span> : <span className="text-gray-300">—</span>)
                                    : opts.pctDelta ? (Number.isFinite(v)
                                        ? <span className={v >= 0 ? 'text-green-600' : 'text-red-500'}>{v >= 0 ? '+' : ''}{v.toFixed(0)}%</span>
                                        : <span className="text-gray-300">—</span>)
                                    : num(v, valCls)}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      };

                      /* The same rows, in the same order, as the daily summary. */
                      const block = (sh: Sh, title: string, totalLabel: string) => [
                        line(`${sh}-hdr`, title, () => 0, () => 0, { header: true }),
                        line(`${sh}-ob`,   'Orderbird', mk => cell(mk, sh, 'orderbird'), y => fyCell(y, sh, 'orderbird')),
                        line(`${sh}-ws`,   'Webshop',   mk => cell(mk, sh, 'webshop'),   y => fyCell(y, sh, 'webshop')),
                        line(`${sh}-wo`,   'Wolt',      mk => cell(mk, sh, 'wolt'),      y => fyCell(y, sh, 'wolt')),
                        line(`${sh}-li`,   'Lieferando', mk => cell(mk, sh, 'lieferando'), y => fyCell(y, sh, 'lieferando')),
                        line(`${sh}-bi`,   'Bills',     mk => cell(mk, sh, 'bills'),     y => fyCell(y, sh, 'bills')),
                        line(`${sh}-tg`,   'Too Good To Go', mk => cell(mk, sh, 'tgtg'), y => fyCell(y, sh, 'tgtg')),
                        line(`${sh}-fc`,   'Forecast (not yet reported)', mk => cell(mk, sh, 'forecast'), y => fyCell(y, sh, 'forecast'), { forecast: true }),
                        line(`${sh}-tot`,  totalLabel, mk => cellTotal(mk, sh), y => fyTotal(y, sh), { total: true }),
                        /* A month's takings mean little without the shifts behind them: a
                           short month and a slow one look the same until you divide. */
                        /* The all-day block has no shift count to divide by, so its growth
                           is the plain one: this month's takings against the same month a
                           year ago. */
                        ...(sh === 'day' ? [
                          line(`${sh}-yoy`, 'Y/Y Sales growth (%)',
                            mk => yoy(cellTotal(mk, sh), cellTotal(yearAgo(mk), sh)),
                            y  => yoy(fyTotal(y, sh),    fyTotal(y - 1, sh)),
                            { derived: true, pctDelta: true }),
                        ] : [
                          line(`${sh}-n`,   '# of Shifts',
                            mk => shiftsIn(mk, sh), y => shiftsFy(y, sh), { derived: true, count: true }),
                          line(`${sh}-avg`, 'Av. net sales / Shift',
                            mk => perShift(cellTotal(mk, sh), shiftsIn(mk, sh)),
                            y  => perShift(fyTotal(y, sh),   shiftsFy(y, sh)),
                            { derived: true }),
                          /* Growth in what a shift earns, against the same month a year
                             earlier — the number the two rows above exist to produce. */
                          line(`${sh}-yoy`, 'Y/Y Sales growth (%)',
                            mk => yoy(perShift(cellTotal(mk, sh), shiftsIn(mk, sh)),
                                      perShift(cellTotal(yearAgo(mk), sh), shiftsIn(yearAgo(mk), sh))),
                            y  => yoy(perShift(fyTotal(y, sh),     shiftsFy(y, sh)),
                                      perShift(fyTotal(y - 1, sh), shiftsFy(y - 1, sh))),
                            { derived: true, pctDelta: true }),
                        ]),
                        <tr key={`${sh}-gap`}><td colSpan={monthCols.length + 1} style={{ height: 8, backgroundColor: '#f9fafb' }} /></tr>,
                      ];

                      return (
                        <tbody>
                          <tr>
                            <td colSpan={monthCols.length + 1} className="sticky left-0 px-4 py-2 text-xs font-bold uppercase tracking-widest text-white"
                              style={{ backgroundColor: '#0f172a' }}>
                              1) Summary
                            </td>
                          </tr>
                          {block('lunch',  'Net sales · Lunch',  'Total net sales · Lunch')}
                          {block('dinner', 'Net sales · Dinner', 'Total net sales · Dinner')}
                          {block('day',    'Net sales · Day',    'Total net sales · All day')}
                        </tbody>
                      );
                    })()}

                    <tbody>
                      {MONTHLY_ROWS.map((row, i) => {
                        if (row.type === 'section') {
                          return (
                            <tr key={i}>
                              <td colSpan={monthCols.length + 1} className="sticky left-0 px-4 py-2 text-xs font-bold uppercase tracking-widest"
                                style={{ backgroundColor:'#f3f4f6', color:'#374151', letterSpacing:'0.08em' }}>
                                {row.label}
                              </td>
                            </tr>
                          );
                        }
                        const isBold = row.type === 'bold';
                        const isPct  = row.type === 'pct';
                        const bg     = isBold ? '#f0fdf4' : '#ffffff';
                        return (
                          <tr key={i} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor:bg }}>
                            <td className={`sticky left-0 z-10 px-4 py-2 whitespace-nowrap border-r border-gray-100 group-hover:bg-gray-50 transition-colors ${
                              isBold ? 'font-bold text-gray-900' : isPct ? 'pl-8 text-gray-400 italic' : 'text-gray-700'
                            }`} style={{ backgroundColor:bg }}>
                              {row.label}
                            </td>
                            {monthCols.map(col => {
                              if (col.type === 'fy') {
                                const fy = fyTotalFor(col.year);
                                return (
                                  <td key={col.key} className={`py-2 text-right tabular-nums border-l border-gray-200 ${isBold ? 'font-bold' : ''}`}
                                    style={{ paddingLeft:4, paddingRight:8, backgroundColor:'#f8fafc' }}>
                                    {isPct || !fy ? <span className="text-gray-300">—</span> : (() => {
                                      const val = row.getValue?.(fy, fyTotalFor(col.year - 1)) ?? null;
                                      if (val === null) return <span className="text-gray-300">—</span>;
                                      if (row.format === 'currency') return <span className={row.color === 'blue' ? 'text-blue-700' : 'text-gray-900'}>{fmtNum(val)}</span>;
                                      if (row.format === 'count')    return <span className="text-gray-700">{Math.round(val)}</span>;
                                      return <span className="text-gray-300">—</span>;
                                    })()}
                                  </td>
                                );
                              }
                              const isCurMon = col.year === todayYear && col.month === todayMonth;
                              return (
                                <td key={col.key} className={`py-2 text-right tabular-nums ${isBold ? 'font-bold' : ''}`}
                                  style={{ paddingLeft:4, paddingRight:8, backgroundColor: isCurMon ? 'rgba(59,130,246,0.04)' : undefined }}>
                                  {renderMonthCell(row, col.year, col.month)}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    </tbody>

                    {/* ── Operating costs from bills ── */}
                    {billCategories.length > 0 && (() => {
                      const fmtCost = (v: number | undefined) =>
                        v && v > 0 ? <span className="text-gray-900">{fmtNum(v)}</span> : <span className="text-gray-300">—</span>;
                      // FY totals per category
                      /** A year's cost for one category, and for everything. */
                      const catFY = (cat: string, y: number) =>
                        Object.entries(billMonthMap)
                          .filter(([k]) => k.startsWith(`${y}-`))
                          .reduce((t, [, mo]) => t + (mo[cat] ?? 0), 0);
                      const costOfMonth = (key: string) =>
                        Object.values(billMonthMap[key] ?? {}).reduce((t, v) => t + v, 0);
                      const costOfYear = (y: number) =>
                        Object.entries(billMonthMap)
                          .filter(([k]) => k.startsWith(`${y}-`))
                          .reduce((t, [, mo]) => t + Object.values(mo).reduce((x, v) => x + v, 0), 0);
                      const netOfMonth = (key: string) => monthMapAll[key]?.net_total ?? 0;
                      const netOfYear  = (y: number) => fyTotalFor(y)?.net_total ?? 0;
                      return (
                        <>
                          <tbody>
                            <tr>
                              <td colSpan={monthCols.length + 1} className="sticky left-0 px-4 py-2 text-xs font-bold uppercase tracking-widest text-white"
                                style={{ backgroundColor: '#0f172a' }}>
                                Operating Costs · {location?.name}
                              </td>
                            </tr>
                            {billCategories.map((cat) => {
                              return (
                                <tr key={cat} className="border-b border-gray-100 hover:bg-gray-50/60 group" style={{ backgroundColor:'#ffffff' }}>
                                  <td className="sticky left-0 z-10 px-4 py-2 whitespace-nowrap border-r border-gray-100 text-gray-700 group-hover:bg-gray-50 transition-colors"
                                    style={{ backgroundColor:'#ffffff' }}>
                                    {cat}
                                  </td>
                                  {monthCols.map(col => {
                                    if (col.type === 'fy') {
                                      const v = catFY(cat, col.year);
                                      return (
                                        <td key={col.key} className="py-2 text-right tabular-nums border-l border-gray-200"
                                          style={{ paddingLeft:4, paddingRight:8, backgroundColor:'#f8fafc' }}>
                                          {v > 0 ? <span className="text-gray-900">{fmtNum(v)}</span> : <span className="text-gray-300">—</span>}
                                        </td>
                                      );
                                    }
                                    const isCurMon = col.year === todayYear && col.month === todayMonth;
                                    return (
                                      <td key={col.key} className="py-2 text-right tabular-nums"
                                        style={{ paddingLeft:4, paddingRight:8, backgroundColor: isCurMon ? 'rgba(59,130,246,0.04)' : undefined }}>
                                        {fmtCost(billMonthMap[col.key]?.[cat])}
                                      </td>
                                    );
                                  })}
                                </tr>
                              );
                            })}
                            {/* Total operating costs */}
                            <tr className="border-b border-gray-200" style={{ backgroundColor:'#f8fafc' }}>
                              <td className="sticky left-0 z-10 px-4 py-2 font-bold text-gray-900 whitespace-nowrap border-r border-gray-200"
                                style={{ backgroundColor:'#f8fafc' }}>
                                Total Operating Costs
                              </td>
                              {monthCols.map(col => {
                                const total = col.type === 'fy' ? costOfYear(col.year) : costOfMonth(col.key);
                                const isCurMon = col.type === 'month' && col.year === todayYear && col.month === todayMonth;
                                return (
                                  <td key={col.key} className={`py-2 text-right font-bold tabular-nums ${col.type === 'fy' ? 'border-l border-gray-200' : ''}`}
                                    style={{ paddingLeft:4, paddingRight:8,
                                      backgroundColor: col.type === 'fy' ? '#f1f5f9' : isCurMon ? 'rgba(59,130,246,0.04)' : undefined }}>
                                    {total > 0 ? <span className="text-gray-900">{fmtNum(total)}</span> : <span className="text-gray-300">—</span>}
                                  </td>
                                );
                              })}
                            </tr>
                          </tbody>
                          {/* Gross profit (net revenue - operating costs) */}
                          <tbody>
                            <tr style={{ backgroundColor:'#f0fdf4' }} className="border-b border-gray-100">
                              <td className="sticky left-0 z-10 px-4 py-2 font-bold text-gray-900 whitespace-nowrap border-r border-gray-100"
                                style={{ backgroundColor:'#f0fdf4' }}>
                                Gross Profit
                              </td>
                              {monthCols.map(col => {
                                const net  = col.type === 'fy' ? netOfYear(col.year)  : netOfMonth(col.key);
                                const cost = col.type === 'fy' ? costOfYear(col.year) : costOfMonth(col.key);
                                const gp   = net - cost;
                                const isCurMon = col.type === 'month' && col.year === todayYear && col.month === todayMonth;
                                return (
                                  <td key={col.key} className={`py-2 text-right font-bold tabular-nums ${col.type === 'fy' ? 'border-l border-gray-200' : ''}`}
                                    style={{ paddingLeft:4, paddingRight:8,
                                      backgroundColor: col.type === 'fy' ? '#ecfdf5' : isCurMon ? 'rgba(59,130,246,0.04)' : undefined }}>
                                    {net > 0
                                      ? <span className={gp >= 0 ? 'text-[#1B5E20]' : 'text-red-600'}>{fmtNum(gp)}</span>
                                      : <span className="text-gray-300">—</span>}
                                  </td>
                                );
                              })}
                            </tr>
                            <tr className="border-b border-gray-100" style={{ backgroundColor:'#f0fdf4' }}>
                              <td className="sticky left-0 z-10 pl-8 pr-4 py-2 text-gray-400 italic whitespace-nowrap border-r border-gray-100"
                                style={{ backgroundColor:'#f0fdf4', fontSize:'11px' }}>
                                Gross margin (%)
                              </td>
                              {monthCols.map(col => {
                                const net  = col.type === 'fy' ? netOfYear(col.year)  : netOfMonth(col.key);
                                const cost = col.type === 'fy' ? costOfYear(col.year) : costOfMonth(col.key);
                                const pct  = net > 0 ? ((net - cost) / net) * 100 : null;
                                const isCurMon = col.type === 'month' && col.year === todayYear && col.month === todayMonth;
                                return (
                                  <td key={col.key} className={`py-2 text-right tabular-nums ${col.type === 'fy' ? 'border-l border-gray-200' : ''}`}
                                    style={{ paddingLeft:4, paddingRight:8, fontSize:'11px',
                                      backgroundColor: col.type === 'fy' ? '#ecfdf5' : isCurMon ? 'rgba(59,130,246,0.04)' : undefined }}>
                                    {pct !== null ? <span className="text-gray-500">{pct.toFixed(1)}%</span> : <span className="text-gray-300">—</span>}
                                  </td>
                                );
                              })}
                            </tr>
                          </tbody>
                        </>
                      );
                    })()}
                  </table>
                </div>
                <div className="px-4 py-2.5 bg-gray-50 border-t border-gray-100 flex items-center justify-between">
                  <span className="text-xs text-gray-400">
                    {Object.keys(monthMapAll).length} month{Object.keys(monthMapAll).length !== 1 ? 's' : ''} of data
                  </span>
                  <span className="text-xs text-gray-400">
                    Total gross:{' '}
                    <span className="font-bold text-[#1B5E20]">
                      {fmt(Object.values(monthMapAll).reduce((t, m) => t + (m.gross_total ?? 0), 0))}
                    </span>
                  </span>
                </div>
              </div>
        ))}
        </div>
      )}
    </div>
  );
}
