import { describe, expect, it } from "vitest";
import { addTombstone, filterTombstoned, isTombstoned } from "@/lib/recovery/tombstones";
import { documentRefFor, missingRequirements } from "@/lib/voucher-requirements";

describe("deleting one of two same-name companies", () => {
  it("keeps the other company with the same name visible", async () => {
    const rows = [
      { id: "co-keep", name: "Zaveri & Co" },
      { id: "co-gone", name: "Zaveri & Co" },
    ];
    await addTombstone("co-gone", "Zaveri & Co");
    const visible = await filterTombstoned(rows);
    expect(visible.map((r) => r.id)).toEqual(["co-keep"]);
    expect(await isTombstoned("co-keep", "Zaveri & Co")).toBe(false);
    expect(await isTombstoned("co-gone", "Zaveri & Co")).toBe(true);
  });
});

describe("sales document reference", () => {
  it("accepts a PO / bill number typed in the reference field when no invoice number is typed", () => {
    const ref = documentRefFor("sales", "", "PO-778");
    expect(missingRequirements({ voucherType: "sales", documentRef: ref })).toEqual([]);
  });

  it("still asks when neither field has a value", () => {
    const ref = documentRefFor("sales", "", "  ");
    expect(missingRequirements({ voucherType: "sales", documentRef: ref })).toHaveLength(1);
  });

  it("purchases still use the supplier bill number only", () => {
    expect(documentRefFor("purchase", "INV-1", "")).toBe("");
    expect(documentRefFor("purchase", "", "BILL-9")).toBe("BILL-9");
  });
});
