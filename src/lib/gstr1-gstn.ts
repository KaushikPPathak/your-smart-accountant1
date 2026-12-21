// Reads a GSTR-1 JSON file as the GST portal generates it (one return period per file).
// The sales sections (b2b, cdnr, b2cs) are monthly. The HSN summary (hsn) covers the whole
// quarter and the document-issue summary is not read, so neither is imported here.
//
// Each month is kept separately. The GSTR-9 Table 4 and 5 totals are the sum of the stored months,
// so importing one month replaces only that month.

import {
  emptyTaxAmount,
  type Gstr1MonthInput,
  type Gstr9Table4,
  type Gstr9Table5,
  type Gstr9TaxAmount,
} from "./gstr9-inputs";

type Row = Record<string, unknown>;

const money = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function addTax(a: Gstr9TaxAmount, b: Gstr9TaxAmount): Gstr9TaxAmount {
  return {
    taxableValue: money(a.taxableValue + b.taxableValue),
    igst: money(a.igst + b.igst),
    cgst: money(a.cgst + b.cgst),
    sgst: money(a.sgst + b.sgst),
    cess: money(a.cess + b.cess),
  };
}

function negTax(a: Gstr9TaxAmount): Gstr9TaxAmount {
  return {
    taxableValue: -a.taxableValue,
    igst: -a.igst,
    cgst: -a.cgst,
    sgst: -a.sgst,
    cess: -a.cess,
  };
}

/** Sums the portal's item details: `txval`, `iamt`, `camt`, `samt`, `csamt`. */
function taxFromItems(items: Row[]): Gstr9TaxAmount {
  const out = emptyTaxAmount();
  for (const item of items) {
    const d = ((item.itm_det as Row | undefined) ?? item) as Row;
    out.taxableValue = money(out.taxableValue + num(d.txval));
    out.igst = money(out.igst + num(d.iamt));
    out.cgst = money(out.cgst + num(d.camt));
    out.sgst = money(out.sgst + num(d.samt));
    out.cess = money(out.cess + num(d.csamt));
  }
  return out;
}

const itemsOf = (doc: Row): Row[] => (doc.itms as Row[] | undefined) ?? [];

export function zeroGstr1Table4(): Gstr9Table4 {
  return {
    b2b: emptyTaxAmount(),
    b2cLarge: emptyTaxAmount(),
    exportsWithPayment: emptyTaxAmount(),
    sezWithPayment: emptyTaxAmount(),
    deemedExports: emptyTaxAmount(),
    advancesTaxPaid: emptyTaxAmount(),
    inwardSuppliesRcm: emptyTaxAmount(),
    b2cOther: emptyTaxAmount(),
    exportsWithoutPayment: emptyTaxAmount(),
    sezWithoutPayment: emptyTaxAmount(),
    advancesTaxAdjusted: emptyTaxAmount(),
    otherOutwardTaxableSupplies: emptyTaxAmount(),
    total: emptyTaxAmount(),
  };
}

export function zeroGstr1Table5(): Gstr9Table5 {
  return {
    exportsWithoutPayment: emptyTaxAmount(),
    sezWithoutPayment: emptyTaxAmount(),
    suppliesOnWhichTaxPayableByRecipient: emptyTaxAmount(),
    exemptSupplies: emptyTaxAmount(),
    nilRatedSupplies: emptyTaxAmount(),
    nonGstSupplies: emptyTaxAmount(),
    total: emptyTaxAmount(),
  };
}

/** True when the value has the GSTN GSTR-1 shape: a return period plus sales sections. */
export function isGstnGstr1(value: unknown): boolean {
  const root = value as Row | null;
  if (!root || typeof root !== "object") return false;
  const fp = root.fp;
  return typeof fp === "string" && /^\d{6}$/.test(fp)
    && (Array.isArray(root.b2b) || Array.isArray(root.b2cs) || Array.isArray(root.cdnr));
}

/** True when the MMYYYY return period falls in the financial year, e.g. "2026-27" (April to March). */
export function gstr1MonthInFy(fp: string, financialYear: string): boolean {
  const match = /^(\d{4})-(\d{2})$/.exec(financialYear);
  if (!match || !/^\d{6}$/.test(fp)) return false;
  const startYear = Number(match[1]);
  const mm = Number(fp.slice(0, 2));
  const yyyy = Number(fp.slice(2, 6));
  return (yyyy === startYear && mm >= 4) || (yyyy === startYear + 1 && mm <= 3);
}

