import { describe, expect, it } from "vitest";
import { BOOK_TABLES, applyBookEntries, bookRowEntries, type BookRow, type BookTable, type BookWriter } from "@/lib/sync/book-packets";
import { companyRowForSync } from "@/lib/sync/dexie-book-reader";

describe("company settings sync", () => {
  it("sends the company row, settings and manual valuations before books", () => {
    expect(BOOK_TABLES.slice(0, 4)).toEqual(["companies", "voucher_prefs", "company_settings", "manual_valuations"]);
  });

  it("strips credential-looking fields from the company row", () => {
    const out = companyRowForSync({
      id: "c1",
      name: "ZAVERI & CO",
      inventory_enabled: true,
      password_hash: "secret",
      access_token: "x",
    });
    expect(out).toEqual({ id: "c1", name: "ZAVERI & CO", inventory_enabled: true });
  });

  it("applies a received company row so the inventory flag arrives on the phone", async () => {
    const rows = new Map<string, BookRow>();
    const writer: BookWriter = {
      async put(t: BookTable, list: BookRow[]) {
        if (t === "companies") for (const r of list) rows.set(r.id, r);
      },
      async remove() {},
    };
    const entries = bookRowEntries("companies", [{ id: "c1", name: "ZAVERI", inventory_enabled: true }], "c1");
    await applyBookEntries(entries, writer, "c1");
    expect(rows.get("c1")?.inventory_enabled).toBe(true);
  });
});
