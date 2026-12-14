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

/** Replace this company's local books with the PC copy, when that is allowed. */
export async function applyPcBooksToCache(companyId: string, snapshotJson: string): Promise<PcBooksApply> {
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
    for (const t of tables) await t.where("company_id").equals(companyId).delete();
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
