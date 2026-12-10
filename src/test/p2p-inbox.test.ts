import { describe, expect, it } from "vitest";
import { buildEnvelope, sha256, type Envelope } from "@/lib/p2p/protocol";
import { Inbox, MemoryInboxStore } from "@/lib/p2p/inbox";

const signer = (b: Uint8Array) => sha256(b);
const verifier = async (_d: string, sig: Uint8Array, b: Uint8Array) => {
  const e = await sha256(b);
  return e.length === sig.length && e.every((x, i) => x === sig[i]);
};

let seq = 0;
async function msg(
  msgType: "VOUCHER" | "EDIT",
  draftId: string,
  total: number,
): Promise<{ env: Envelope; sig: Uint8Array }> {
  seq += 1;
  const { envelope, signature } = await buildEnvelope(
    {
      msg_id: `msg-${seq}`,
      msg_type: msgType,
      device_id: "phone-1",
      epoch_id: "epoch-1",
      seq,
      from_seq: seq,
      to_seq: seq,
      payloadValue: { draft_id: draftId, total_paise: total, voucher_type: "sales" },
    },
    signer,
  );
  return { env: envelope, sig: signature };
}

function setup() {
  const store = new MemoryInboxStore();
  return { store, inbox: new Inbox(store, verifier) };
}

describe("PC inbox", () => {
  it("stores a new voucher as RECEIVED and acknowledges it", async () => {
    const { store, inbox } = setup();
    const m = await msg("VOUCHER", "d1", 590000);
    const r = await inbox.receive(m.env, m.sig);
    expect(r.outcome).toBe("new");
    expect(r.receipt.acked_msg_id).toBe(m.env.msg_id);
    expect(store.getVoucher("d1")?.state).toBe("RECEIVED");
  });

  it("a repeat of the same message is re-acknowledged and changes nothing else", async () => {
    const { store, inbox } = setup();
    const m = await msg("VOUCHER", "d2", 100);
    await inbox.receive(m.env, m.sig);
    const again = await inbox.receive(m.env, m.sig);
    expect(again.outcome).toBe("duplicate");
    expect(again.receipt.acked_msg_id).toBe(m.env.msg_id);
    expect(store.pendingDecisions()).toHaveLength(0);
  });

  it("a message that does not verify is refused and stores nothing", async () => {
    const { store, inbox } = setup();
    const m = await msg("VOUCHER", "d3", 100);
    await expect(inbox.receive({ ...m.env, payload: new Uint8Array([0xa0]) }, m.sig)).rejects.toThrow();
    expect(store.getVoucher("d3")).toBeUndefined();
  });

  it("an edit during review is rejected with REVIEW_IN_PROGRESS, and the voucher is unchanged", async () => {
    const { store, inbox } = setup();
    const first = await msg("VOUCHER", "d4", 100);
    await inbox.receive(first.env, first.sig);
    inbox.review("d4", 1);
    const edit = await msg("EDIT", "d4", 999);
    const r = await inbox.receive(edit.env, edit.sig);
    expect(r.outcome).toBe("rejected");
    expect(r.rejection).toBe("REVIEW_IN_PROGRESS");
    expect(store.getVoucher("d4")?.payloadHash).toBe(store.getVoucher("d4")?.reviewLockHash);
  });

  it("an edit to a RECEIVED voucher is applied", async () => {
    const { store, inbox } = setup();
    const first = await msg("VOUCHER", "d5", 100);
    await inbox.receive(first.env, first.sig);
    const edit = await msg("EDIT", "d5", 250);
    const r = await inbox.receive(edit.env, edit.sig);
    expect(r.outcome).toBe("edited");
    expect(store.getVoucher("d5")?.payload).toMatchObject({ total_paise: 250 });
  });

  it("posting queues a POSTED decision with the official number, and the number is kept", async () => {
    const { store, inbox } = setup();
    const m = await msg("VOUCHER", "d6", 100);
    await inbox.receive(m.env, m.sig);
    inbox.review("d6", 1);
    inbox.begin("d6", 2);
    const hash = store.getVoucher("d6")!.payloadHash;
    inbox.commit("d6", 1, hash);
    expect(store.pendingDecisions()).toEqual([{ draftId: "d6", decision: "POSTED", officialNumber: 1 }]);
    expect(store.getVoucher("d6")?.state).toBe("POSTED");
  });

  it("an edit after posting is rejected", async () => {
    const { store, inbox } = setup();
    const m = await msg("VOUCHER", "d7", 100);
    await inbox.receive(m.env, m.sig);
    inbox.review("d7", 1);
    inbox.begin("d7", 2);
    inbox.commit("d7", 1, store.getVoucher("d7")!.payloadHash);
    const edit = await msg("EDIT", "d7", 5);
    const r = await inbox.receive(edit.env, edit.sig);
    expect(r.rejection).toBe("POSTED");
  });

  it("discarding queues a DISCARDED decision; a discarded voucher cannot be posted", async () => {
    const { store, inbox } = setup();
    const m = await msg("VOUCHER", "d8", 100);
    await inbox.receive(m.env, m.sig);
    inbox.discardVoucher("d8");
    expect(store.pendingDecisions()).toEqual([{ draftId: "d8", decision: "DISCARDED", officialNumber: null }]);
    expect(() => inbox.review("d8", 1)).toThrow();
  });

  it("the second post of a voucher gets the next number, not the same one", async () => {
    const { store, inbox } = setup();
    for (const id of ["a", "b"]) {
      const m = await msg("VOUCHER", id, 100);
      await inbox.receive(m.env, m.sig);
      inbox.review(id, 1);
      inbox.begin(id, 2);
    }
    const ha = store.getVoucher("a")!.payloadHash;
    const hb = store.getVoucher("b")!.payloadHash;
    inbox.commit("a", 1, ha);
    expect(() => inbox.commit("b", 1, hb)).toThrow();
    inbox.commit("b", 2, hb);
    expect(store.getVoucher("b")?.officialNumber).toBe(2);
  });
});
