import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/offline/cache-read", () => ({
  readLedgers: vi.fn(async () => [{ id: "cust", name: "Ravi Traders", gstin: "07AAAAA0000A1Z5", state: "Delhi" }]),
  readItems: vi.fn(async () => [{ id: "it1", name: "Basmati 5kg", hsn_code: "1006", unit: "bag" }]),
  readCompanies: vi.fn(async () => [{ id: "co-1", name: "Test Co" }]),
  readCompanySettings: vi.fn(async () => null),
}));

const rendered: { bundle: any; companyId: string }[] = [];
vi.mock("@/lib/invoice-pdf", () => ({
  renderInvoiceDocument: vi.fn(async (bundle: any, companyId: string) => {
    rendered.push({ bundle, companyId });
    return { doc: { output: () => new ArrayBuffer(0) }, fileName: "Tax Invoice-DRAFT.pdf", voucherNumber: "DRAFT", totalPaise: 0, partyName: "Ravi Traders", partyPhone: null, companyName: "Test Co" };
  }),
}));
vi.mock("@/lib/share-pdf", () => ({ sharePdf: vi.fn(async () => ({ ok: true })) }));

import { draftInvoiceBundle } from "@/lib/draft-invoice-pdf";
import { buildReportPdf } from "@/lib/phone-reports-pdf";

const snap = {
  companyId: "co-1",
  voucherType: "sales",
  voucherDate: "2026-12-14",
  partyId: "cust",
  refNo: "",
  narration: "",
  placeOfSupply: "07",
  interstate: false,
  totals: { subtotal_paise: 10000, cgst_paise: 900, sgst_paise: 900, igst_paise: 0, round_off_paise: 0, total_paise: 11800 },
  lines: [
    {
      l: { item_id: "it1", description: "Basmati 5kg", qty: "2", rate: "50" },
      c: { discount_paise: 0, amount_paise: 11800, taxable_paise: 10000, gst_rate: 18, cgst_paise: 900, sgst_paise: 900, igst_paise: 0, total_paise: 11800 },
    },
  ],
} as any;

describe("draft bill PDF", () => {
  it("maps a phone draft to the invoice layout: DRAFT number, rupee rates in paise, party and item masters", async () => {
    const b = await draftInvoiceBundle(snap);
    expect(b.v.voucher_number).toBe("DRAFT");
    expect(b.v.total_paise).toBe(11800);
    expect((b.v as any).ledgers.name).toBe("Ravi Traders");
    expect(b.items[0]).toMatchObject({ line_no: 1, qty: 2, rate_paise: 5000, amount_paise: 11800, gst_rate: 18 });
    expect((b.items[0] as any).items).toMatchObject({ name: "Basmati 5kg", hsn_code: "1006" });
    expect((b.company as any).name).toBe("Test Co");
  });

  it("builds a report PDF", async () => {
    const bytes = await buildReportPdf({
      company: "Test Co",
      title: "Sales register",
      fy: "25-26",
      headers: ["Date", "Total"],
      rows: [["2025-06-10", 118000]],
      amountColumns: [1],
      footer: "Closed year. View and share only.",
      fileName: "x.pdf",
    });
    const head = new TextDecoder().decode(new Uint8Array(bytes).slice(0, 5));
    expect(head).toBe("%PDF-");
  });
});
