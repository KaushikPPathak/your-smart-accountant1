import "fake-indexeddb/auto";
import { describe, expect, it, beforeEach } from "vitest";
import { postLedgers, postVouchers, type VoucherRecord, type LedgerRecord } from "@/lib/tally-busy-import";
import { getDbInstance } from "@/lib/utils/sys-utils";

const ledgers: LedgerRecord[] = [
  { name: "Cash", group_code: "CASH", group: "CASH", type: "asset", opening: 0 } as unknown as LedgerRecord,
  { name: "Sales", group_code: "SALES", group: "SALES", type: "income", opening: 0 } as unknown as LedgerRecord,
];

function sale(no: string, amount: number): VoucherRecord {
  return {
    vtype: "journal", date: "2026-04-10", voucher_no: no, total: amount,
    entries: [
      { ledger: "Cash", debit: amount, credit: 0 },
      { ledger: "Sales", debit: 0, credit: amount },
    ],
  } as unknown as VoucherRecord;
}

describe("Tally import: repeated voucher numbers", () => {
  const companyId = "dup-company";
  beforeEach(async () => {
    const db = await getDbInstance();
    await db.cache_ledgers.clear();
    await db.cache_vouchers.clear();
    await db.cache_voucher_entries.clear();
    await db.cache_voucher_items.clear();
    await postLedgers(companyId, ledgers);
  });

  it("skips an identical voucher repeated in the same file", async () => {
    const r = await postVouchers(companyId, [sale("7", 500), sale("7", 500)]);
    expect(r.created).toBe(1);
    expect(r.skipped).toBe(1);
    expect(r.failed).toEqual([]);
  });

  it("imports a same-number voucher with a different total and flags it", async () => {
    const r = await postVouchers(companyId, [sale("8", 500), sale("8", 900)]);
    expect(r.created).toBe(2);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].reason).toMatch(/different total/);
  });

  it("does not flag the same number used by a different party", async () => {
    const other = (no: string, amount: number, party: string): VoucherRecord => ({
      ...sale(no, amount), party,
      entries: [
        { ledger: party, debit: 0, credit: amount },
        { ledger: "Cash", debit: amount, credit: 0 },
      ],
    }) as unknown as VoucherRecord;
    const db = await getDbInstance();
    await postLedgers(companyId, [{ name: "Ali", group_code: "SUNDRY_DEBTORS", group: "SUNDRY_DEBTORS", type: "customer", opening: 0 } as unknown as LedgerRecord]);
    const r = await postVouchers(companyId, [other("11", 400, "Sales"), other("11", 700, "Ali")]);
    expect(r.created).toBe(2);
    expect(r.failed).toEqual([]);
    expect(await db.cache_vouchers.count()).toBe(2);
  });

  it("does not flag a voucher number seen for the first time", async () => {
    const r = await postVouchers(companyId, [sale("9", 300), sale("10", 300)]);
    expect(r.created).toBe(2);
    expect(r.failed).toEqual([]);
  });
});

