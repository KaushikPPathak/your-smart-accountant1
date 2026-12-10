import { describe, expect, it } from "vitest";
import { decodeCanonical, encodeCanonical, CborError } from "@/lib/p2p/canonical-cbor";
import {
  SeenVersions,
  buildEnvelope,
  buildReceipt,
  receiptMatchesOutbox,
  sha256,
  verifyEnvelope,
  ProtocolError,
} from "@/lib/p2p/protocol";
import {
  StateError,
  beginPost,
  commitPost,
  discard,
  editRejection,
  newVoucher,
  postPreconditions,
  postedNumbers,
  startReview,
  timeoutPosting,
  unlock,
  POSTING_TIMEOUT_MS,
} from "@/lib/p2p/voucher-state";

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

describe("canonical CBOR", () => {
  it("sorts map keys, so insertion order does not change the bytes", () => {
    const a = encodeCanonical({ b: 1, a: "x", cc: [1, 2] });
    const b = encodeCanonical({ cc: [1, 2], a: "x", b: 1 });
    expect(hex(a)).toBe(hex(b));
  });

  it("round-trips null, booleans, integers, text, bytes, arrays and maps", () => {
    const value = { n: null, t: true, f: false, i: 0, neg: -5, big: 1_000_000, s: "नमस्ते", by: Uint8Array.of(1, 2, 255), arr: [1, "a"] };
    const back = decodeCanonical(encodeCanonical(value)) as Record<string, unknown>;
    expect(back.s).toBe("नमस्ते");
    expect(back.neg).toBe(-5);
    expect(Array.from(back.by as Uint8Array)).toEqual([1, 2, 255]);
  });

  it("refuses floats", () => {
    expect(() => encodeCanonical({ amount: 1.5 })).toThrow(CborError);
  });

  it("rejects non-minimal integer encoding", () => {
    // 5 encoded as a one-byte-argument uint (0x18 0x05) instead of 0x05.
    expect(() => decodeCanonical(Uint8Array.of(0x18, 0x05))).toThrow(CborError);
  });

  it("rejects maps whose keys are out of canonical order", () => {
    // {"b":1,"a":2} with keys in the wrong order.
    expect(() => decodeCanonical(Uint8Array.of(0xa2, 0x61, 0x62, 0x01, 0x61, 0x61, 0x02))).toThrow(CborError);
  });

  it("rejects trailing bytes", () => {
    expect(() => decodeCanonical(Uint8Array.of(0x01, 0x02))).toThrow(CborError);
  });
});

const signer = async (b: Uint8Array) => sha256(b);
const verifier = async (_device: string, sig: Uint8Array, b: Uint8Array) => {
  const expect = await sha256(b);
  return expect.length === sig.length && expect.every((x, i) => x === sig[i]);
};

const base = {
  msg_id: "0190a000-0000-7000-8000-000000000001",
  msg_type: "VOUCHER" as const,
  device_id: "phone-1",
  epoch_id: "epoch-1",
  seq: 1,
  from_seq: 1,
  to_seq: 1,
};

describe("envelopes", () => {
  it("a signed envelope verifies and returns its payload", async () => {
    const { envelope, signature } = await buildEnvelope({ ...base, payloadValue: { draft_id: "d1", total_paise: 590000 } }, signer);
    const payload = (await verifyEnvelope(envelope, signature, verifier)) as Record<string, unknown>;
    expect(payload.draft_id).toBe("d1");
  });

  it("a changed payload fails the signature check", async () => {
    const { envelope, signature } = await buildEnvelope({ ...base, payloadValue: { draft_id: "d1" } }, signer);
    const tampered = { ...envelope, payload: encodeCanonical({ draft_id: "d2" }) };
    await expect(verifyEnvelope(tampered, signature, verifier)).rejects.toMatchObject({ reason: "SIGNATURE" });
  });

  it("a signed but non-canonical payload is rejected", async () => {
    const payload = Uint8Array.of(0xa2, 0x61, 0x62, 0x01, 0x61, 0x61, 0x02); // keys out of order
    const envelope = {
      v: 1, ...base, payload, payload_hash: await sha256(payload), sig_alg: "ed25519" as const,
    };
    const { signature } = { signature: await signer(encodeCanonical({
      v: 1, msg_id: base.msg_id, msg_type: base.msg_type, device_id: base.device_id, epoch_id: base.epoch_id,
      seq: base.seq, from_seq: base.from_seq, to_seq: base.to_seq, payload, payload_hash: envelope.payload_hash, sig_alg: "ed25519",
    })) };
    await expect(verifyEnvelope(envelope, signature, verifier)).rejects.toBeInstanceOf(ProtocolError);
  });
});

