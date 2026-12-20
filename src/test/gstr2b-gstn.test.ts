import { describe, expect, it } from "vitest";
import { isGstnGstr2b, readGstnGstr2b } from "@/lib/gstr2b-gstn";

// Synthetic file with the same shape as the portal's, not real taxpayer data.
const sample = {
  data: {
    rtnprd: "032026",
    itcsumm: {
      itcavl: {
        revsup: { cgst: 3.75, sgst: 3.75, igst: 0, cess: 0 },
        nonrevsup: { cgst: 100, sgst: 100, igst: 50, cess: 0 },
      },
    },
    docdata: {
      b2b: [
        {
          ctin: "27AAAAA0000A1Z5",
          trdnm: "Supplier A",
          inv: [
            { inum: "1", rev: "N", itcavl: "Y", cgst: 100, sgst: 100, igst: 50, cess: 0 },
            { inum: "2", rev: "Y", itcavl: "Y", cgst: 3.75, sgst: 3.75, igst: 0, cess: 0 },
            { inum: "3", rev: "N", itcavl: "N", cgst: 10, sgst: 10, igst: 0, cess: 0 },
          ],
        },
      ],
    },
  },
  chksum: "x",
};

describe("GSTN GSTR-2B", () => {
  it("recognises the portal shape and not the app's own", () => {
    expect(isGstnGstr2b(sample)).toBe(true);
    expect(isGstnGstr2b({ periods: [] })).toBe(false);
  });

  it("maps one month: reverse charge, other registered suppliers, not available", () => {
    const m = readGstnGstr2b(sample);
    expect(m.monthLabel).toBe("March 2026");
    expect(m.itcAvailable.reverseCharge).toBe(7.5);
    expect(m.itcAvailable.otherRegisteredSupplies).toBe(250);
    expect(m.itcAvailable.total).toBe(257.5);
    expect(m.itcNotAvailable.other).toBe(20);
    expect(m.invoiceCount).toBe(3);
  });

  it("refuses a file whose summary does not agree with its invoices", () => {
    const bad = structuredClone(sample);
    bad.data.itcsumm.itcavl.nonrevsup.cgst = 999;
    expect(() => readGstnGstr2b(bad)).toThrow(/do not agree/);
  });
});