export function readGstnGstr1Month(value: unknown): Gstr1MonthInput {
  const root = value as Row;
  const fp = String(root.fp ?? "");
  const mm = Number(fp.slice(0, 2));
  const yyyy = Number(fp.slice(2, 6));
  if (!/^\d{6}$/.test(fp) || mm < 1 || mm > 12) {
    throw new Error("This GSTR-1 file has no valid return period, so nothing was loaded.");
  }
  const monthLabel = new Date(yyyy, mm - 1, 1).toLocaleString("en-IN", { month: "long", year: "numeric" });

  // B2B invoices (gross), and the invoice value compared with taxable value plus tax.
  let b2bGross = emptyTaxAmount();
  let b2bInvoiceCount = 0;
  let invoiceValue = 0;
  for (const supplier of (root.b2b as Row[] | undefined) ?? []) {
    for (const inv of (supplier.inv as Row[] | undefined) ?? []) {
      b2bInvoiceCount += 1;
      invoiceValue += num(inv.val);
      b2bGross = addTax(b2bGross, taxFromItems(itemsOf(inv)));
    }
  }

  // Credit notes (ntty C) reduce B2B supplies for the same month; debit notes (D) add to them.
  let creditNoteTax = emptyTaxAmount();
  let creditNoteCount = 0;
  for (const supplier of (root.cdnr as Row[] | undefined) ?? []) {
    for (const nt of (supplier.nt as Row[] | undefined) ?? []) {
      creditNoteCount += 1;
      const tax = taxFromItems(itemsOf(nt));
      creditNoteTax = addTax(creditNoteTax, String(nt.ntty ?? "C").toUpperCase() === "D" ? tax : negTax(tax));
    }
  }

  // Small B2C supplies (b2cs): one row per place of supply and rate.
  let b2cOther = emptyTaxAmount();
  for (const row of (root.b2cs as Row[] | undefined) ?? []) {
    b2cOther = addTax(b2cOther, {
      taxableValue: money(num(row.txval)),
      igst: money(num(row.iamt)),
      cgst: money(num(row.camt)),
      sgst: money(num(row.samt)),
      cess: money(num(row.csamt)),
    });
  }

  const table4 = zeroGstr1Table4();
  table4.b2b = addTax(b2bGross, creditNoteTax);
  table4.b2cOther = b2cOther;
  const rowTotal = addTax(table4.b2b, table4.b2cOther);
  table4.total = rowTotal;

  const warnings: string[] = [];
  const gap = money(invoiceValue - (b2bGross.taxableValue + b2bGross.igst + b2bGross.cgst + b2bGross.sgst + b2bGross.cess));
  if (Math.abs(gap) > 1) {
    warnings.push(`B2B invoice values differ from taxable value plus tax by ₹${gap.toFixed(2)} in this file. Check the figures against the portal.`);
  }

  return {
    fp,
    monthLabel,
    gstin: String(root.gstin ?? ""),
    table4,
    table5: zeroGstr1Table5(),
    b2bInvoiceCount,
    creditNoteCount,
    warnings,
    importedAt: new Date().toISOString(),
  };
}

/** Months sorted by return period (oldest first). */
export function gstr1MonthsSorted(months: Record<string, Gstr1MonthInput>): Gstr1MonthInput[] {
  const key = (m: Gstr1MonthInput) => m.fp.slice(2) + m.fp.slice(0, 2);
  return Object.values(months).sort((a, b) => key(a).localeCompare(key(b)));
}

/** GSTR-9 Table 4 and 5 totals for the financial year: the sum of the stored months. */
export function combineGstr1Months(months: Record<string, Gstr1MonthInput>): {
  table4: Gstr9Table4;
  table5: Gstr9Table5;
} {
  const table4 = zeroGstr1Table4();
  const table5 = zeroGstr1Table5();
  for (const month of Object.values(months)) {
    for (const key of Object.keys(table4) as Array<keyof Gstr9Table4>) {
      table4[key] = addTax(table4[key], month.table4[key]);
    }
    for (const key of Object.keys(table5) as Array<keyof Gstr9Table5>) {
      table5[key] = addTax(table5[key], month.table5[key]);
    }
  }
  return { table4, table5 };
}
