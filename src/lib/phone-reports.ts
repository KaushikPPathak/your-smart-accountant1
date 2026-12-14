/**
 * Reports on the phone, computed from the books the PC sent. Read-only: nothing here
 * writes to the phone's books. Money is in paise.
 */
import type { FyYear } from "@/lib/sync/fy-snapshot";

type Row = Record<string, unknown>;

export interface BooksSnapshot {
  company: { name?: string } | null;
  exported_at: string;
  years: FyYear[];
  ledgers: Row[];
  vouchers: Row[];
  voucher_entries: Row[];
}

export interface RegisterRow {
  date: string;
  number: string;
  party: string;
  taxable: number;
  tax: number;
  total: number;
  /** The supplier's invoice number, for purchases. */
  vendorInvoice: string;
}

export interface ReceiptPaymentRow {
  date: string;
  number: string;
  kind: "receipt" | "payment";
  party: string;
  total: number;
}

export interface TrialRow {
  ledger: string;
  /** Opening balance, positive for debit and negative for credit. */
  opening: number;
  debit: number;
  credit: number;
  /** Closing balance, positive for debit and negative for credit. */
  closing: number;
}

const num = (v: unknown) => (typeof v === "number" ? v : Number(v) || 0);
const text = (v: unknown) => (v == null ? "" : String(v));

/** Parse the saved snapshot text. Returns null when it cannot be read. */
export function parseBooksSnapshot(json: string): BooksSnapshot | null {
  try {
    const d = JSON.parse(json) as Partial<BooksSnapshot>;
    if (!Array.isArray(d.years) || !Array.isArray(d.vouchers)) return null;
    return {
      company: (d.company as { name?: string } | null) ?? null,
      exported_at: text(d.exported_at),
      years: d.years,
      ledgers: Array.isArray(d.ledgers) ? d.ledgers : [],
      vouchers: d.vouchers,
      voucher_entries: Array.isArray(d.voucher_entries) ? d.voucher_entries : [],
    };
  } catch {
    return null;
  }
}

function inYear(date: unknown, fy: FyYear): boolean {
  const d = text(date);
  return d >= fy.from && d <= fy.to;
}

function partyNames(s: BooksSnapshot): Map<string, string> {
  return new Map(s.ledgers.map((l) => [text(l.id), text(l.name)] as const));
}

function byDateThenNumber(a: { date: string; number: string }, b: { date: string; number: string }): number {
  return a.date.localeCompare(b.date) || a.number.localeCompare(b.number, undefined, { numeric: true });
}

/** Sales or purchase register for one year. */
export function registerRows(s: BooksSnapshot, fy: FyYear, type: "sales" | "purchase"): RegisterRow[] {
  const names = partyNames(s);
  return s.vouchers
    .filter((v) => v.voucher_type === type && inYear(v.voucher_date, fy))
    .map((v) => ({
      date: text(v.voucher_date),
      number: text(v.voucher_number),
      party: names.get(text(v.party_ledger_id)) ?? "",
      taxable: num(v.subtotal_paise),
      tax: num(v.cgst_paise) + num(v.sgst_paise) + num(v.igst_paise),
      total: num(v.total_paise),
      vendorInvoice: text(v.vendor_invoice_no),
    }))
    .sort(byDateThenNumber);
}

/** Receipts and payments for one year. */
export function receiptPaymentRows(s: BooksSnapshot, fy: FyYear): ReceiptPaymentRow[] {
  const names = partyNames(s);
  return s.vouchers
    .filter((v) => (v.voucher_type === "receipt" || v.voucher_type === "payment") && inYear(v.voucher_date, fy))
    .map((v) => ({
      date: text(v.voucher_date),
      number: text(v.voucher_number),
      kind: v.voucher_type as "receipt" | "payment",
      party: names.get(text(v.party_ledger_id)) ?? "",
      total: num(v.total_paise),
    }))
    .sort(byDateThenNumber);
}

/** Trial balance for one year: opening, movements in the year, and closing per ledger. */
export function trialBalance(s: BooksSnapshot, fy: FyYear): TrialRow[] {
  const inThisYear = new Set(s.vouchers.filter((v) => inYear(v.voucher_date, fy)).map((v) => text(v.id)));
  const moves = new Map<string, { debit: number; credit: number }>();
  for (const e of s.voucher_entries) {
    if (!inThisYear.has(text(e.voucher_id))) continue;
    const id = text(e.ledger_id);
    const m = moves.get(id) ?? { debit: 0, credit: 0 };
    m.debit += num(e.debit_paise);
    m.credit += num(e.credit_paise);
    moves.set(id, m);
  }
  return s.ledgers
    .map((l) => {
      const id = text(l.id);
      const m = moves.get(id) ?? { debit: 0, credit: 0 };
      const open = num(l.opening_balance_paise) * (l.opening_balance_is_debit === false ? -1 : 1);
      return {
        ledger: text(l.name),
        opening: open,
        debit: m.debit,
        credit: m.credit,
        closing: open + m.debit - m.credit,
      };
    })
    .filter((r) => r.opening !== 0 || r.debit !== 0 || r.credit !== 0)
    .sort((a, b) => a.ledger.localeCompare(b.ledger));
}

/** CSV text with quoted cells. Amounts are rupees with two decimals. */
export function toCsv(headers: string[], rows: (string | number)[][]): string {
  const cell = (c: string | number) => {
    const t = typeof c === "number" ? (c / 100).toFixed(2) : c;
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  return [headers, ...rows].map((r) => r.map(cell).join(",")).join("\n");
}

export function rupees(paise: number): string {
  return (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
