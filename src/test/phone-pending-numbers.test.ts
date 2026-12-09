import { describe, expect, it, beforeEach } from "vitest";
import { pendingPhoneVoucherNumbers } from "@/lib/sync/phone-drafts";
import { DEFAULT_RULE, nextVoucherNumberFor } from "@/lib/voucher-numbering";

const KEY = "ym_sync_phone_drafts:c1";

function draft(id: string, voucherType: string, voucherNumber: string) {
  return {
    id,
    kind: "sales",
    companyId: "c1",
    createdAt: "2026-12-01T10:00:00Z",
    senderDeviceId: "phone",
    snap: { voucherType, voucherNumber, voucherDate: "2026-12-01" },
    status: "sent",
    acked: false,
  };
}

describe("unsent phone drafts reserve their numbers", () => {
  beforeEach(() => localStorage.clear());

  it("lists only drafts of the requested voucher type that carry a number", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([
        draft("a", "sales", "53"),
        draft("b", "purchase", "9"),
        { ...draft("c", "sales", ""), snap: { voucherType: "sales", voucherDate: "2026-12-01" } },
      ]),
    );
    expect(pendingPhoneVoucherNumbers("c1", "sales")).toEqual([
      { voucher_number: "53", voucher_date: "2026-12-01" },
    ]);
  });

  it("the next number is after a pending draft, not the same number again", () => {
    localStorage.setItem(KEY, JSON.stringify([draft("a", "sales", "53")]));
    const next = nextVoucherNumberFor(
      { ...DEFAULT_RULE, reset: "yearly", includeFy: false },
      [...pendingPhoneVoucherNumbers("c1", "sales")],
      "2026-12-02",
    );
    expect(next).toBe("54");
  });
});
