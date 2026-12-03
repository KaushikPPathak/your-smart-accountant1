import { describe, expect, it } from "vitest";
import { createMemoryFolder } from "@/lib/sync/cloud-folder";
import { generateCompanyKeyBytes } from "@/lib/sync/sync-crypto";
import { processInbox, publishBatch, type SyncEntry } from "@/lib/sync/sync-protocol";
import { draftIdsIn, nearMatches } from "@/lib/sync/draft-books";
import { receiveDraftBatches, type VoucherDraft } from "@/lib/sync/phone-drafts";

const CO = "co-safety-1";
const PHONE = "phonedev1";
const PC = "pcdevice1";

const draft = (id: string): VoucherDraft => ({
  id,
  kind: "entry",
  companyId: CO,
  createdAt: "2026-12-03T10:00:00.000Z",
  senderDeviceId: PHONE,
  snap: { companyId: CO, voucherType: "receipt", voucherDate: "2026-12-03", total: 500 },
});

async function ackNames(folder: ReturnType<typeof createMemoryFolder>): Promise<string[]> {
  return folder.list("ack-");
}

describe("acknowledgement order", () => {
  it("writes acknowledgements only after the save step succeeds", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    const entries: SyncEntry[] = [{ kind: "draft.put", data: draft("d1") }];
    await publishBatch(folder, key, CO, PHONE, 1, entries);

    // The save step fails: nothing may be acknowledged, so the batch is read again later.
    await expect(
      processInbox(
        folder,
        key,
        CO,
        PC,
        { lastApplied: {} },
        async () => {},
        { persist: async () => { throw new Error("disk full"); } },
      ),
    ).rejects.toThrow("disk full");
    expect(await ackNames(folder)).toEqual([]);

    // A later read that succeeds acknowledges the batch.
    const state = await processInbox(folder, key, CO, PC, { lastApplied: {} }, async () => {});
    expect(state.lastApplied[PHONE]).toBe(1);
    expect(await ackNames(folder)).toHaveLength(1);
  });

  it("a failed save leaves the draft to be received again, not lost", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    await publishBatch(folder, key, CO, PHONE, 1, [{ kind: "draft.put", data: draft("d1") }]);
    let saved: VoucherDraft[] = [];
    // First attempt: the save step fails.
    await expect(
      receiveDraftBatches(folder, key, CO, PC, { lastApplied: {} }, [], [], async () => {
        throw new Error("storage full");
      }),
    ).rejects.toThrow("storage full");
    // Second attempt: the batch is read again and saved.
    const again = await receiveDraftBatches(folder, key, CO, PC, { lastApplied: {} }, [], [], async (drafts) => {
      saved = drafts;
    });
    expect(again.added).toBe(1);
    expect(saved.map((d) => d.id)).toEqual(["d1"]);
  });
});

describe("draft witness and near matches", () => {
  it("finds draft IDs stored on vouchers, and ignores vouchers without one", () => {
    const ids = draftIdsIn([
      { source_draft_id: "d1" },
      { source_draft_id: null },
      { voucher_number: "R/1" },
      { source_draft_id: "d2", is_deleted: true },
    ]);
    expect([...ids].sort()).toEqual(["d1", "d2"]);
  });

  it("near matches share date and total, or reference, and skip deleted vouchers", () => {
    const rows = [
      { voucher_number: "R/1", voucher_date: "2026-12-03", total_paise: 50000, reference_no: null },
      { voucher_number: "R/2", voucher_date: "2026-12-03", total_paise: 50000, reference_no: null, is_deleted: true },
      { voucher_number: "R/3", voucher_date: "2026-11-01", total_paise: 1, reference_no: "INV-9" },
    ];
    const hits = nearMatches(rows, { voucherDate: "2026-12-03", totalPaise: 50000, refNo: "" });
    expect(hits.map((h) => h.voucher_number)).toEqual(["R/1"]);
    const byRef = nearMatches(rows, { voucherDate: "2026-12-03", totalPaise: 0, refNo: "INV-9" });
    expect(byRef.map((h) => h.voucher_number)).toEqual(["R/3"]);
  });
});
