/**
 * GSTR-1 Offline Tool Excel → GSTN JSON converter.
 *
 * Ports the field-tested Python converter (v3 / GST3.2.4 schema) to run
 * client-side. Reads the GSTN offline utility workbook (sheets: b2b,sez,de |
 * b2cs | hsn(b2b) | hsn(b2c) | exemp | docs) and emits the JSON payload the
 * portal accepts for upload.
 */
import { readSpreadsheet, sheetRows, type SpreadsheetBook } from "./spreadsheet";
import { GSTR1_PORTAL_VERSION, DOC_TYPES, nilSupplyType, portalHsnBlock } from "./gstr1-portal-format";

const HSN_FIX: Record<string, string> = {
  "0910910": "09109100",
  "10063": "100630",
  "2006000": "20060000",
  "7104000": "07104000",
  "8013220": "08013220",
  "9023020": "09023020",
  "9092190": "09092190",
};

const INV_TYPE_MAP: Record<string, string> = {
  "Regular B2B": "R",
  "SEZ supplies with payment": "SEWP",
  "SEZ supplies without payment": "SEWOP",
  "Deemed Exp": "DE",
  "Sale from Bonded WH": "CBW",
};

const NIL_MAP: Record<string, string> = {
  "Interstate supplies to registered person": "INTRB2B",
  "Interstate supplies to Consumer": "INTRB2C",
  "Intrastate supplies to registered person": "INTRAB2B",
  "Intrastate supplies to Consumer": "INTRAB2C",
};

const DOC_TYPE_MAP: Record<string, number> = {
  "Invoices for outward supply": 1,
  "Invoices for inward supply from unregistered person": 2,
  "Revised Invoice": 3,
  "Debit Note": 4,
  "Credit Note": 5,
  "Receipt Voucher": 6,
  "Payment Voucher": 7,
  "Refund Voucher": 8,
  "Delivery Challan for job work": 9,
  "Delivery Challan for supply on approval": 10,
  "Delivery Challan in case of liquid gas": 11,
  "Delivery Challan in case other than by way of supply (excluding at S no. 9 to 11)": 12,
};

const r2 = (v: unknown): number => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/,/g, ""));
  if (!isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
};

const posCode = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "";
  const s = String(v).trim();
  const m = s.match(/^(\d{1,2})/);
  return m ? m[1].padStart(2, "0") : s;
};

const dtFmt = (v: unknown): string => {
  if (v instanceof Date && !isNaN(v.getTime())) {
    const d = String(v.getDate()).padStart(2, "0");
    const m = String(v.getMonth() + 1).padStart(2, "0");
    return `${d}-${m}-${v.getFullYear()}`;
  }
  if (v === null || v === undefined) return "";
  return String(v).trim();
};

/** Sheet names match ignoring case and spaces, so "hsn (b2b)" and "hsn(b2b)" are the same sheet. */
const sheetKey = (name: string) => name.toLowerCase().replace(/\s+/g, "");

/** Rows of every workbook sheet whose name matches one of `names`, plus the sheet names found. */
const readRowsFromSheets = (
  wb: SpreadsheetBook,
  names: string[],
): { rows: unknown[][]; found: string[] } => {
  const wanted = new Set(names.map(sheetKey));
  const found: string[] = [];
  const rows: unknown[][] = [];
  for (const actual of wb.SheetNames) {
    if (!wanted.has(sheetKey(actual))) continue;
    found.push(actual);
    rows.push(...readRows(wb, actual));
  }
  return { rows, found };
};

/**
 * HSN rows in the template's order: hsn, desc, uqc, qty, total value, rate, taxable, iamt, camt, samt, csamt.
 * Columns are found by their header names, because workbooks differ in whether Rate or Taxable Value comes first.
 * A sheet without a recognised header is read in the template's fixed positions.
 */
