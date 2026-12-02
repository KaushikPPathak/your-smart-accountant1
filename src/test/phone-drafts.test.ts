import { describe, expect, it } from "vitest";
import { createMemoryFolder } from "@/lib/sync/cloud-folder";
import { generateCompanyKeyBytes } from "@/lib/sync/sync-crypto";
import { DRAFTS_PER_BATCH, receiveDraftBatches, sendDraftBatches, type VoucherDraft } from "@/lib/sync/phone-drafts";

const CO = "co-drafts-1";
const PHONE = "phonedev1";
const PC = "pcdevice1";

function draft(i: number): VoucherDraft {
  return {
    id: `draft-${i}`,
    kind: "entry",
    companyId: CO,
    createdAt: "2026-12-02T10:00:00.000Z",
    snap: { companyId: CO, voucherType: "receipt", voucherDate: "2026-12-02", total: 100 * i },
  };
}

describe("phone drafts transport", () => {
  it("a draft sent from the phone reaches the PC once", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    const sent = await sendDraftBatches(folder, key, CO, PHONE, [draft(1), draft(2)], 0);
    expect(sent.sentIds).toEqual(["draft-1", "draft-2"]);

    const first = await receiveDraftBatches(folder, key, CO, PC, { lastApplied: {} }, [], []);
    expect(first.added).toBe(2);
    expect(first.drafts.map((d) => d.id).sort()).toEqual(["draft-1", "draft-2"]);

    const again = await receiveDraftBatches(folder, key, CO, PC, first.state, first.drafts, []);
    expect(again.added).toBe(0);
    expect(again.drafts).toHaveLength(2);
  });

  it("does not bring back a draft the PC already handled", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    await sendDraftBatches(folder, key, CO, PHONE, [draft(1), draft(2)], 0);
    const r = await receiveDraftBatches(folder, key, CO, PC, { lastApplied: {} }, [], ["draft-1"]);
    expect(r.drafts.map((d) => d.id)).toEqual(["draft-2"]);
    expect(r.added).toBe(1);
  });

  it("splits a large set into batches and sends all of them", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    const many = Array.from({ length: DRAFTS_PER_BATCH + 5 }, (_, i) => draft(i + 1));
    const sent = await sendDraftBatches(folder, key, CO, PHONE, many, 3);
    expect(sent.lastBatch).toBe(5);
    expect(sent.sentIds).toHaveLength(many.length);

    const r = await receiveDraftBatches(folder, key, CO, PC, { lastApplied: {} }, [], []);
    expect(r.added).toBe(many.length);
  });

  it("ignores drafts that belong to another company", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    const foreign = { ...draft(9), companyId: "other-co" };
    await sendDraftBatches(folder, key, CO, PHONE, [foreign], 0);
    const r = await receiveDraftBatches(folder, key, CO, PC, { lastApplied: {} }, [], []);
    expect(r.added).toBe(0);
  });
});
