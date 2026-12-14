import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/sync/draft-books", () => ({
  draftIdsInBooks: vi.fn(async () => new Set<string>()),
  voucherForDraft: vi.fn(async () => null),
}));

import { importDirectVouchers, listPcDrafts, readDirectDraft } from "@/lib/sync/phone-drafts";

const snap = { companyId: "co-1", voucherType: "sales", voucherDate: "2026-12-14", refNo: "S-1", totals: { total_paise: 118000 } };
const fullDraft = { id: "d-1", kind: "entry", companyId: "co-1", createdAt: "2026-12-14T10:00:00.000Z", senderDeviceId: "phone-1", snap };
const payloadOf = (draft: unknown) => JSON.stringify({ draft_id: "d-1", draft_json: JSON.stringify(draft) });

describe("direct sync import", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { dispatchEvent: () => true, localStorage: storage });
  });

  it("reads a full voucher form from the payload", () => {
    const d = readDirectDraft(payloadOf(fullDraft));
    expect(d?.kind).toBe("entry");
    expect(d?.snap.refNo).toBe("S-1");
  });

  it("refuses payloads without a voucher form", () => {
    expect(readDirectDraft(JSON.stringify({ draft_id: "t", summary: "x" }))).toBeNull();
    expect(readDirectDraft("not json")).toBeNull();
    expect(readDirectDraft(payloadOf({ kind: "bogus", snap }))).toBeNull();
  });

  it("adds a postable draft once and counts test vouchers as not postable", async () => {
    const r1 = await importDirectVouchers("co-1", [
      { draft_id: "d-1", device_id: "phone-1", payload: payloadOf(fullDraft) },
      { draft_id: "t-1", device_id: "phone-1", payload: JSON.stringify({ draft_id: "t-1", voucherType: "sales" }) },
    ]);
    expect(r1).toEqual({ added: 1, notPostable: 1 });
    const again = await importDirectVouchers("co-1", [{ draft_id: "d-1", device_id: "phone-1", payload: payloadOf(fullDraft) }]);
    expect(again.added).toBe(0);
    expect(listPcDrafts("co-1").map((d) => d.id)).toEqual(["d-1"]);
    expect(listPcDrafts("co-1")[0].source).toBe("p2p");
  });
});
