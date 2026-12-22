import { describe, expect, it } from "vitest";
import {
  buildDraftMasters,
  planMasterMapping,
  resolveDraftMasters,
  type DraftMasters,
  type MasterItem,
  type MasterParty,
} from "@/lib/sync/draft-masters";

const PARTY: MasterParty = { id: "phone-p1", name: "Asha Traders", type: "sundry_debtor", gstin: "29ABCDE1234F1Z5", state_code: "29" };
const BASMATI: MasterItem = { id: "phone-i1", name: "Basmati 1121", unit: "KG", gst_rate: 0, hsn_code: "100630" };
const MASTERS: DraftMasters = buildDraftMasters(PARTY, [BASMATI]);

function snap(partyId: string, itemId: string): Record<string, unknown> {
  return {
    companyId: "co-1",
    partyId,
    voucherType: "sales",
    lines: [{ l: { item_id: itemId, qty: "12", rate: "150" } }],
  };
}

describe("planMasterMapping", () => {
  it("keeps ids that already exist on the PC", () => {
    const plan = planMasterMapping(MASTERS, "phone-p1", {
      ledgers: [{ id: "phone-p1", name: "Asha Traders" }],
      items: [{ id: "phone-i1", name: "Basmati 1121" }],
    });
    expect(plan.partyId).toBe("phone-p1");
    expect(plan.createParty).toBeNull();
    expect(plan.existingItemIds).toEqual({ "phone-i1": "phone-i1" });
    expect(plan.createItems).toEqual([]);
  });

  it("matches by name when the ids differ", () => {
    const plan = planMasterMapping(MASTERS, "phone-p1", {
      ledgers: [{ id: "pc-p9", name: "  asha traders " }],
      items: [{ id: "pc-i9", name: "BASMATI 1121" }],
    });
    expect(plan.partyId).toBe("pc-p9");
    expect(plan.createParty).toBeNull();
    expect(plan.existingItemIds["phone-i1"]).toBe("pc-i9");
    expect(plan.createItems).toEqual([]);
  });

  it("asks for the party and items to be created when nothing matches", () => {
    const plan = planMasterMapping(MASTERS, "phone-p1", { ledgers: [], items: [] });
    expect(plan.partyId).toBeNull();
    expect(plan.createParty).toEqual(PARTY);
    expect(plan.createItems).toEqual([BASMATI]);
  });

  it("does nothing special when the bill has no masters block", () => {
    const plan = planMasterMapping(undefined, "phone-p1", { ledgers: [], items: [] });
    expect(plan.partyId).toBe("phone-p1");
    expect(plan.createParty).toBeNull();
    expect(plan.createItems).toEqual([]);
  });
});

describe("buildDraftMasters", () => {
  it("keeps each item once", () => {
    const m = buildDraftMasters(PARTY, [BASMATI, BASMATI]);
    expect(m.items).toHaveLength(1);
  });
});

describe("resolveDraftMasters", () => {
  it("creates a missing party and item once, and rewrites the bill to the new ids", async () => {
    const created: string[] = [];
    const out = await resolveDraftMasters(snap("phone-p1", "phone-i1"), MASTERS, { ledgers: [], items: [] }, {
      party: async (p) => {
        created.push(`party:${p.name}`);
        return "pc-p-new";
      },
      item: async (i) => {
        created.push(`item:${i.name}`);
        return "pc-i-new";
      },
    });
    expect(created).toEqual(["party:Asha Traders", "item:Basmati 1121"]);
    expect(out.partyId).toBe("pc-p-new");
    expect((out.lines as Array<{ l: { item_id: string } }>)[0].l.item_id).toBe("pc-i-new");
    // Quantity and rate are unchanged.
    expect((out.lines as Array<{ l: { qty: string; rate: string } }>)[0].l).toMatchObject({ qty: "12", rate: "150" });
  });

  it("does not create anything when the PC already has the masters", async () => {
    let calls = 0;
    const out = await resolveDraftMasters(snap("phone-p1", "phone-i1"), MASTERS, {
      ledgers: [{ id: "pc-p9", name: "Asha Traders" }],
      items: [{ id: "pc-i9", name: "Basmati 1121" }],
    }, {
      party: async () => { calls++; return "x"; },
      item: async () => { calls++; return "x"; },
    });
    expect(calls).toBe(0);
    expect(out.partyId).toBe("pc-p9");
    expect((out.lines as Array<{ l: { item_id: string } }>)[0].l.item_id).toBe("pc-i9");
  });

  it("leaves a bill without masters untouched", async () => {
    const original = snap("phone-p1", "phone-i1");
    const out = await resolveDraftMasters(original, undefined, { ledgers: [], items: [] }, {
      party: async () => "x",
      item: async () => "x",
    });
    expect(out).toEqual(original);
  });
});
