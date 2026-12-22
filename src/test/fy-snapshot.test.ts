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
      { id: "v-new", voucher_date: "2026-05-01" },
      { id: "v-old", voucher_date: "2024-03-31" },
      { id: "v-next", voucher_date: "2027-04-01" },
    ],
    voucher_items: [{ voucher_id: "v-in" }, { voucher_id: "v-old" }],
    voucher_entries: [{ voucher_id: "v-next" }, { voucher_id: "v-in" }, { voucher_id: "v-new" }],
    bill_allocations: [{ voucher_id: "x", invoice_voucher_id: "v-in" }, { voucher_id: "y", invoice_voucher_id: "v-old" }],
    recurring_invoices: [],
  })),
}));

import { buildFySnapshot, fyYearsCovering, fyYearsFor, publishFySnapshot, FY_PUBLISH_EVERY_MS } from "@/lib/sync/fy-snapshot";

describe("books snapshot", () => {
  beforeEach(() => vi.clearAllMocks());

  it("marks the years: ended years are closed, the current year is open", () => {
    const years = fyYearsFor(new Date(2026, 11, 14));
    expect(years.map((y) => [y.label, y.closed])).toEqual([["25-26", true], ["26-27", false]]);
  });

  it("covers every year that has a voucher, up to the current one", () => {
    const years = fyYearsCovering(["2023-11-05", "2025-06-10", "2026-05-01"], new Date(2026, 11, 14));
    expect(years.map((y) => [y.label, y.closed])).toEqual([
      ["23-24", true],
      ["24-25", true],
      ["25-26", true],
      ["26-27", false],
    ]);
  });

  it("keeps vouchers from the two years and their rows", async () => {
    const years = fyYearsFor(new Date(2026, 11, 14));
    const s = await buildFySnapshot("c1", years);
    expect((s.vouchers as { id: string }[]).map((v) => v.id)).toEqual(["v-in", "v-new"]);
    expect(s.voucher_items).toEqual([{ voucher_id: "v-in" }]);
    expect(s.voucher_entries).toEqual([{ voucher_id: "v-in" }, { voucher_id: "v-new" }]);
    expect(s.bill_allocations).toEqual([{ voucher_id: "x", invoice_voucher_id: "v-in" }]);
    expect(s.years).toEqual(years);
  });

  it("publishes at most once per interval per company", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    vi.doMock("@tauri-apps/api/core", () => ({ invoke }));
    const t0 = 1_000_000;
    expect(await publishFySnapshot("c2", t0)).toBe(true);
    expect(await publishFySnapshot("c2", t0 + 1000)).toBe(false);
    // Same data again: nothing is written, so phones see no change.
    expect(await publishFySnapshot("c2", t0 + FY_PUBLISH_EVERY_MS)).toBe(false);
    // Writes the full file and the open-year file the first time, neither after that.
    const calls = (invoke.mock.calls as unknown as Array<[string, { companyId: string }]>).filter(
      (c) => c[0] === "pc_publish_fy_snapshot",
    );
    const keys = calls.map((c) => c[1].companyId);
    expect(keys).toEqual(["c2", "c2-current"]);
  });
});
