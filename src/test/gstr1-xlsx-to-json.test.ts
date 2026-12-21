import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { convertGstr1Xlsx } from "@/lib/gstr1-xlsx-to-json";

// Synthetic workbook in the layout the Excel files use: a title, a source line,
// a blank row, then the header on row 4 and data from row 5. Not real taxpayer data.
async function workbook(sheets: Record<string, unknown[][]>): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = wb.addWorksheet(name);
    for (const row of rows) ws.addRow(row);
  }
  return (await wb.xlsx.writeBuffer()) as ArrayBuffer;
}

const preamble = (title: string) => [[title], ["From test"], []];

describe("GSTR-1 workbook to JSON", () => {
  it("reads the 'b2b' sheet and the 'hsn (b2b)' sheet with Taxable Value before Rate", async () => {
    const buf = await workbook({
      b2b: [
        ...preamble("Summary For B2B(4)"),
        ["GSTIN/UIN of Recipient", "Receiver Name", "Invoice Number", "Invoice date", "Invoice Value", "Place Of Supply", "Reverse Charge", "Applicable % of Tax Rate", "Invoice Type", "E-Commerce GSTIN", "Rate", "Taxable Value", "Cess Amount"],
        ["24ABCDE1234F1Z5", "Buyer", "1/26-27", "02/10/2026", 1050, "24-Gujarat", "N", 0, "Regular B2B", null, 5, 1000, 0],
      ],
      "hsn (b2b)": [
        ...preamble("Summary For HSN(12) - B2B"),
        ["HSN", "Description", "UQC", "Total Quantity", "Total Value", "Taxable Value", "Rate", "Integrated Tax Amount", "Central Tax Amount", "State/UT Tax Amount", "Cess Amount"],
        ["04059020", null, "PCS", 7, 1050, 1000, 5, 0, 25, 25, 0],
      ],
    });

    const result = await convertGstr1Xlsx(buf, { gstin: "24ABCDE1234F1Z5", fp: "032026" });
    const j = result.json as any;

    expect(j.b2b[0].inv[0].inum).toBe("1/26-27");
    expect(j.b2b[0].inv[0].itms[0].itm_det).toMatchObject({ rt: 5, txval: 1000, camt: 25, samt: 25 });
    expect(j.hsn.hsn_b2b[0]).toMatchObject({ hsn_sc: "04059020", rt: 5, txval: 1000, camt: 25, samt: 25 });
    expect(result.summary.hsnTaxable).toBe(1000);
  });

  it("warns, without changing data, when an invoice value is not taxable value plus tax", async () => {
    const buf = await workbook({
      b2b: [
        ...preamble("Summary For B2B(4)"),
        ["GSTIN/UIN of Recipient", "Receiver Name", "Invoice Number", "Invoice date", "Invoice Value", "Place Of Supply", "Reverse Charge", "Applicable % of Tax Rate", "Invoice Type", "E-Commerce GSTIN", "Rate", "Taxable Value", "Cess Amount"],
        ["24ABCDE1234F1Z5", "Buyer", "2/26-27", "02/10/2026", 5000, "24-Gujarat", "N", 0, "Regular B2B", null, 5, 1000, 0],
      ],
    });

    const result = await convertGstr1Xlsx(buf, { gstin: "24ABCDE1234F1Z5", fp: "032026" });

    expect(result.warnings.join(" ")).toContain("2/26-27");
    expect((result.json as any).b2b[0].inv[0].val).toBe(5000);
  });
});
