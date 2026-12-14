/**
 * The company books the PC sent to this phone, read from the saved file.
 * Read-only. Money is in paise.
 */
import type { FyYear } from "@/lib/sync/fy-snapshot";

type Row = Record<string, unknown>;

export interface BooksSnapshot {
  company: { id?: string; name?: string } | null;
  exported_at: string;
  years: FyYear[];
  ledgers: Row[];
  items: Row[];
  vouchers: Row[];
}

export interface YearSummary {
  label: string;
  from: string;
  to: string;
  closed: boolean;
  vouchers: number;
}

/** Parse the saved snapshot text. Returns null when it cannot be read. */
export function parseBooksSnapshot(json: string): BooksSnapshot | null {
  try {
    const d = JSON.parse(json) as Partial<BooksSnapshot>;
    if (!Array.isArray(d.years) || !Array.isArray(d.vouchers)) return null;
    return {
      company: (d.company as { id?: string; name?: string } | null) ?? null,
      exported_at: typeof d.exported_at === "string" ? d.exported_at : "",
      years: d.years,
      ledgers: Array.isArray(d.ledgers) ? d.ledgers : [],
      items: Array.isArray(d.items) ? d.items : [],
      vouchers: d.vouchers,
    };
  } catch {
    return null;
  }
}

/** How many vouchers fall in each financial year of the snapshot. */
export function yearSummaries(s: BooksSnapshot): YearSummary[] {
  return s.years.map((y) => ({
    label: y.label,
    from: y.from,
    to: y.to,
    closed: y.closed,
    vouchers: s.vouchers.filter((v) => {
      const d = String(v.voucher_date ?? "");
      return d >= y.from && d <= y.to;
    }).length,
  }));
}