describe("Tally import: same invoice number from different parties", () => {
  const companyId = "party-identity-company";
  const parties: LedgerRecord[] = [
    { name: "Supplier A", group_code: "SUNDRY_CREDITORS", group: "SUNDRY_CREDITORS", type: "supplier", opening: 0 } as unknown as LedgerRecord,
    { name: "Supplier B", group_code: "SUNDRY_CREDITORS", group: "SUNDRY_CREDITORS", type: "supplier", opening: 0 } as unknown as LedgerRecord,
    { name: "Purchases", group_code: "PURCHASE", group: "PURCHASE", type: "expense", opening: 0 } as unknown as LedgerRecord,
  ];

  // Purchase invoice INV-17 on 2026-04-10 for Rs 5,000 from the named supplier.
  function invoice(party: string, withItems: boolean): VoucherRecord {
    return {
      vtype: "purchase", date: "2026-04-10", voucher_no: "INV-17", total: 5000, party,
      entries: [
        { ledger: "Purchases", debit: 5000, credit: 0 },
        { ledger: party, debit: 0, credit: 5000 },
      ],
      ...(withItems
        ? { items: [{ name: "Basmati 1121", qty: 10, rate: 500, taxable: 5000, gst_rate: 0 }] }
        : {}),
    } as unknown as VoucherRecord;
  }

  // Everything that identifies a voucher and its lines, so we can prove nothing changed.
  async function snapshotOf(db: any) {
    const vouchers = (await db.cache_vouchers.where("company_id").equals(companyId).toArray())
      .map((v: any) => ({ id: v.id, party: v.party_ledger_id, number: v.voucher_number, total: v.total_paise }))
      .sort((a: any, b: any) => a.id.localeCompare(b.id));
    const entries = (await db.cache_voucher_entries.where("company_id").equals(companyId).toArray())
      .map((e: any) => `${e.voucher_id}|${e.ledger_id}|${e.debit_paise}|${e.credit_paise}|${e.line_no}`).sort();
    const items = (await db.cache_voucher_items.where("company_id").equals(companyId).toArray())
      .map((i: any) => `${i.voucher_id}|${i.description}|${i.amount_paise}|${i.line_no}`).sort();
    return { vouchers, entries, items };
  }

  beforeEach(async () => {
    const db = await getDbInstance();
    await db.cache_ledgers.clear();
    await db.cache_vouchers.clear();
    await db.cache_voucher_entries.clear();
    await db.cache_voucher_items.clear();
    await postLedgers(companyId, parties);
  });

  it("keeps both invoices when two suppliers use the same number, date and total", async () => {
    const db = await getDbInstance();
    const a = await postVouchers(companyId, [invoice("Supplier A", true)]);
    expect(a.created).toBe(1);

    const b = await postVouchers(companyId, [invoice("Supplier B", true)]);
    expect(b.created).toBe(1);
    expect(b.skipped).toBe(0);
    expect(b.updated).toBe(0);
    expect(b.failed).toEqual([]);

    const vouchers = await db.cache_vouchers.where("company_id").equals(companyId).toArray();
    expect(vouchers).toHaveLength(2);
    const ledgerOf = async (name: string) => (await db.cache_ledgers.where("company_id").equals(companyId).toArray())
      .find((l: any) => l.name === name).id;
    const idA = await ledgerOf("Supplier A");
    const idB = await ledgerOf("Supplier B");
    expect(vouchers.map((v: any) => v.party_ledger_id).sort()).toEqual([idA, idB].sort());

    // Each voucher is balanced and has its own entries and item row.
    for (const v of vouchers) {
      const lines = await db.cache_voucher_entries.where("voucher_id").equals(v.id).toArray();
      expect(lines.reduce((s: number, l: any) => s + l.debit_paise, 0))
        .toBe(lines.reduce((s: number, l: any) => s + l.credit_paise, 0));
      expect(lines.map((l: any) => l.ledger_id)).toContain(v.party_ledger_id);
      const items = await db.cache_voucher_items.where("voucher_id").equals(v.id).toArray();
      expect(items).toHaveLength(1);
      expect(items[0].description).toBe("Basmati 1121");
    }
  });

  it("creates nothing and changes nothing when both invoices are imported again in reverse order", async () => {
    const db = await getDbInstance();
    await postVouchers(companyId, [invoice("Supplier A", true)]);
    await postVouchers(companyId, [invoice("Supplier B", true)]);
    const before = await snapshotOf(db);

    const rB = await postVouchers(companyId, [invoice("Supplier B", true)]);
    const rA = await postVouchers(companyId, [invoice("Supplier A", true)]);

    expect(rB.created + rA.created).toBe(0);
    expect(rB.updated + rA.updated).toBe(0);
    expect(rB.failed.concat(rA.failed)).toEqual([]);
    expect(await snapshotOf(db)).toEqual(before);
    expect(before.vouchers).toHaveLength(2);
  });

  it("still upgrades a same-party voucher that was stored without items", async () => {
    const db = await getDbInstance();
    await postVouchers(companyId, [invoice("Supplier A", false)]);
    const r = await postVouchers(companyId, [invoice("Supplier A", true)]);
    expect(r.updated).toBe(1);
    expect(r.created).toBe(0);
    expect(await db.cache_vouchers.count()).toBe(1);
    expect(await db.cache_voucher_items.count()).toBe(1);
  });

  it("does not match Supplier B's invoice to Supplier A's upgrade candidate", async () => {
    const db = await getDbInstance();
    await postVouchers(companyId, [invoice("Supplier A", false)]);
    const r = await postVouchers(companyId, [invoice("Supplier B", true)]);
    expect(r.updated).toBe(0);
    expect(r.created).toBe(1);
    expect(await db.cache_vouchers.count()).toBe(2);
    // Supplier A's voucher still has no items, because it was not touched.
    expect(await db.cache_voucher_items.count()).toBe(1);
  });

  it("flags a named party that cannot be resolved instead of matching it to another voucher", async () => {
    const db = await getDbInstance();
    await postVouchers(companyId, [invoice("Supplier A", true)]);
    const before = await snapshotOf(db);
    const r = await postVouchers(companyId, [{
      ...invoice("Supplier A", true),
      party: "Supplier Z",
      entries: [
        { ledger: "Purchases", debit: 5000, credit: 0 },
        { ledger: "Supplier A", debit: 0, credit: 5000 },
      ],
    } as unknown as VoucherRecord]);
    expect(r.created).toBe(0);
    expect(r.skipped).toBe(0);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].reason).toMatch(/Party not found: Supplier Z/);
    expect(await snapshotOf(db)).toEqual(before);
  });
});