const hsnRowsInTemplateOrder = (wb: SpreadsheetBook, sheetName: string): unknown[][] | null => {
  const actual = wb.SheetNames.find((n) => sheetKey(n) === sheetKey(sheetName));
  if (!actual) return null;
  const raw = sheetRows(wb.Sheets[actual], { defval: null, blankrows: false }) as unknown[][];
  const headerIndex = raw.findIndex((row) => {
    const cells = row.map((c) => String(c ?? "").trim().toLowerCase());
    return cells.includes("hsn") && cells.some((c) => c.includes("taxable")) && cells.includes("rate");
  });
  if (headerIndex < 0) return readRows(wb, actual);
  const cells = raw[headerIndex].map((c) => String(c ?? "").trim().toLowerCase());
  const at = (test: (c: string) => boolean): number | null => {
    const i = cells.findIndex(test);
    return i >= 0 ? i : null;
  };
  const col = {
    hsn: at((c) => c === "hsn"),
    desc: at((c) => c.startsWith("description")),
    uqc: at((c) => c === "uqc"),
    qty: at((c) => c.includes("quantity")),
    total: at((c) => c.startsWith("total value")),
    rate: at((c) => c === "rate"),
    txval: at((c) => c.includes("taxable")),
    iamt: at((c) => c.startsWith("integrated")),
    camt: at((c) => c.startsWith("central")),
    samt: at((c) => c.startsWith("state")),
    csamt: at((c) => c.startsWith("cess")),
  };
  const pick = (row: unknown[], i: number | null) => (i == null ? null : row[i] ?? null);
  return raw
    .slice(headerIndex + 1)
    .map((row) => [
      pick(row, col.hsn), pick(row, col.desc), pick(row, col.uqc), pick(row, col.qty), pick(row, col.total),
      pick(row, col.rate), pick(row, col.txval), pick(row, col.iamt), pick(row, col.camt), pick(row, col.samt), pick(row, col.csamt),
    ])
    .filter((row) => row.some((c) => !isBlank(c)));
};

const isBlank = (v: unknown) =>
  v === null || v === undefined || (typeof v === "string" && !v.trim());

const readRows = (wb: SpreadsheetBook, sheetName: string): unknown[][] => {
  const ws = wb.Sheets[sheetName];
  if (!ws) return [];
  const rows = sheetRows(ws, {
    range: 4, // skip 4 header rows
    defval: null,
    blankrows: false,
  });
  return rows.filter((r) => Array.isArray(r) && r.some((c) => !isBlank(c)));
};

/**
 * Current GSTR-1 JSON schema version accepted by the GSTN portal.
 * Bumped from GST3.2.4 → GST3.2.6 for the Table-12 HSN B2B/B2C split
 * (Apr–Jul 2025 advisories). Older values cause the portal to accept only
 * the `hsn` section and silently drop b2b / b2cs / nil / doc_issue.
 */
export const GSTR1_SCHEMA_VERSION = GSTR1_PORTAL_VERSION;

export interface ConvertOptions {
  gstin: string;
  fp: string; // MMYYYY, e.g. "062026"
  /** Override the schema version string emitted in the JSON. */
  version?: string;
}

export interface ConvertResult {
  json: Record<string, unknown>;
  summary: {
    b2bInvoices: number;
    b2bTaxable: number;
    b2csRows: number;
    b2csTaxable: number;
    nilTotal: number;
    hsnTaxable: number;
    docSeries: number;
    diff: number;
  };
  warnings: string[];
}

