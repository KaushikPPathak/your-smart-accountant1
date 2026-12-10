// Message envelopes, receipts and duplicate detection for the P2P sync protocol
// (design §4). Pure logic: signing and verification are passed in, so this file
// does no I/O and can be tested directly.

import { decodeCanonical, encodeCanonical, type CborValue } from "@/lib/p2p/canonical-cbor";

export const PROTOCOL_VERSION = 1;
export type MsgType = "VOUCHER" | "EDIT" | "RECEIPT" | "DECISION" | "SYNC_STATE" | "GAP_QUERY" | "GAP_REPLY";

export interface Envelope {
  v: number;
  msg_id: string;
  msg_type: MsgType;
  device_id: string;
  epoch_id: string;
  seq: number;
  from_seq: number;
  to_seq: number;
  payload: Uint8Array;
  payload_hash: Uint8Array;
  sig_alg: "ed25519";
}

export interface Receipt {
  receipt_id: string;
  acked_msg_id: string;
  acked_hash: Uint8Array;
  acked_from_seq: number;
  acked_to_seq: number;
  receiver_last_contiguous: number;
}

export type Signer = (bytes: Uint8Array) => Promise<Uint8Array>;
export type Verifier = (deviceId: string, signature: Uint8Array, bytes: Uint8Array) => Promise<boolean>;

export class ProtocolError extends Error {
  constructor(public readonly reason: string, message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return new Uint8Array(digest);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The signed part of an envelope: everything except the signature. */
function envelopeBody(e: Envelope): CborValue {
  return {
    v: e.v,
    msg_id: e.msg_id,
    msg_type: e.msg_type,
    device_id: e.device_id,
    epoch_id: e.epoch_id,
    seq: e.seq,
    from_seq: e.from_seq,
    to_seq: e.to_seq,
    payload: e.payload,
    payload_hash: e.payload_hash,
    sig_alg: e.sig_alg,
  };
}

/** Build a signed envelope around a canonical payload. */
export async function buildEnvelope(
  input: Omit<Envelope, "v" | "payload_hash" | "sig_alg" | "payload"> & { payloadValue: CborValue },
  sign: Signer,
): Promise<{ envelope: Envelope; signature: Uint8Array }> {
  const payload = encodeCanonical(input.payloadValue);
  const envelope: Envelope = {
    v: PROTOCOL_VERSION,
    msg_id: input.msg_id,
    msg_type: input.msg_type,
    device_id: input.device_id,
    epoch_id: input.epoch_id,
    seq: input.seq,
    from_seq: input.from_seq,
    to_seq: input.to_seq,
    payload,
    payload_hash: await sha256(payload),
    sig_alg: "ed25519",
  };
  const signature = await sign(encodeCanonical(envelopeBody(envelope)));
  return { envelope, signature };
}

/**
 * Check a received envelope: signature, payload hash, and canonical payload.
 * Returns the decoded payload.
 */
export async function verifyEnvelope(
  e: Envelope,
  signature: Uint8Array,
  verify: Verifier,
): Promise<CborValue> {
  if (e.v !== PROTOCOL_VERSION) throw new ProtocolError("VERSION", "unsupported protocol version");
  if (e.sig_alg !== "ed25519") throw new ProtocolError("SIG_ALG", "unsupported signature algorithm");
  if (!(await verify(e.device_id, signature, encodeCanonical(envelopeBody(e))))) {
    throw new ProtocolError("SIGNATURE", "signature does not verify");
  }
  if (!bytesEqual(await sha256(e.payload), e.payload_hash)) {
    throw new ProtocolError("PAYLOAD_HASH", "payload does not match its hash");
  }
  try {
    return decodeCanonical(e.payload);
  } catch {
    throw new ProtocolError("NON_CANONICAL", "payload is not canonical CBOR");
  }
}

export function buildReceipt(r: Receipt): CborValue {
  return {
    receipt_id: r.receipt_id,
    acked_msg_id: r.acked_msg_id,
    acked_hash: r.acked_hash,
    acked_from_seq: r.acked_from_seq,
    acked_to_seq: r.acked_to_seq,
    receiver_last_contiguous: r.receiver_last_contiguous,
  };
}

/**
 * Sender-side check of a receipt against the outbox row it claims to ack
 * (design §4, "Sender checks"). Returns false when any check fails; the caller
 * logs it and leaves the row in SENT.
 */
export function receiptMatchesOutbox(
  receipt: Receipt,
  row: { msg_id: string; state: "SENT" | "ACKED" | "QUEUED"; payload_hash: Uint8Array; from_seq: number; to_seq: number },
): boolean {
  return (
    row.state === "SENT" &&
    receipt.acked_msg_id === row.msg_id &&
    bytesEqual(receipt.acked_hash, row.payload_hash) &&
    receipt.acked_from_seq <= row.from_seq &&
    receipt.acked_to_seq >= row.to_seq
  );
}

export interface SeenRecord {
  msg_id: string;
  payload_hash: Uint8Array;
  from_seq: number;
  to_seq: number;
  source_device_id: string;
  source_epoch_id: string;
}

/**
 * Receiver-side seen_versions store (design §4 and §6). A message is a
 * duplicate only if its (draft_id, payload_hash) was seen before. A duplicate
 * is re-acknowledged with the original message's range and id; it changes
 * nothing else.
 */
export class SeenVersions {
  private readonly rows = new Map<string, SeenRecord>();

  static key(draftId: string, payloadHash: Uint8Array): string {
    let hex = "";
    for (const b of payloadHash) hex += b.toString(16).padStart(2, "0");
    return `${draftId}|${hex}`;
  }

  /** Records a version. Returns "new", or "duplicate" with the original record. */
  record(draftId: string, rec: SeenRecord): { kind: "new" } | { kind: "duplicate"; original: SeenRecord } {
    const k = SeenVersions.key(draftId, rec.payload_hash);
    const existing = this.rows.get(k);
    if (existing) return { kind: "duplicate", original: existing };
    this.rows.set(k, rec);
    return { kind: "new" };
  }

  get size(): number {
    return this.rows.size;
  }
}
