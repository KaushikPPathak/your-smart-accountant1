import { describe, expect, it } from "vitest";
import { createMemoryFolder, type CloudFolder } from "@/lib/sync/cloud-folder";
import { generateCompanyKeyBytes } from "@/lib/sync/sync-crypto";
import { publishBatch, readDraftState, writeDraftState, type SyncState } from "@/lib/sync/sync-protocol";
import {
  DRAFTS_PER_BATCH,
  applyReconcile,
  FINISHED_KEEP_MS,
  planPost,
  purgeFloor,
  receiveDraftBatches,
  runOnce,
  sendDraftBatches,
  type PhoneDraft,
  type VoucherDraft,
} from "@/lib/sync/phone-drafts";

const CO = "co-drafts-1";
const PHONE = "phonedev1";
const PC = "pcdevice1";
const EMPTY: SyncState = { lastApplied: {} };

function draft(i: number, companyId = CO): VoucherDraft {
  return {
    id: `draft-${i}`,
    kind: "entry",
    companyId,
    createdAt: "2026-12-02T10:00:00.000Z",
    senderDeviceId: PHONE,
    snap: { companyId, voucherType: "receipt", voucherDate: "2026-12-02", total: 100 * i },
  };
}

/** A folder whose n-th outbox write fails, to simulate a dropped connection. */
function failingOutboxWrite(folder: CloudFolder, failOn: number): CloudFolder {
  let n = 0;
  return new Proxy(folder, {
    get(target, prop) {
      if (prop === "writeAtomic") {
        return async (name: string, text: string) => {
          if (name.startsWith("outbox-") && ++n === failOn) throw new Error("connection dropped");
          return target.writeAtomic(name, text);
        };
      }
      return Reflect.get(target, prop);
    },
  });
}

describe("phone drafts: send and receive", () => {
  it("a draft sent from the phone reaches the PC once", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    const sent = await sendDraftBatches(folder, key, CO, PHONE, [draft(1), draft(2)], 0);
    expect(sent.sentIds).toEqual(["draft-1", "draft-2"]);

    const first = await receiveDraftBatches(folder, key, CO, PC, EMPTY, [], []);
    expect(first.added).toBe(2);

    const again = await receiveDraftBatches(folder, key, CO, PC, first.state, first.drafts, []);
    expect(again.added).toBe(0);
    expect(again.drafts).toHaveLength(2);
  });

  it("splits a large set into batches and sends all of them", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    const many = Array.from({ length: DRAFTS_PER_BATCH + 5 }, (_, i) => draft(i + 1));
    const sent = await sendDraftBatches(folder, key, CO, PHONE, many, 3);
    expect(sent.lastBatch).toBe(5);
    const r = await receiveDraftBatches(folder, key, CO, PC, EMPTY, [], []);
    expect(r.added).toBe(many.length);
  });

  it("ignores drafts that belong to another company", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    await sendDraftBatches(folder, key, CO, PHONE, [draft(9, "other-co")], 0);
    const r = await receiveDraftBatches(folder, key, CO, PC, EMPTY, [], []);
    expect(r.added).toBe(0);
  });
});

describe("phone drafts: send failure is per batch", () => {
  it("keeps the batches already written and reports them; the rest are not sent", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    const many = Array.from({ length: DRAFTS_PER_BATCH + 20 }, (_, i) => draft(i + 1));
    const reported: string[][] = [];
    await expect(
      sendDraftBatches(failingOutboxWrite(folder, 2), key, CO, PHONE, many, 0, (ids) => reported.push(ids)),
    ).rejects.toThrow("connection dropped");
    // The first batch of 100 is confirmed; the second failed and is not reported.
    expect(reported).toHaveLength(1);
    expect(reported[0]).toHaveLength(DRAFTS_PER_BATCH);
    const r = await receiveDraftBatches(folder, key, CO, PC, EMPTY, [], []);
    expect(r.added).toBe(DRAFTS_PER_BATCH);
  });
});