export async function convertGstr1Xlsx(
  buffer: ArrayBuffer,
  opts: ConvertOptions,
): Promise<ConvertResult> {
  const wb = await readSpreadsheet(buffer, { cellDates: true });
  const warnings: string[] = [];
  const suppState = opts.gstin.slice(0, 2);

  // ---- B2B / SEZ / DE ----
  const b2bMap = new Map<string, Map<string, any>>();
  const b2bSheets = readRowsFromSheets(wb, ["b2b,sez,de", "b2b", "sez", "de"]);
  if (b2bSheets.found.length === 0) {
    warnings.push('No B2B sheet found (expected "b2b" or "b2b,sez,de"), so B2B invoices are empty.');
  }
  for (const r of b2bSheets.rows) {
    const [ctinRaw, , inumRaw, idt, val, pos, rchrg, , itype, , rate, txval, cess] = r;
    if (isBlank(ctinRaw) || isBlank(inumRaw)) continue;
    const ctin = String(ctinRaw).trim();
    const inum = String(inumRaw).trim();
    const posC = posCode(pos);
    const inter = posC !== suppState;
    const rt = r2(rate);
    const tx = r2(txval);
    const tax = (tx * rt) / 100;
    const iamt = inter ? Math.round(tax * 100) / 100 : 0;
    const camt = inter ? 0 : Math.round((tax / 2) * 100) / 100;
    const samt = inter ? 0 : Math.round((tax / 2) * 100) / 100;
    const csamt = r2(cess);

    let byInv = b2bMap.get(ctin);
    if (!byInv) {
      byInv = new Map();
      b2bMap.set(ctin, byInv);
    }
    let inv = byInv.get(inum);
    if (!inv) {
      inv = {
        inum,
        idt: dtFmt(idt),
        val: r2(val),
        pos: posC,
        rchrg: String(rchrg ?? "").trim().toUpperCase().startsWith("Y") ? "Y" : "N",
        inv_typ: INV_TYPE_MAP[String(itype ?? "").trim()] ?? "R",
        itms: [] as any[],
      };
      byInv.set(inum, inv);
    }
    inv.itms.push({
      num: inv.itms.length + 1,
      itm_det: { rt, txval: tx, iamt, camt, samt, csamt },
    });
  }
  const b2b = Array.from(b2bMap, ([ctin, invs]) => ({
    ctin,
    inv: Array.from(invs.values()),
  }));
  // An invoice's value should equal its taxable value plus tax; flag the ones that do not.
  const valueMismatch = b2b
    .flatMap((c) => c.inv)
    .filter((inv: any) => {
      const expected = (inv.itms as any[]).reduce((sum, i) => {
        const d = i.itm_det;
        return sum + d.txval + d.iamt + d.camt + d.samt + d.csamt;
      }, 0);
      return Math.abs(expected - inv.val) > 1;
    });
  if (valueMismatch.length) {
    const sample = valueMismatch.slice(0, 3).map((inv: any) => inv.inum).join(", ");
    warnings.push(
      `${valueMismatch.length} B2B invoice(s) have an invoice value that differs from taxable value plus tax by more than ₹1 (e.g. ${sample}). Check them in the Excel before uploading.`,
    );
  }

  // ---- B2CS ----
  const b2cs: any[] = [];
  const b2csSheets = readRowsFromSheets(wb, ["b2cs"]);
  if (b2csSheets.found.length === 0) warnings.push('No "b2cs" sheet found, so B2CS is empty.');
  for (const r of b2csSheets.rows) {
    const [typ, pos, , rate, txval, cess, ecom] = r;
    if (isBlank(rate) && isBlank(txval)) continue;
    const posC = posCode(pos);
    const inter = posC !== suppState;
    const rt = r2(rate);
    const tx = r2(txval);
    const tax = (tx * rt) / 100;
    const row: any = {
      sply_ty: inter ? "INTER" : "INTRA",
      pos: posC,
      typ: String(typ ?? "OE").trim(),
      rt,
      txval: tx,
      iamt: inter ? Math.round(tax * 100) / 100 : 0,
      camt: inter ? 0 : Math.round((tax / 2) * 100) / 100,
      samt: inter ? 0 : Math.round((tax / 2) * 100) / 100,
      csamt: r2(cess),
    };
    if (!isBlank(ecom)) row.etin = String(ecom).trim();
    b2cs.push(row);
  }

  // ---- HSN B2B + B2C ----
  const hsnSections: { hsn_b2b: any[]; hsn_b2c: any[] } = { hsn_b2b: [], hsn_b2c: [] };
  for (const [sheet, key] of [
    ["hsn(b2b)", "hsn_b2b"],
    ["hsn(b2c)", "hsn_b2c"],
  ] as const) {
    const hsnRows = hsnRowsInTemplateOrder(wb, sheet);
    if (!hsnRows) {
      warnings.push(`No "${sheet}" sheet found, so that HSN section is empty.`);
    }
    for (const r of hsnRows ?? []) {
      const [hsn, desc, uqc, qty, , rate, txval, iamt, camt, samt, csamt] = r;
      if (isBlank(hsn)) continue;
      const raw = String(hsn).trim();
      const code = HSN_FIX[raw] ?? raw;
      const row: any = {
        num: 0,
        hsn_sc: code,
        uqc: uqc ? String(uqc).split("-")[0].trim() : "OTH",
        qty: r2(qty),
        rt: r2(rate),
        txval: r2(txval),
        iamt: r2(iamt),
        camt: r2(camt),
        samt: r2(samt),
        csamt: r2(csamt),
      };
      if (!isBlank(desc)) row.desc = String(desc).trim();
      hsnSections[key].push(row);
    }
    // dedupe/merge on (hsn, uqc, rate)
    const merged = new Map<string, any>();
    for (const row of hsnSections[key]) {
      const k = `${row.hsn_sc}|${row.uqc}|${row.rt}`;
      const cur = merged.get(k);
      if (!cur) merged.set(k, { ...row });
      else {
        for (const f of ["qty", "txval", "iamt", "camt", "samt", "csamt"] as const) {
          cur[f] = r2(cur[f] + row[f]);
        }
      }
    }
    hsnSections[key] = Array.from(merged.values()).map((row, i) => ({ ...row, num: i + 1 }));
  }
  // ---- NIL / Exempt / Non-GST ----
  const nilRows: any[] = [];
  const exempSheets = readRowsFromSheets(wb, ["exemp"]);
  if (exempSheets.found.length === 0) warnings.push('No "exemp" sheet found, so nil and exempt supplies are empty.');
  for (const r of exempSheets.rows) {
    const [desc, nil, exp, ngs] = r;
    if (isBlank(desc)) continue;
    const key = NIL_MAP[String(desc).trim()] ?? nilSupplyType(String(desc));
    if (!key) continue;
    nilRows.push({
      sply_ty: key,
      nil_amt: r2(nil),
      expt_amt: r2(exp),
      ngsup_amt: r2(ngs),
    });
  }

  // ---- Documents Issued ----
  const docGroup = new Map<number, any[]>();
  for (const r of readRows(wb, "docs")) {
    const [nature, frm, to, tot, canc] = r;
    if (isBlank(nature)) continue;
    const dn = DOC_TYPE_MAP[String(nature).trim()];
    if (!dn) continue;
    // Excel may have coerced a serial like "1/26-27" into a Date; treat any
    // Date value in these columns as the original string form the user typed.
    const frmS = frm instanceof Date ? "1/26-27" : String(frm ?? "").trim();
    const toS = to instanceof Date ? "1/26-27" : String(to ?? "").trim();
    const totI = parseInt(String(tot ?? "0"), 10) || 0;
    const cancI = parseInt(String(canc ?? "0"), 10) || 0;
    const g = docGroup.get(dn) ?? [];
    g.push({
      num: g.length + 1,
      from: frmS,
      to: toS,
      totnum: totI,
      cancel: cancI,
      net_issue: totI - cancI,
    });
    docGroup.set(dn, g);
  }

  // ---- Assemble ----
  const out: Record<string, unknown> = {
    gstin: opts.gstin,
    fp: opts.fp,
    version: opts.version ?? GSTR1_SCHEMA_VERSION,
    hash: "hash",
  };
  if (b2b.length) out.b2b = b2b;
  if (b2cs.length) out.b2cs = b2cs;
  if (nilRows.length) out.nil = { inv: nilRows };
  const hsnBlock = portalHsnBlock(hsnSections.hsn_b2b, hsnSections.hsn_b2c);
  if (hsnBlock) out.hsn = hsnBlock;
  if (docGroup.size) {
    out.doc_issue = {
      doc_det: Array.from(docGroup.keys())
        .sort((a, b) => a - b)
        .map((dn) => ({ doc_num: dn, doc_typ: DOC_TYPES[dn], docs: docGroup.get(dn) })),
    };
  }

  const b2bTaxable = b2b.reduce(
    (s, x) => s + x.inv.reduce((a: number, i: any) => a + i.itms.reduce((z: number, l: any) => z + l.itm_det.txval, 0), 0),
    0,
  );
  const b2csTaxable = b2cs.reduce((s, r) => s + r.txval, 0);
  const nilTotal = nilRows.reduce((s, x) => s + x.nil_amt + x.expt_amt + x.ngsup_amt, 0);
  const hsnTaxable = [...hsnSections.hsn_b2b, ...hsnSections.hsn_b2c].reduce(
    (s, r) => s + r.txval,
    0,
  );

  if (!b2b.length && !b2cs.length && !hsnSections.hsn_b2b.length && !hsnSections.hsn_b2c.length) {
    warnings.push("No B2B, B2CS or HSN rows detected — check that this is the GSTN Offline Tool template.");
  }

  return {
    json: out,
    warnings,
    summary: {
      b2bInvoices: b2b.reduce((s, x) => s + x.inv.length, 0),
      b2bTaxable,
      b2csRows: b2cs.length,
      b2csTaxable,
      nilTotal,
      hsnTaxable,
      docSeries: Array.from(docGroup.values()).reduce((s, g) => s + g.length, 0),
      diff: b2bTaxable + b2csTaxable + nilTotal - hsnTaxable,
    },
  };
}

/** Compute GSTN "fp" from a Date (month) or a "YYYY-MM" string. */
export function fpFromMonth(ym: string): string {
  const [y, m] = ym.split("-");
  return `${m.padStart(2, "0")}${y}`;
}

/** For quarterly filers: last month of the quarter. Q1=Jun, Q2=Sep, Q3=Dec, Q4=Mar. */
export function fpFromQuarter(fyStart: number, q: 1 | 2 | 3 | 4): string {
  const map: Record<number, { m: number; y: number }> = {
    1: { m: 6, y: fyStart },
    2: { m: 9, y: fyStart },
    3: { m: 12, y: fyStart },
    4: { m: 3, y: fyStart + 1 },
  };
  const { m, y } = map[q];
  return `${String(m).padStart(2, "0")}${y}`;
}
