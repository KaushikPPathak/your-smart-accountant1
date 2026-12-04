// Reads one company's book rows from the local IndexedDB cache for sync.
// The table names map to the cache_* tables in src/lib/offline/db.ts.

import { db } from "@/lib/offline/db";
import type { BookReader } from "@/lib/sync/pc-publisher";
import type { BookRow, BookTable } from "@/lib/sync/book-packets";

export const CACHE_TABLE: Record<BookTable, string> = {
  // The company's own row (inventory flag, FY, GST settings) and its settings
  // and stock valuations. Without these the phone computes different figures.
  companies: "cache_companies",
  company_settings: "cache_company_settings",
  manual_valuations: "cache_manual_valuations",
  // Not a cache table: numbering rules are read from and written to the meta table.
  voucher_prefs: "meta",
  ledgers: "cache_ledgers",
  items: "cache_items",
  vouchers: "cache_vouchers",
  voucher_entries: "cache_voucher_entries",
  voucher_items: "cache_voucher_items",
  bill_allocations: "cache_bill_allocations",
};

// Fields that never leave the PC: anything that looks like a credential.
const SECRET_KEY = /password|secret|token|passcode/i;

/** Drops credential-looking fields from a company row before it is sent. */
export function companyRowForSync(row: BookRow): BookRow {
  const out: BookRow = { id: row.id };
  for (const [k, v] of Object.entries(row)) {
    if (!SECRET_KEY.test(k)) out[k] = v;
  }
  return out;
}

export const dexieBookReader: BookReader = {
  async read(table: BookTable, companyId: string): Promise<BookRow[]> {
    if (table === "voucher_prefs") {
      // Numbering rules live in the settings table under one key per company.
      const row = (await db.meta.get(`voucher_prefs:${companyId}`)) as { value?: unknown } | undefined;
      return row ? [{ id: "voucher_prefs", company_id: companyId, value: row.value }] : [];
    }
    const t = (db as unknown as Record<string, { filter: (fn: (r: BookRow) => boolean) => { toArray: () => Promise<BookRow[]> } }>)[CACHE_TABLE[table]];
    if (!t) return [];
    if (table === "companies") {
      // The company's own row is keyed by its id, not by company_id.
      const rows = await t.filter((r) => r.id === companyId).toArray();
      return rows.map(companyRowForSync);
    }
    // Filtering in memory works whether or not company_id is indexed.
    return t.filter((r) => r.company_id === companyId).toArray();
  },
};
