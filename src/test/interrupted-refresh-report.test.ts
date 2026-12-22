// A phone refresh is interrupted after the open-year file has been applied. The previous-year
// report must still name its ledgers and items and show the right totals, even when the
// open-year payload does not carry those masters.
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { offlineDb as db } from "@/lib/offline/db";

const pull = vi.fn();
const saved = vi.fn();
vi.mock("@/lib/phone-pairing", () => ({
  phonePullFy: (...a: unknown[]) => pull(...a),
  phoneFySnapshot: (...a: unknown[]) => saved(...a),
}));
vi.mock("@/lib/sync/phone-copy", () => ({
  saveBooksCopy: vi.fn(async () => ({ ok: true, displayPath: "x" })),
}));

import { pullBooks } from "@/lib/sync/pull-books";
import { runLedgerStatement } from "@/lib/ai/accounting-query-engine";
import { readItems, readLedgers } from "@/lib/offline/cache-read";

const C = "co-1";
const OPEN = `${C}-current`;

// Full file: every year. Prior year (2025-26) uses Asha Traders and Basmati 1121.
const FULL = JSON.stringify({
  years: [
    { label: "25-26", from: "2025-04-01", to: "2026-03-31", closed: true },
    { label: "26-27", from: "2026-04-01", to: "2027-03-31", closed: false },
  ],
  company: { id: C, name: "Test Co" },
  settings: { id: `settings-${C}` },
  ledgers: [
    { id: "L-asha", name: "Asha Traders", group_name: "Sundry Debtors" },
    { id: "L-sales", name: "Sales", group_name: "Sales Accounts" },
    { id: "L-cash", name: "Cash", group_name: "Cash-in-hand" },
  ],
  items: [{ id: "I-basmati", name: "Basmati 1121" }],
  vouchers: [
    { id: "V-prev", voucher_date: "2025-07-10", voucher_type: "sales" },
    { id: "V-cur", voucher_date: "2026-05-01", voucher_type: "sales" },
  ],
  voucher_entries: [
    { id: "E-prev-dr", voucher_id: "V-prev", ledger_id: "L-asha", debit_paise: 150000, credit_paise: 0 },
    { id: "E-prev-cr", voucher_id: "V-prev", ledger_id: "L-sales", debit_paise: 0, credit_paise: 150000 },
    { id: "E-cur-dr", voucher_id: "V-cur", ledger_id: "L-cash", debit_paise: 20000, credit_paise: 0 },
    { id: "E-cur-cr", voucher_id: "V-cur", ledger_id: "L-sales", debit_paise: 0, credit_paise: 20000 },
  ],
  voucher_items: [{ id: "VI-prev", voucher_id: "V-prev", item_id: "I-basmati", qty: 100, amount_paise: 150000 }],
  bill_allocations: [],
});

// Open-year payload: current year only, and it does NOT carry Asha Traders or Basmati 1121.
const OPEN_ONLY = JSON.stringify({
  years: [{ label: "26-27", from: "2026-04-01", to: "2027-03-31", closed: false }],
  company: { id: C, name: "Test Co" },
  settings: { id: `settings-${C}` },
  ledgers: [
    { id: "L-sales", name: "Sales", group_name: "Sales Accounts" },
    { id: "L-cash", name: "Cash", group_name: "Cash-in-hand" },
  ],
  items: [],
  vouchers: [{ id: "V-cur", voucher_date: "2026-05-01", voucher_type: "sales" }],
  voucher_entries: [
    { id: "E-cur-dr", voucher_id: "V-cur", ledger_id: "L-cash", debit_paise: 20000, credit_paise: 0 },
    { id: "E-cur-cr", voucher_id: "V-cur", ledger_id: "L-sales", debit_paise: 0, credit_paise: 20000 },
  ],
  voucher_items: [],
  bill_allocations: [],
});

const PREV_YEAR = { from: "2025-04-01", to: "2026-03-31" };

beforeEach(async () => {
  localStorage.clear();
  pull.mockReset();
  saved.mockReset();
  await db.transaction("rw", db.tables, async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
  });
});

describe("previous-year report after an interrupted refresh", () => {
  it("still names the ledger and item and shows the prior-year totals", async () => {
    // 1. A complete refresh first: both years on the phone.
    pull
      .mockResolvedValueOnce({ ok: true, unchanged: false, version: "o1" })
      .mockResolvedValueOnce({ ok: true, unchanged: false, version: "f1" });
    saved.mockImplementation(async (key: string) => ({ ok: true, json: key === OPEN ? OPEN_ONLY : FULL }));
    await pullBooks(C);

    // 2. Next refresh: the open year changed, then the full-file pull is interrupted.
    pull
      .mockResolvedValueOnce({ ok: true, unchanged: false, version: "o2" })
      .mockResolvedValueOnce({ ok: false, error: "NETWORK_UNAVAILABLE" });
    const r = await pullBooks(C);
    expect(r.ok).toBe(false);

    // The prior-year ledger and item are still there, under their names.
    const ledgerNames = (await readLedgers(C)).map((l: { name: string }) => l.name);
    expect(ledgerNames).toContain("Asha Traders");
    const itemNames = (await readItems(C)).map((i: { name: string }) => i.name);
    expect(itemNames).toContain("Basmati 1121");

    // The prior-year ledger statement: correct name, totals and closing balance.
    const st = await runLedgerStatement({ companyId: C, name: "Asha Traders", from: PREV_YEAR.from, to: PREV_YEAR.to });
    expect(st.status).toBe("resolved");
    if (st.status !== "resolved") return;
    expect(st.ledgerName).toBe("Asha Traders");
    expect(st.totalDebitPaise).toBe(150000);
    expect(st.totalCreditPaise).toBe(0);
    expect(st.closingPaise).toBe(150000);
    expect(st.closingDirection).toBe("Dr");
  });

  it("the same report is correct after the interrupted refresh is completed", async () => {
    pull
      .mockResolvedValueOnce({ ok: true, unchanged: false, version: "o1" })
      .mockResolvedValueOnce({ ok: true, unchanged: false, version: "f1" });
    saved.mockImplementation(async (key: string) => ({ ok: true, json: key === OPEN ? OPEN_ONLY : FULL }));
    await pullBooks(C);
    pull
      .mockResolvedValueOnce({ ok: true, unchanged: false, version: "o2" })
      .mockResolvedValueOnce({ ok: true, unchanged: false, version: "f2" });
    await pullBooks(C);
    const st = await runLedgerStatement({ companyId: C, name: "Asha Traders", from: PREV_YEAR.from, to: PREV_YEAR.to });
    expect(st.status === "resolved" && st.totalDebitPaise).toBe(150000);
  });
});