describe("receipts and duplicates", () => {
  const row = { msg_id: base.msg_id, state: "SENT" as const, payload_hash: new Uint8Array(32).fill(7), from_seq: 1, to_seq: 3 };

  it("accepts a receipt that matches the outbox row", () => {
    expect(receiptMatchesOutbox({ receipt_id: "r", acked_msg_id: base.msg_id, acked_hash: row.payload_hash, acked_from_seq: 1, acked_to_seq: 3, receiver_last_contiguous: 3 }, row)).toBe(true);
    expect(buildReceipt({ receipt_id: "r", acked_msg_id: base.msg_id, acked_hash: row.payload_hash, acked_from_seq: 1, acked_to_seq: 3, receiver_last_contiguous: 3 })).toBeTruthy();
  });

  it("rejects a receipt with the wrong hash or a range that does not cover the message", () => {
    const wrongHash = new Uint8Array(32).fill(9);
    expect(receiptMatchesOutbox({ receipt_id: "r", acked_msg_id: base.msg_id, acked_hash: wrongHash, acked_from_seq: 1, acked_to_seq: 3, receiver_last_contiguous: 3 }, row)).toBe(false);
    expect(receiptMatchesOutbox({ receipt_id: "r", acked_msg_id: base.msg_id, acked_hash: row.payload_hash, acked_from_seq: 2, acked_to_seq: 3, receiver_last_contiguous: 3 }, row)).toBe(false);
  });

  it("a second version of a draft is new; a repeat of the same version is a duplicate with the original record", () => {
    const seen = new SeenVersions();
    const rec = { msg_id: "m1", payload_hash: new Uint8Array(32).fill(1), from_seq: 5, to_seq: 5, source_device_id: "p", source_epoch_id: "e" };
    expect(seen.record("draft-A", rec).kind).toBe("new");
    const again = seen.record("draft-A", { ...rec, msg_id: "m2" });
    expect(again.kind).toBe("duplicate");
    if (again.kind === "duplicate") expect(again.original.msg_id).toBe("m1");
    const edited = seen.record("draft-A", { ...rec, payload_hash: new Uint8Array(32).fill(2) });
    expect(edited.kind).toBe("new");
  });
});

describe("voucher posting state machine", () => {
  const now = 1_000_000;

  it("posts the first voucher on an empty register as number 1 (CV2)", () => {
    const posted = postedNumbers();
    expect(postPreconditions(posted)).toEqual({ maxPosted: null, nextExpected: 1 });
    let v = newVoucher("h1");
    v = startReview(v, now);
    v = beginPost(v, now);
    v = commitPost(v, posted, 1, "h1");
    expect(v.state).toBe("POSTED");
    expect(v.officialNumber).toBe(1);
  });

  it("after the migration seed at 52, the next post must be 53 and 1 is a gap (G19)", () => {
    const posted = postedNumbers([52]);
    let v = beginPost(startReview(newVoucher("h2"), now), now);
    expect(() => commitPost(v, posted, 1, "h2")).toThrow(StateError);
    try { commitPost(v, posted, 1, "h2"); } catch (e) { expect((e as StateError).code).toBe("NUMBERING_GAP"); }
    v = commitPost(v, posted, 53, "h2");
    expect(v.officialNumber).toBe(53);
  });

  it("start_review on a voucher already in REVIEW keeps the original lock time (CV1)", () => {
    const first = startReview(newVoucher("h3"), now);
    const again = startReview(first, now + 99_999);
    expect(again.reviewLockedAt).toBe(now);
    expect(again.reviewLockHash).toBe("h3");
  });

  it("commit from REVIEW without a posting timeout is refused (G18)", () => {
    const v = startReview(newVoucher("h4"), now);
    expect(() => commitPost(v, postedNumbers(), 1, "h4")).toThrow(StateError);
  });

  it("a stale commit after a timeout and a re-review is refused (CV1 race)", () => {
    const posted = postedNumbers();
    // Operator A begins posting, the session crashes, the timeout reverts the voucher.
    let v = beginPost(startReview(newVoucher("h5"), now), now);
    v = timeoutPosting(v, now + POSTING_TIMEOUT_MS);
    expect(v.state).toBe("REVIEW");
    expect(v.awaitingCommitRecovery).toBe(true);
    // Operator B re-reviews the voucher, which clears the recovery flag.
    v = startReview(v, now + POSTING_TIMEOUT_MS + 5);
    expect(v.awaitingCommitRecovery).toBe(false);
    expect(() => commitPost(v, posted, 1, "h5")).toThrow(StateError);
  });

  it("a commit that lands during recovery is accepted once the timeout set the flag", () => {
    const posted = postedNumbers();
    let v = beginPost(startReview(newVoucher("h6"), now), now);
    v = timeoutPosting(v, now + POSTING_TIMEOUT_MS);
    v = commitPost(v, posted, 1, "h6");
    expect(v.state).toBe("POSTED");
  });

  it("commit is idempotent for the same number and rejected for a different one (G13 family)", () => {
    const posted = postedNumbers();
    let v = beginPost(startReview(newVoucher("h7"), now), now);
    v = commitPost(v, posted, 1, "h7");
    expect(commitPost(v, posted, 1, "h7")).toEqual(v);
    expect(() => commitPost(v, posted, 2, "h7")).toThrow(StateError);
  });

  it("unlock and discard are refused during POSTING (H3, H4, G12, G14)", () => {
    const v = beginPost(startReview(newVoucher("h8"), now), now);
    expect(() => unlock(v)).toThrow(StateError);
    expect(() => discard(v)).toThrow(StateError);
  });

  it("unlock returns a reviewed voucher to RECEIVED so edits can apply", () => {
    const v = unlock(startReview(newVoucher("h9"), now));
    expect(v.state).toBe("RECEIVED");
    expect(editRejection(v)).toBeNull();
  });

  it("edits are rejected with the matching reason in each state (C3, H4)", () => {
    const received = newVoucher("h10");
    const review = startReview(received, now);
    const posting = beginPost(review, now);
    const posted = commitPost(posting, postedNumbers(), 1, "h10");
    expect(editRejection(received)).toBeNull();
    expect(editRejection(review)).toBe("REVIEW_IN_PROGRESS");
    expect(editRejection(posting)).toBe("POSTING");
    expect(editRejection(posted)).toBe("POSTED");
    expect(editRejection(discard(newVoucher("h11")))).toBe("DISCARDED");
  });
});
