// Reads a GSTR-2B JSON file as the GST portal generates it ("Generate JSON file to download").
// One file is one month. Its own summary (data.itcsumm) is checked against its invoices
// (data.docdata.b2b, flag itcavl); a file whose two totals disagree is refused.

export interface GstnGstr2bMonth {
  gstin: string;
  /** MMYYYY from the file, e.g. "032026". */
  rtnprd: string;
  /** Month label used by the GSTR-9 page, e.g. "March 2026". */
  monthLabel: string;
  itcAvailable: {
    importOfGoods: number;
    importOfServices: number;
    reverseCharge: number;
    isd: number;
    otherRegisteredSupplies: number;
    total: number;
  };
  itcNotAvailable: {
    section16_4: number;
    posRestriction: number;
    other: number;
    total: number;
  };
  invoiceCount: number;
}

type Row = Record<string, unknown>;
const TAX = ["igst", "cgst", "sgst", "cess"] as const;

const money = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const taxOf = (o: Row | undefined) => money(TAX.reduce((sum, t) => sum + num(o?.[t]), 0));

/** True when the value has the GSTN GSTR-2B shape (summary plus invoices). */
export function isGstnGstr2b(value: unknown): boolean {
  const data = (value as Row | null)?.data as Row | undefined;
  return Boolean(data && typeof data === "object" && data.itcsumm && typeof data.rtnprd === "string");
}

export function readGstnGstr2b(value: unknown): GstnGstr2bMonth {
  const root = value as Row;
  const data = root.data as Row;
  const rtnprd = String(data.rtnprd ?? "");
  const mm = Number(rtnprd.slice(0, 2));
  const yyyy = Number(rtnprd.slice(2, 6));
  if (!/^\d{6}$/.test(rtnprd) || mm < 1 || mm > 12) {
    throw new Error("This GSTR-2B file has no valid return period, so nothing was loaded.");
  }
  const monthLabel = new Date(yyyy, mm - 1, 1).toLocaleString("en-IN", { month: "long", year: "numeric" });

  const itcsumm = (data.itcsumm as Row | undefined)?.itcavl as Row | undefined;
  const revsup = itcsumm?.revsup as Row | undefined;
  const nonrevsup = itcsumm?.nonrevsup as Row | undefined;
  if (!itcsumm || !revsup || !nonrevsup) {
    throw new Error("This GSTR-2B file has no ITC summary, so nothing was loaded.");
  }

  // Invoices: available ITC and not-available ITC, from the same flags the portal uses.
  let invAvailable = 0;
  let invNotAvailable = 0;
  let invoiceCount = 0;
  let invReverse = 0;
  const b2b = ((data.docdata as Row | undefined)?.b2b ?? []) as Row[];
  for (const supplier of b2b) {
    for (const inv of (supplier.inv ?? []) as Row[]) {
      invoiceCount += 1;
      const tax = taxOf(inv);
      if (inv.itcavl === "Y") {
        invAvailable += tax;
        if (inv.rev === "Y") invReverse += tax;
      } else if (inv.itcavl === "N") {
        invNotAvailable += tax;
      }
    }
  }

  const reverseCharge = taxOf(revsup);
  const otherRegisteredSupplies = taxOf(nonrevsup);
  const available = money(reverseCharge + otherRegisteredSupplies);

  // The summary and the invoices must agree, or the figures cannot be trusted.
  if (Math.abs(available - money(invAvailable)) > 1 || Math.abs(reverseCharge - money(invReverse)) > 1) {
    throw new Error(
      `The totals in this GSTR-2B file do not agree with its invoices (summary ${available.toFixed(2)}, ` +
        `invoices ${money(invAvailable).toFixed(2)}), so nothing was loaded.`,
    );
  }

  return {
    gstin: String(root.gstin ?? data.gstin ?? ""),
    rtnprd,
    monthLabel,
    itcAvailable: {
      // This file has no import or ISD sections; those months must be entered separately.
      importOfGoods: 0,
      importOfServices: 0,
      reverseCharge,
      isd: 0,
      otherRegisteredSupplies,
      total: available,
    },
    itcNotAvailable: {
      section16_4: 0,
      posRestriction: 0,
      other: money(invNotAvailable),
      total: money(invNotAvailable),
    },
    invoiceCount,
  };
}
