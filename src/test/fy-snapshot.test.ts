import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/backup", () => ({
  buildCompanyBackup: vi.fn(async () => ({
    schema_version: 2,
    company: { id: "c1" },
    settings: null,
    ledgers: [{ id: "l1" }],
    items: [],
    vouchers: [
      { id: "v-in", voucher_date: "2025-06-10" },
      { id: "v-old", voucher_date: "2024-03-31" },
      { id: "v-next", voucher_date: "2026-04-01" },
    ],
    voucher_items: [{ voucher_id: "v-in" }, { voucher_id: "v-old" }],
    voucher_entries: [{ voucher_id: "v-next" }, { voucher_id: "v-in" }],
    bill_allocations: [{ voucher_id: "x", invoice_voucher_id: "v-in" }, { voucher_id: "y", invoice_voucher_id: "v-old" }],
    recurring_invoices: [],
  })),
}));

import { buildFySnapshot, FY_2025_26, publishFySnapshot, FY_PUBLISH_EVERY_MS } from "@/lib/sync/fy-snapshot";

describe("FY snapshot", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps only vouchers dated in the financial year and their rows", async () => {
    const s = await buildFySnapshot("c1");
    expect((s.vouchers as { id: string }[]).map((v) => v.id)).toEqual(["v-in"]);
    expect(s.voucher_items).toEqual([{ voucher_id: "v-in" }]);
    expect(s.voucher_entries).toEqual([{ voucher_id: "v-in" }]);
    expect(s.bill_allocations).toEqual([{ voucher_id: "x", invoice_voucher_id: "v-in" }]);
    expect(s.ledgers).toEqual([{ id: "l1" }]);
    expect(s.fy).toEqual(FY_2025_26);
  });

  it("publishes at most once per interval per company", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    vi.doMock("@tauri-apps/api/core", () => ({ invoke }));
    const t0 = 1_000_000;
    expect(await publishFySnapshot("c2", t0)).toBe(true);
    expect(await publishFySnapshot("c2", t0 + 1000)).toBe(false);
    expect(await publishFySnapshot("c2", t0 + FY_PUBLISH_EVERY_MS)).toBe(true);
  });
});
