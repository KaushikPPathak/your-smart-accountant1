import { describe, expect, it } from "vitest";
import {
  combineGstr1Months,
  gstr1MonthInFy,
  gstr1MonthsSorted,
  isGstnGstr1,
  readGstnGstr1Month,
} from "@/lib/gstr1-gstn";

// Synthetic file with the same shape as the portal's, not real taxpayer data.
const sample = {
  gstin: "24AAAAA0000A1Z5",
  fp: "032026",
  filing_typ: "Q",
  b2b: [
    {
      ctin: "23BBBBB0000B1Z5",
      inv: [
        {
          inum: "1",
          val: 118000,
          itms: [{ num: 1, itm_det: { rt: 18, txval: 100000, iamt: 0, camt: 9000, samt: 9000, csamt: 0 } }],
        },
      ],
    },
  ],
  cdnr: [
    {
      ctin: "23BBBBB0000B1Z5",
      nt: [
        {
          nt_num: "4",
          ntty: "C",
          val: 11800,
          itms: [{ num: 1, itm_det: { rt: 18, txval: 10000, iamt: 0, camt: 900, samt: 900, csamt: 0 } }],
        },
      ],
    },
  ],
  b2cs: [{ sply_ty: "INTRA", typ: "OE", pos: "24", rt: 18, txval: 7710.75, camt: 693.97, samt: 693.97, csamt: 0 }],
  hsn: { hsn_b2b: [{ hsn_sc: "27101990", txval: 999999 }] },
};

describe("GSTN GSTR-1 monthly import", () => {
  it("recognises the portal shape and rejects other JSON", () => {
    expect(isGstnGstr1(sample)).toBe(true);
    expect(isGstnGstr1({ table4: {}, table5: {} })).toBe(false);
    expect(isGstnGstr1({ fp: "03-2026", b2b: [] })).toBe(false);
  });

  it("nets credit notes against B2B for the same month and ignores the quarterly HSN", () => {
    const m = readGstnGstr1Month(sample);
    expect(m.monthLabel).toMatch(/March 2026/);
    expect(m.b2bInvoiceCount).toBe(1);
    expect(m.creditNoteCount).toBe(1);
    // B2B 100,000 taxable less credit note 10,000 = 90,000; tax 18,000 less 1,800 = 16,200.
    expect(m.table4.b2b).toEqual({ taxableValue: 90000, igst: 0, cgst: 8100, sgst: 8100, cess: 0 });
    expect(m.table4.b2cOther).toEqual({ taxableValue: 7710.75, igst: 0, cgst: 693.97, sgst: 693.97, cess: 0 });
    expect(m.table4.total.taxableValue).toBe(97710.75);
    expect(m.warnings).toEqual([]);
  });

  it("warns when invoice value does not equal taxable plus tax", () => {
    const off = { ...sample, b2b: [{ ctin: "x", inv: [{ ...sample.b2b[0].inv[0], val: 118500 }] }] };
    const m = readGstnGstr1Month(off);
    expect(m.warnings.length).toBe(1);
  });

  it("keeps the financial year window April to March", () => {
    expect(gstr1MonthInFy("032026", "2025-26")).toBe(true);
    expect(gstr1MonthInFy("042025", "2025-26")).toBe(true);
    expect(gstr1MonthInFy("042026", "2025-26")).toBe(false);
    expect(gstr1MonthInFy("032026", "2026-27")).toBe(false);
  });

  it("sums stored months into year totals, so one month never replaces the others", () => {
    const march = readGstnGstr1Month(sample);
    const april = readGstnGstr1Month({ ...sample, fp: "042026" });
    const totals = combineGstr1Months({ "032026": march, "042026": april });
    expect(totals.table4.b2b.taxableValue).toBe(180000);
    expect(totals.table4.b2cOther.taxableValue).toBe(15421.5);
    expect(gstr1MonthsSorted({ "032026": march, "042026": april }).map((m) => m.fp)).toEqual(["032026", "042026"]);
  });
});
