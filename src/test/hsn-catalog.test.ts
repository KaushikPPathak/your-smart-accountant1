import { describe, expect, it } from "vitest";
import { catalogSearch } from "@/lib/hsn/catalog-search";

describe("wide HSN catalog search", () => {
  it("lists every code that starts with the typed digits", async () => {
    const rows = await catalogSearch("4802", 500, new Set());
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.every((r) => r.hsn_code.startsWith("4802"))).toBe(true);
    expect(rows.every((r) => r.description.length > 0)).toBe(true);
  });

  it("finds codes by words in the description", async () => {
    const rows = await catalogSearch("wheat", 20, new Set());
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.description.toLowerCase().includes("wheat"))).toBe(true);
  });

  it("marks catalog-only codes so they never carry a rate", async () => {
    const rows = await catalogSearch("4802", 5, new Set());
    expect(rows.every((r) => r.catalog_only === true)).toBe(true);
    expect(rows.every((r) => r.igst_rate === 0 && r.cgst_rate === 0 && r.sgst_rate === 0)).toBe(true);
  });

  it("skips codes that are already shown from the curated list", async () => {
    const all = await catalogSearch("4802", 500, new Set());
    const first = all[0].hsn_code;
    const again = await catalogSearch("4802", 500, new Set([first]));
    expect(again.some((r) => r.hsn_code === first)).toBe(false);
  });
});
