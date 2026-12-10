// The PC sync component's inbox (design §6). It receives vouchers and edits,
// stores them, sends receipts, and queues decisions for the phone. It runs
// whether or not the accounting app is open. It never writes the books.
//
// Storage is behind InboxStore, so the same logic runs on the in-memory store
// used by the tests and on the SQLite store used by the Windows component.

import type { CborValue } from "@/lib/p2p/canonical-cbor";
import { ProtocolError, SeenVersions, verifyEnvelope, type Envelope, type Receipt, type Verifier } from "@/lib/p2p/protocol";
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
  unlock,
  type PostedNumbers,
  type VoucherRecord,
} from "@/lib/p2p/voucher-state";

export interface StoredVoucher extends VoucherRecord {
  draftId: string;
  deviceId: string;
  epochId: string;
  seq: number;
  payload: CborValue;
}

export interface Decision {
  draftId: string;
  decision: "POSTED" | "DISCARDED";
  officialNumber: number | null;
}

export interface InboxStore {
  getVoucher(draftId: string): StoredVoucher | undefined;
  putVoucher(v: StoredVoucher): void;
  highestSeq(deviceId: string, epochId: string): number;
  setHighestSeq(deviceId: string, epochId: string, seq: number): void;
  queueDecision(d: Decision): void;
  pendingDecisions(): Decision[];
  removeDecision(draftId: string, decision: Decision["decision"]): void;
  postedNumbers(): PostedNumbers;
}

export class MemoryInboxStore implements InboxStore {
  private vouchers = new Map<string, StoredVoucher>();
  private seqs = new Map<string, number>();
  private decisions: Decision[] = [];
  private numbers = postedNumbers();

  getVoucher(id: string) { return this.vouchers.get(id); }
  putVoucher(v: StoredVoucher) { this.vouchers.set(v.draftId, v); }
  highestSeq(d: string, e: string) { return this.seqs.get(`${d}|${e}`) ?? 0; }
  setHighestSeq(d: string, e: string, s: number) { this.seqs.set(`${d}|${e}`, s); }
  queueDecision(d: Decision) { this.decisions.push(d); }
  pendingDecisions() { return [...this.decisions]; }
  removeDecision(id: string, dec: Decision["decision"]) {
    this.decisions = this.decisions.filter((d) => !(d.draftId === id && d.decision === dec));
  }
  postedNumbers() { return this.numbers; }
}

export interface ReceiveResult {
  receipt: Receipt;
  outcome: "new" | "duplicate" | "edited" | "rejected";
  rejection?: string;
}

export class Inbox {
  private readonly seen = new SeenVersions();

  constructor(
    private readonly store: InboxStore,
    private readonly verify: Verifier,
  ) {}

  /** Receive a VOUCHER or EDIT message. Nothing is stored unless the envelope verifies. */
  async receive(envelope: Envelope, signature: Uint8Array): Promise<ReceiveResult> {
    const payload = await verifyEnvelope(envelope, signature, this.verify);
    const p = payload as Record<string, CborValue>;
    if (typeof p.draft_id !== "string" || p.draft_id === "") {
      throw new ProtocolError("PAYLOAD", "payload has no draft_id");
    }
    const draftId = p.draft_id;

    const seen = this.seen.record(draftId, {
      msg_id: envelope.msg_id,
      payload_hash: envelope.payload_hash,
      from_seq: envelope.from_seq,
      to_seq: envelope.to_seq,
      source_device_id: envelope.device_id,
      source_epoch_id: envelope.epoch_id,
    });
    if (seen.kind === "duplicate") {
      // Re-acknowledge the original message. Nothing else changes.
      return { receipt: this.receiptFor(seen.original.msg_id, seen.original.payload_hash, seen.original.from_seq, seen.original.to_seq, envelope), outcome: "duplicate" };
    }

    const existing = this.store.getVoucher(draftId);
    let outcome: ReceiveResult["outcome"] = "new";
    let rejection: string | undefined;

    if (envelope.msg_type === "VOUCHER" && !existing) {
      this.store.putVoucher({
        ...newVoucher(bytesToHex(envelope.payload_hash)),
        draftId,
        deviceId: envelope.device_id,
        epochId: envelope.epoch_id,
        seq: envelope.seq,
        payload,
      });
    } else if (envelope.msg_type === "EDIT" || (envelope.msg_type === "VOUCHER" && existing)) {
      if (!existing) throw new ProtocolError("UNKNOWN_DRAFT", "edit for a voucher the inbox does not hold");
      const why = editRejection(existing);
      if (why) {
        outcome = "rejected";
        rejection = why;
      } else {
        this.store.putVoucher({ ...existing, ...newVoucher(bytesToHex(envelope.payload_hash)), draftId, payload, seq: envelope.seq });
        outcome = "edited";
      }
    }

    const high = Math.max(this.store.highestSeq(envelope.device_id, envelope.epoch_id), envelope.to_seq);
    this.store.setHighestSeq(envelope.device_id, envelope.epoch_id, high);

    return {
      receipt: this.receiptFor(envelope.msg_id, envelope.payload_hash, envelope.from_seq, envelope.to_seq, envelope),
      outcome,
      rejection,
    };
  }

  /**
   * The receipt for a message. The transport signs it; the receipt_id is random
   * per receipt, so a re-sent receipt is a new receipt for the same message.
   */
  private receiptFor(msgId: string, hash: Uint8Array, from: number, to: number, env: Envelope): Receipt {
    return {
      receipt_id: crypto.randomUUID(),
      acked_msg_id: msgId,
      acked_hash: hash,
      acked_from_seq: from,
      acked_to_seq: to,
      receiver_last_contiguous: this.store.highestSeq(env.device_id, env.epoch_id),
    };
  }

  // ---- Desk actions (called by the desktop app through the component's IPC) ----

  review(draftId: string, now: number): StoredVoucher {
    return this.update(draftId, (v) => startReview(v, now));
  }

  begin(draftId: string, now: number): StoredVoucher {
    return this.update(draftId, (v) => beginPost(v, now));
  }

  preconditions(draftId: string) {
    const v = this.require(draftId);
    return { state: v.state, currentPayloadHash: v.payloadHash, ...postPreconditions(this.store.postedNumbers()) };
  }

  commit(draftId: string, n: number, payloadHash: string): StoredVoucher {
    const before = this.require(draftId);
    const after = commitPost(before, this.store.postedNumbers(), n, payloadHash);
    this.store.putVoucher({ ...before, ...after });
    if (after.state === "POSTED" && before.state !== "POSTED") {
      this.store.queueDecision({ draftId, decision: "POSTED", officialNumber: n });
    }
    return this.require(draftId);
  }

  unlockVoucher(draftId: string): StoredVoucher {
    return this.update(draftId, unlock);
  }

  discardVoucher(draftId: string): StoredVoucher {
    const out = this.update(draftId, discard);
    this.store.queueDecision({ draftId, decision: "DISCARDED", officialNumber: null });
    return out;
  }

  private require(draftId: string): StoredVoucher {
    const v = this.store.getVoucher(draftId);
    if (!v) throw new StateError("STATE_CONFLICT", "unknown voucher");
    return v;
  }

  private update(draftId: string, f: (v: VoucherRecord) => VoucherRecord): StoredVoucher {
    const v = this.require(draftId);
    const next = f(v);
    this.store.putVoucher({ ...v, ...next });
    return this.require(draftId);
  }
}

function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
