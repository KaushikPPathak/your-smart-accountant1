/**
 * Put one company's books from the PC into the phone's local book tables, so the
 * existing Sales, Purchase, Ledger and report screens show them offline.
 *
 * Only used where the phone has no cloud data for the company, or where the data
 * already on the phone came from the PC before. Cloud data is never replaced here.
 */
import { getMeta, offlineDb as db, setMeta } from "@/lib/offline/db";

type Row = Record<string, unknown>;

const sourceKey = (companyId: string) => `pc_books_source:${companyId}`;

export interface PcBooksApply {
  applied: boolean;
  /** Why nothing was applied: the phone already holds cloud data for this company. */
  reason?: "CLOUD_DATA_PRESENT";
  vouchers: number;
}

/** Earliest "from" date among the years a snapshot holds, or null when it holds none. */
function earliestFrom(snap: Record<string, unknown>): string | null {
  const years = Array.isArray(snap.years) ? (snap.years as { from?: unknown }[]) : [];
  const froms = years.map((y) => (typeof y.from === "string" ? y.from : "")).filter(Boolean).sort();
  return froms[0] ?? null;
}

/** Latest "to" date among the years a snapshot holds, or null when it holds none. */
function latestTo(snap: Record<string, unknown>): string | null {
  const years = Array.isArray(snap.years) ? (snap.years as { to?: unknown }[]) : [];
  const tos = years.map((y) => (typeof y.to === "string" ? y.to : "")).filter(Boolean).sort();
  return tos[tos.length - 1] ?? null;
}

/**
 * Replace this company's local books with the PC copy, when that is allowed.
 *
 * `scope: "full"` replaces every year. `scope: "open"` replaces only the vouchers dated on or
 * after the open year's start, so the earlier years already on the phone stay readable
 * while the open-year file is applied or if the full-file pull is interrupted.
 */
export async function applyPcBooksToCache(
  companyId: string,
  snapshotJson: string,
  scope: "full" | "open" = "full",
): Promise<PcBooksApply> {
  if (typeof window === "undefined" || typeof indexedDB === "undefined") return { applied: false, vouchers: 0 };
  const snap = JSON.parse(snapshotJson) as Record<string, unknown>;
  const withCompany = (rows: unknown): Row[] =>
    (Array.isArray(rows) ? (rows as Row[]) : []).map((r) => ({ ...r, company_id: companyId }));

  const existing = await db.cache_vouchers.where("company_id").equals(companyId).count();
  const fromPc = await getMeta<{ at: number }>(sourceKey(companyId));
  if (existing > 0 && !fromPc) return { applied: false, reason: "CLOUD_DATA_PRESENT", vouchers: 0 };

  const vouchers = withCompany(snap.vouchers);
  const settings = snap.settings && typeof snap.settings === "object" ? [{ ...(snap.settings as Row), company_id: companyId }] : [];
  const tables = [
    db.cache_ledgers,
    db.cache_items,
    db.cache_vouchers,
    db.cache_voucher_entries,
    db.cache_voucher_items,
    db.cache_bill_allocations,
    db.cache_company_settings,
  ];
  await db.transaction("rw", tables, async () => {
    if (scope === "open" && existing > 0) {
      // Drop only the open year's vouchers and their rows; older years are kept as they are.
      // Both ends of the open year: a voucher dated after it is not part of this refresh.
      const openFrom = earliestFrom(snap) ?? "";
      const openTo = latestTo(snap);
      const stale = await db.cache_vouchers
        .where("company_id")
        .equals(companyId)
        .filter((v: Row) => {
          const d = String(v.voucher_date ?? "");
          return d >= openFrom && (openTo === null || d <= openTo);
        })
        .primaryKeys();
      const staleIds = new Set(stale.map(String));
      if (staleIds.size) {
        await db.cache_vouchers.bulkDelete(stale);
        const touchesStale = (r: Row) =>
          [r.voucher_id, r.invoice_voucher_id, r.payment_voucher_id].some((id) => id != null && staleIds.has(String(id)));
        for (const t of [db.cache_voucher_entries, db.cache_voucher_items, db.cache_bill_allocations] as const) {
          await t.where("company_id").equals(companyId).filter(touchesStale).delete();
        }
      }
      // Masters are upserted, not cleared: an earlier year's voucher may point at a ledger or item
      // the open-year payload does not carry, and the report must still name it. A full apply,
      // which runs in the same pull when the PC's full file changed, clears and replaces them.
    } else {
      for (const t of tables) await t.where("company_id").equals(companyId).delete();
    }
    await db.cache_ledgers.bulkPut(withCompany(snap.ledgers));
    await db.cache_items.bulkPut(withCompany(snap.items));
    await db.cache_vouchers.bulkPut(vouchers);
    await db.cache_voucher_entries.bulkPut(withCompany(snap.voucher_entries));
    await db.cache_voucher_items.bulkPut(withCompany(snap.voucher_items));
    await db.cache_bill_allocations.bulkPut(withCompany(snap.bill_allocations));
    if (settings.length) await db.cache_company_settings.bulkPut(settings);
  });
  await setMeta(sourceKey(companyId), { at: Date.now() });
  return { applied: true, vouchers: vouchers.length };
}