describe("phone drafts: duplicate protection", () => {
  it("a second call while a send is running shares it (double-tap sends once)", async () => {
    const running = new Map<string, Promise<number>>();
    let calls = 0;
    const work = () =>
      new Promise<number>((resolve) => {
        calls++;
        setTimeout(() => resolve(7), 5);
      });
    const [a, b] = await Promise.all([runOnce(running, CO, work), runOnce(running, CO, work)]);
    expect(calls).toBe(1);
    expect(a).toBe(7);
    expect(b).toBe(7);
    // Once finished, a new call runs again.
    await runOnce(running, CO, work);
    expect(calls).toBe(2);
  });

  it("the PC does not re-add a draft that is already posted, even with no local list", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    await sendDraftBatches(folder, key, CO, PHONE, [draft(1), draft(2)], 0);
    // The shared record says draft-1 is posted; local data is gone.
    await writeDraftState(folder, key, CO, { handled: { "draft-1": { state: "posted", at: "x" } } });
    const st = await readDraftState(folder, key, CO);
    const finished = Object.entries(st.handled).filter(([, v]) => v.state === "posted" || v.state === "discarded").map(([k]) => k);
    const r = await receiveDraftBatches(folder, key, CO, PC, EMPTY, [], finished);
    expect(r.drafts.map((d) => d.id)).toEqual(["draft-2"]);
  });

  it("a discarded draft stays discarded across a fresh receive", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    await sendDraftBatches(folder, key, CO, PHONE, [draft(1)], 0);
    await writeDraftState(folder, key, CO, { handled: { "draft-1": { state: "discarded", at: "x" } } });
    const st = await readDraftState(folder, key, CO);
    const finished = Object.entries(st.handled).filter(([, v]) => v.state !== "posting").map(([k]) => k);
    const r = await receiveDraftBatches(folder, key, CO, PC, EMPTY, [], finished);
    expect(r.added).toBe(0);
    expect(r.drafts).toHaveLength(0);
  });

  it("planPost: posted or discarded never posts; an interrupted post waits for confirmation", () => {
    const st = {
      handled: {
        a: { state: "posted" as const, at: "x" },
        b: { state: "discarded" as const, at: "x" },
        c: { state: "posting" as const, at: "x" },
      },
    };
    expect(planPost(st, "a", false)).toBe("already");
    expect(planPost(st, "b", true)).toBe("already");
    expect(planPost(st, "c", false)).toBe("interrupted");
    expect(planPost(st, "c", true)).toBe("post");
    expect(planPost(st, "new", false)).toBe("post");
  });

  it("the state file round-trips and is empty when absent", async () => {
    const folder = createMemoryFolder();
    const key = generateCompanyKeyBytes();
    expect(await readDraftState(folder, key, CO)).toEqual({ handled: {} });
    await writeDraftState(folder, key, CO, { handled: { x: { state: "posted", at: "t" } } });
    expect((await readDraftState(folder, key, CO)).handled.x.state).toBe("posted");
  });
});

describe("phone drafts: acknowledgements and cleanup", () => {
  const phoneDraft = (id: string, status: "waiting" | "sent", sentBatch?: number): PhoneDraft => ({
    ...draft(1),
    id,
    status,
    sentBatch,
  });

  it("a sent draft stays until the PC acknowledges it, and leaves when posted", () => {
    const drafts = [phoneDraft("a", "sent", 1), phoneDraft("b", "sent", 2)];
    const notAcked = applyReconcile(drafts, { handled: {} }, () => false);
    expect(notAcked.drafts.map((d) => d.acked)).toEqual([false, false]);
    expect(notAcked.removed).toBe(0);

    const acked = applyReconcile(drafts, { handled: {} }, (b) => b <= 1);
    expect(acked.drafts.map((d) => d.acked)).toEqual([true, false]);

    const posted = applyReconcile(drafts, { handled: { a: { state: "posted", at: new Date().toISOString(), number: "68" } } }, () => true);
    expect(posted.removed).toBe(0);
    const a = posted.drafts.find((d) => d.id === "a");
    expect(a?.finished).toMatchObject({ state: "posted", number: "68" });
  });

  it("a finished voucher leaves the phone after the keep period", () => {
    const old = new Date(Date.now() - FINISHED_KEEP_MS - 60_000).toISOString();
    const drafts = [phoneDraft("a", "sent", 1)];
    const r = applyReconcile(drafts, { handled: { a: { state: "posted", at: old } } }, () => true);
    expect(r.removed).toBe(1);
    expect(r.drafts).toEqual([]);
  });

  it("own batch files are deleted only below the lowest unfinished draft", () => {
    expect(purgeFloor([phoneDraft("a", "sent", 3), phoneDraft("b", "sent", 5)])).toBe(3);
    expect(purgeFloor([phoneDraft("c", "waiting")])).toBeNull();
  });

  it("an undecryptable batch is skipped and acknowledged, and later batches still arrive", async () => {
    const folder = createMemoryFolder();
    const oldKey = generateCompanyKeyBytes();
    const newKey = generateCompanyKeyBytes();
    await publishBatch(folder, oldKey, CO, PHONE, 1, [{ kind: "draft.put", data: draft(1) }]);
    await publishBatch(folder, newKey, CO, PHONE, 2, [{ kind: "draft.put", data: draft(2) }]);

    const first = await receiveDraftBatches(folder, newKey, CO, PC, EMPTY, [], []);
    expect(first.skipped).toBe(1);
    expect(first.drafts.map((d) => d.id)).toEqual(["draft-2"]);
    expect(first.state.lastApplied[PHONE]).toBe(2);

    const later = await receiveDraftBatches(folder, newKey, CO, PC, first.state, first.drafts, []);
    expect(later.skipped).toBe(0);
    expect(later.added).toBe(0);
  });
});
