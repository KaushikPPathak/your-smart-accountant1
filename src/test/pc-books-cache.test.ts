import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { offlineDb as db } from "@/lib/offline/db";
import { applyPcBooksToCache } from "@/lib/sync/pc-books-cache";

const books = (companyId: string, voucherIds: string[]) =>
  JSON.stringify({
    company: { id: companyId, name: "Test Co" },
    settings: { id: `settings-${companyId}`, invoice_terms: "net 30" },
    ledgers: [{ id: "l1", name: "Ravi" }],
    items: [{ id: "i1", name: "Basmati" }],
    vouchers: voucherIds.map((id) => ({ id, voucher_date: "2026-05-01", voucher_type: "sales" })),
    voucher_entries: voucherIds.map((id) => ({ id: `e-${id}`, voucher_id: id, ledger_id: "l1", debit_paise: 100, credit_paise: 0 })),
    voucher_items: [],
    bill_allocations: [],
  });

describe("PC books into the phone cache", () => {
  beforeEach(async () => {
    await db.transaction("rw", [db.cache_ledgers, db.cache_items, db.cache_vouchers, db.cache_voucher_entries, db.cache_voucher_items, db.cache_bill_allocations, db.cache_company_settings, db.meta], async () => {
      await Promise.all([
        db.cache_ledgers.clear(),
        db.cache_items.clear(),
        db.cache_vouchers.clear(),
        db.cache_voucher_entries.clear(),
        db.cache_voucher_items.clear(),
        db.cache_bill_allocations.clear(),
        db.cache_company_settings.clear(),
        db.meta.clear(),
      ]);
    });
  });

  it("fills an empty phone with the PC's books for that company", async () => {
    const r = await applyPcBooksToCache("co-1", books("co-1", ["v1", "v2"]));
    expect(r).toEqual({ applied: true, vouchers: 2 });
    expect(await db.cache_vouchers.where("company_id").equals("co-1").count()).toBe(2);
    expect(await db.cache_ledgers.where("company_id").equals("co-1").count()).toBe(1);
    expect(await db.cache_voucher_entries.where("company_id").equals("co-1").count()).toBe(2);
  });

  it("replaces the PC copy on a later sync, and removes vouchers the PC no longer has", async () => {
    await applyPcBooksToCache("co-1", books("co-1", ["v1", "v2"]));
    const r = await applyPcBooksToCache("co-1", books("co-1", ["v2"]));
    expect(r.applied).toBe(true);
    const ids = (await db.cache_vouchers.where("company_id").equals("co-1").toArray()).map((v) => v.id);
    expect(ids).toEqual(["v2"]);
  });

  it("does not replace cloud data already on the phone", async () => {
    await db.cache_vouchers.put({ id: "cloud-1", company_id: "co-1", voucher_date: "2026-04-02" });
    const r = await applyPcBooksToCache("co-1", books("co-1", ["v1"]));
    expect(r).toEqual({ applied: false, reason: "CLOUD_DATA_PRESENT", vouchers: 0 });
    expect(await db.cache_vouchers.where("company_id").equals("co-1").count()).toBe(1);
  });

  it("keeps other companies' data untouched", async () => {
    await applyPcBooksToCache("co-2", books("co-2", ["x1"]));
    await applyPcBooksToCache("co-1", books("co-1", ["v1"]));
    expect(await db.cache_vouchers.where("company_id").equals("co-2").count()).toBe(1);
  });
});
