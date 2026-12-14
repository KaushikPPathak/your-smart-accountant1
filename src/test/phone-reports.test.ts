import { describe, expect, it } from "vitest";
import { parseBooksSnapshot, yearSummaries } from "@/lib/phone-reports";

const json = JSON.stringify({
  company: { id: "co-1", name: "Test Co" },
  exported_at: "2026-12-14T10:00:00.000Z",
  years: [
    { label: "25-26", from: "2025-04-01", to: "2026-03-31", closed: true },
    { label: "26-27", from: "2026-04-01", to: "2027-03-31", closed: false },
  ],
  ledgers: [{ id: "l1" }],
  items: [{ id: "i1" }],
  vouchers: [
    { id: "a", voucher_date: "2025-06-10" },
    { id: "b", voucher_date: "2026-01-02" },
    { id: "c", voucher_date: "2026-05-01" },
  ],
});

describe("phone copy of the PC books", () => {
  it("reads the company and counts vouchers per year", () => {
    const b = parseBooksSnapshot(json)!;
    expect(b.company?.id).toBe("co-1");
    expect(yearSummaries(b).map((y) => [y.label, y.closed, y.vouchers])).toEqual([
      ["25-26", true, 2],
      ["26-27", false, 1],
    ]);
  });

  it("rejects a damaged file", () => {
    expect(parseBooksSnapshot("{not json")).toBeNull();
    expect(parseBooksSnapshot("{}")).toBeNull();
  });
});
