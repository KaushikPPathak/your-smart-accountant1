import { describe, expect, it } from "vitest";
import { parseBooksSnapshot, receiptPaymentRows, registerRows, toCsv, trialBalance } from "@/lib/phone-reports";
import type { FyYear } from "@/lib/sync/fy-snapshot";

const fy: FyYear = { label: "25-26", from: "2025-04-01", to: "2026-03-31", closed: true };
const snapJson = JSON.stringify({
  company: { name: "Test Co" },
  exported_at: "2026-12-14T10:00:00.000Z",
  years: [fy],
  ledgers: [
    { id: "cust", name: "Ravi Traders", opening_balance_paise: 50000, opening_balance_is_debit: true },
    { id: "cash", name: "Cash", opening_balance_paise: 0 },
    { id: "sales", name: "Sales A/c" },
  ],
  vouchers: [
    { id: "s1", voucher_type: "sales", voucher_number: "2", voucher_date: "2025-06-10", party_ledger_id: "cust", subtotal_paise: 100000, cgst_paise: 9000, sgst_paise: 9000, igst_paise: 0, total_paise: 118000 },
    { id: "s0", voucher_type: "sales", voucher_number: "1", voucher_date: "2025-05-01", party_ledger_id: "cust", subtotal_paise: 10000, cgst_paise: 0, sgst_paise: 0, igst_paise: 1800, total_paise: 11800 },
    { id: "r1", voucher_type: "receipt", voucher_number: "R1", voucher_date: "2025-07-01", party_ledger_id: "cust", total_paise: 50000 },
    { id: "s9", voucher_type: "sales", voucher_number: "9", voucher_date: "2026-05-01", party_ledger_id: "cust", total_paise: 1 },
  ],
  voucher_entries: [
    { voucher_id: "s1", ledger_id: "cust", debit_paise: 118000, credit_paise: 0 },
    { voucher_id: "s1", ledger_id: "sales", debit_paise: 0, credit_paise: 100000 },
    { voucher_id: "r1", ledger_id: "cash", debit_paise: 50000, credit_paise: 0 },
    { voucher_id: "r1", ledger_id: "cust", debit_paise: 0, credit_paise: 50000 },
  ],
});

describe("phone reports from the PC snapshot", () => {
  const books = parseBooksSnapshot(snapJson)!;

  it("sales register is sorted by date and only shows that year", () => {
    const rows = registerRows(books, fy, "sales");
    expect(rows.map((r) => r.number)).toEqual(["1", "2"]);
    expect(rows[1]).toMatchObject({ party: "Ravi Traders", taxable: 100000, tax: 18000, total: 118000 });
  });

  it("receipts and payments list receipts for the year", () => {
    expect(receiptPaymentRows(books, fy)).toEqual([
      { date: "2025-07-01", number: "R1", kind: "receipt", party: "Ravi Traders", total: 50000 },
    ]);
  });

  it("trial balance nets opening and the year's movements", () => {
    const tb = trialBalance(books, fy);
    const cust = tb.find((r) => r.ledger === "Ravi Traders")!;
    // Opening 500 Dr, debits 1180 and credits 500 in the year: closing 1180 Dr.
    expect(cust).toEqual({ ledger: "Ravi Traders", opening: 50000, debit: 118000, credit: 50000, closing: 118000 });
    const cash = tb.find((r) => r.ledger === "Cash")!;
    expect(cash.closing).toBe(50000);
  });

  it("CSV quotes cells that contain commas", () => {
    expect(toCsv(["Name", "Total"], [["Doe, John", 118000]])).toBe('Name,Total\n"Doe, John",1180.00');
  });

  it("rejects a damaged snapshot", () => {
    expect(parseBooksSnapshot("{not json")).toBeNull();
  });
});
