// The PC-side voucher state machine (design §6, v5.1). Pure: each function
// takes the current state and returns the next one, or throws a typed error.
// The service database and the desktop books are not touched here.

export type VoucherState = "RECEIVED" | "REVIEW" | "POSTING" | "POSTED" | "DISCARDED";

export interface VoucherRecord {
  state: VoucherState;
  payloadHash: string;
  reviewLockHash: string | null;
  reviewLockedAt: number | null;
  postingStartedAt: number | null;
  awaitingCommitRecovery: boolean;
  officialNumber: number | null;
}

/** Numbers already committed through commit_post, including the migration seed. */
export interface PostedNumbers {
  numbers: Set<number>;
  max(): number | null;
}

export function postedNumbers(initial: number[] = []): PostedNumbers {
  const set = new Set<number>(initial);
  return {
    numbers: set,
    max: () => (set.size === 0 ? null : Math.max(...set)),
  };
}

export const POSTING_TIMEOUT_MS = 10 * 60 * 1000;

export type ErrorCode =
  | "STATE_CONFLICT"
  | "LOCK_MISMATCH"
  | "NUMBERING_GAP"
  | "INTEGRITY"
  | "RECOVERY_NOT_ALLOWED";

export class StateError extends Error {
  constructor(public readonly code: ErrorCode, message: string) {
    super(message);
    this.name = "StateError";
  }
}

export function newVoucher(payloadHash: string): VoucherRecord {
  return {
    state: "RECEIVED",
    payloadHash,
    reviewLockHash: null,
    reviewLockedAt: null,
    postingStartedAt: null,
    awaitingCommitRecovery: false,
    officialNumber: null,
  };
}

/** Start a review. Idempotent on REVIEW: returns the existing lock (CV1). */
export function startReview(v: VoucherRecord, now: number): VoucherRecord {
  if (v.state === "REVIEW") return { ...v, awaitingCommitRecovery: false };
  if (v.state !== "RECEIVED") throw new StateError("STATE_CONFLICT", `cannot review a voucher in ${v.state}`);
  return { ...v, state: "REVIEW", reviewLockHash: v.payloadHash, reviewLockedAt: now, awaitingCommitRecovery: false };
}

/** Begin posting. A retry while already POSTING succeeds (no change). */
export function beginPost(v: VoucherRecord, now: number): VoucherRecord {
  if (v.state === "POSTING") return v;
  if (v.state !== "REVIEW") throw new StateError("STATE_CONFLICT", `cannot post a voucher in ${v.state}`);
  if (v.reviewLockHash !== v.payloadHash) throw new StateError("LOCK_MISMATCH", "voucher changed since review");
  return { ...v, state: "POSTING", postingStartedAt: now, awaitingCommitRecovery: false };
}

/**
 * Pre-check before the desktop transaction (C1, CV2). An empty register starts
 * at 1; a non-empty one at max + 1.
 */
export function postPreconditions(posted: PostedNumbers): { nextExpected: number; maxPosted: number | null } {
  const max = posted.max();
  return { maxPosted: max, nextExpected: max === null ? 1 : max + 1 };
}

/**
 * commit_post (C2, M1 / CV1). Accepted from POSTING with a matching lock, or
 * from REVIEW only when awaitingCommitRecovery is set by a posting timeout.
 * An exact retry of a committed post is a no-op.
 */
export function commitPost(
  v: VoucherRecord,
  posted: PostedNumbers,
  n: number,
  payloadHash: string,
): VoucherRecord {
  if (v.state === "POSTED") {
    if (v.officialNumber === n) return v;
    throw new StateError("INTEGRITY", "voucher is already posted with a different number");
  }
  if (v.state === "DISCARDED") throw new StateError("INTEGRITY", "voucher was discarded");
  const fromPosting = v.state === "POSTING";
  const fromRecovery = v.state === "REVIEW" && v.awaitingCommitRecovery;
  if (!fromPosting && !fromRecovery) {
    throw new StateError("RECOVERY_NOT_ALLOWED", `commit_post not allowed from ${v.state}`);
  }
  if (v.reviewLockHash !== payloadHash || payloadHash !== v.payloadHash) {
    throw new StateError("LOCK_MISMATCH", "payload hash does not match the review lock");
  }
  const expected = postPreconditions(posted).nextExpected;
  if (n !== expected) {
    throw new StateError("NUMBERING_GAP", `expected number ${expected}, got ${n}`);
  }
  posted.numbers.add(n);
  return { ...v, state: "POSTED", officialNumber: n, awaitingCommitRecovery: false };
}

/** POSTING past the timeout reverts to REVIEW and allows only commit recovery (M1). */
export function timeoutPosting(v: VoucherRecord, now: number): VoucherRecord {
  if (v.state !== "POSTING" || v.postingStartedAt === null) return v;
  if (now - v.postingStartedAt < POSTING_TIMEOUT_MS) return v;
  return { ...v, state: "REVIEW", awaitingCommitRecovery: true };
}

/** Operator unlock: REVIEW → RECEIVED. Refused during POSTING (H4). */
export function unlock(v: VoucherRecord): VoucherRecord {
  if (v.state === "POSTING") throw new StateError("STATE_CONFLICT", "cannot unlock while posting");
  if (v.state !== "REVIEW") throw new StateError("STATE_CONFLICT", `cannot unlock a voucher in ${v.state}`);
  return { ...v, state: "RECEIVED", reviewLockHash: null, reviewLockedAt: null, awaitingCommitRecovery: false };
}

/** Discard (H3): refused during POSTING. */
export function discard(v: VoucherRecord): VoucherRecord {
  if (v.state === "POSTING") throw new StateError("STATE_CONFLICT", "cannot discard while posting");
  if (v.state !== "RECEIVED" && v.state !== "REVIEW") {
    throw new StateError("STATE_CONFLICT", `cannot discard a voucher in ${v.state}`);
  }
  return { ...v, state: "DISCARDED", awaitingCommitRecovery: false };
}

/**
 * Whether an incoming edit may be applied (C3, option a). Edits are applied
 * only while RECEIVED. Returns the rejection reason, or null if accepted.
 */
export function editRejection(v: VoucherRecord): "REVIEW_IN_PROGRESS" | "POSTING" | "POSTED" | "DISCARDED" | null {
  switch (v.state) {
    case "RECEIVED":
      return null;
    case "REVIEW":
      return "REVIEW_IN_PROGRESS";
    case "POSTING":
      return "POSTING";
    case "POSTED":
      return "POSTED";
    case "DISCARDED":
      return "DISCARDED";
  }
}
