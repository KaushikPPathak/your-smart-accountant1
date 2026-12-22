// Voucher drafts entered on a phone. A phone never posts a voucher to its own
// books: the entry is kept as a draft, sent to the PC in an encrypted batch,
// and the PC posts or discards it after review.
//
// Identity: every draft has an ID, and that ID is the dedupe key everywhere.
// The PC records each draft's state (posting, posted, discarded) in one
// encrypted file in the user's cloud folder, so the record survives a cleared
// browser or a new browser. A post is claimed in that file before the voucher
// is saved, so a crash cannot silently post the same draft twice.
//
// Failure rules:
// - Send is per batch. A batch is either written or not; drafts in a failed
//   batch stay "waiting" and are sent again later.
// - A sent draft stays on the phone, marked "sent", until the PC has
//   acknowledged its batch. It is removed only when the PC posts or discards it.
// - A batch the PC cannot decrypt (made under an old key) is skipped and
//   acknowledged, so it can be cleaned up instead of blocking later batches.
// - The phone deletes its own batch files only when every draft in them is
//   finished (posted or discarded). A draft that is never finished keeps its
//   batch, so growth is bounded by the number of unfinished drafts.

import type { CloudFolder } from "@/lib/sync/cloud-folder";
import { getOrCreateCompanyKey, type KeyStore } from "@/lib/sync/sync-crypto";
import {
  listOwnBatches,
  processInbox,
  publishBatch,
  readAcksFrom,
  readDraftState,
  readOutboxBatch,
  writeDraftState,
  type DraftStateFile,
  type SyncEntry,
  type SyncState,
} from "@/lib/sync/sync-protocol";
import { startFromEarliest } from "@/lib/sync/phone-sync";
import { getOrCreateDeviceId, getSyncProvider, syncFolderFor } from "@/lib/sync/sync-setup";
import { appKeyStore } from "@/lib/sync/app-key-store";
import { phoneKeyStore } from "@/lib/sync/phone-key-store";
import { getDbInstance, newId } from "@/lib/utils/sys-utils";
import { resolveDraftMasters, type DraftMasters, type PcMasterSets } from "@/lib/sync/draft-masters";
import { isAndroidTauri } from "@/lib/native-bridge";
import { phoneQueueVoucher, phoneSyncNow, phoneVoucherStatus } from "@/lib/phone-pairing";
import { draftIdsInBooks, voucherForDraft } from "@/lib/sync/draft-books";
import { parseRecoveryText, recoveryFileName } from "@/lib/sync/recovery-key";
import { SyncCryptoError } from "@/lib/sync/sync-crypto";
import {
  runEntryVoucherCreate,
  runItemVoucherCreate,
  type EntryVoucherSnap,
  type ItemVoucherSnap,
} from "@/lib/offline/voucher-executors";

export type DraftKind = "entry" | "item";

/** What travels in a batch and is kept on the PC. */
export interface VoucherDraft {
  id: string;
  kind: DraftKind;
  companyId: string;
  createdAt: string;
  /** The phone that made the draft, so batches from two phones are distinguishable. */
  senderDeviceId: string;
  /** The same snapshot the voucher form would post on the PC. */
  snap: Record<string, unknown>;
}

/** A draft on the phone, with where it is in the send. */
export interface PhoneDraft extends VoucherDraft {
  status: "waiting" | "sent";
  sentBatch?: number;
  /** True once the PC has acknowledged the batch that holds this draft. */
  acked?: boolean;
  /** Set once the PC has posted or discarded the voucher. */
  finished?: { state: "posted" | "discarded"; at: string; number?: string };
}

/** A draft on the PC, waiting to be posted. */
export interface PcDraft extends VoucherDraft {
  /** Where the draft came from: the cloud folder (default) or a direct phone sync. */
  source?: "p2p";
  /** The app stopped during a post; check the books before posting again. */
  interrupted?: boolean;
  /** The reason the last Post failed, shown on the row. */
  lastError?: string;
}

/** Drafts per outbox batch, so one batch stays small. */
export const DRAFTS_PER_BATCH = 100;
export const DRAFT_ENTRY_KIND = "draft.put";
export const DRAFTS_CHANGED = "ym-drafts-changed";
/** Above this many characters of drafts, the screen warns that storage is nearly full. */
export const STORAGE_WARN_CHARS = 3_000_000;

const CLOUD_UNREACHABLE = "Could not reach your cloud folder, so nothing was posted. Check your connection and try again.";
const STORAGE_FULL = "This device's storage is full. Send or post some drafts, then try again.";

// ---------- pure logic (no storage, testable) ----------

/** The fields that travel to the PC. */
export function toWire(d: VoucherDraft): VoucherDraft {
  return {
    id: d.id,
    kind: d.kind,
    companyId: d.companyId,
    createdAt: d.createdAt,
    senderDeviceId: d.senderDeviceId,
    snap: d.snap,
  };
}

/**
 * Write drafts to the cloud as outbox batches, one batch per chunk. Each batch
 * is all-or-nothing. A failure stops the send: batches already written are
 * reported through onBatchSent, and the rest are not written.
 */
export async function sendDraftBatches(
  folder: CloudFolder,
  key: Uint8Array,
  companyId: string,
  deviceId: string,
  drafts: VoucherDraft[],
  lastBatch: number,
  onBatchSent?: (sentIds: string[], batch: number) => void,
): Promise<{ sentIds: string[]; lastBatch: number }> {
  const sentIds: string[] = [];
  let batch = lastBatch;
  for (let i = 0; i < drafts.length; i += DRAFTS_PER_BATCH) {
    const chunk = drafts.slice(i, i + DRAFTS_PER_BATCH);
    batch += 1;
    const entries: SyncEntry[] = chunk.map((d) => ({ kind: DRAFT_ENTRY_KIND, data: toWire(d) }));
    await publishBatch(folder, key, companyId, deviceId, batch, entries);
    const ids = chunk.map((d) => d.id);
    sentIds.push(...ids);
    onBatchSent?.(ids, batch);
  }
  return { sentIds, lastBatch: batch };
}

/**
 * Read new draft batches from the phones. A draft is added once: an ID already
 * pending, or already finished (posted or discarded), is skipped. Batches that
 * cannot be decrypted are skipped and counted.
 */
export async function receiveDraftBatches(
  folder: CloudFolder,
  key: Uint8Array,
  companyId: string,
  readerId: string,
  state: SyncState,
  pending: VoucherDraft[],
  finishedIds: string[],
  persist?: (drafts: VoucherDraft[], next: SyncState, skippedNow: SkippedBatch[]) => Promise<void>,
): Promise<{ drafts: VoucherDraft[]; added: number; skipped: number; state: SyncState; skippedNow: SkippedBatch[]; counts: ReceiveCounts }> {
  const skippedNow: SkippedBatch[] = [];
  const names = await folder.list("outbox-");
  const files = names.filter((n) => n.startsWith("outbox-")).length;
  const start = startFromEarliest(names, state, readerId);
  const known = new Set<string>([...finishedIds, ...pending.map((d) => d.id)]);
  const byId = new Map(pending.map((d) => [d.id, d] as const));
  let added = 0;
  let skipped = 0;
  let otherCompany = 0;
  let alreadyKnown = 0;
  const next = await processInbox(
    folder,
    key,
    companyId,
    readerId,
    start,
    async (entries) => {
      for (const e of entries) {
        if (e.kind !== DRAFT_ENTRY_KIND) continue;
        const d = e.data as VoucherDraft | null;
        if (!d || typeof d.id !== "string") continue;
        if (d.companyId !== companyId) { otherCompany++; continue; }
        if (known.has(d.id)) { alreadyKnown++; continue; }
        known.add(d.id);
        byId.set(d.id, d);
        added++;
      }
    },
    {
      skipUnreadable: true,
      onSkipped: (sender, batch) => {
        skipped++;
        skippedNow.push({ sender, batch, skippedAt: new Date().toISOString() });
      },
      // Save what was received before any batch is acknowledged.
      persist: async (st) => {
        for (const id of finishedIds) byId.delete(id);
        await persist?.([...byId.values()], st, skippedNow);
      },
    },
  );
  for (const id of finishedIds) byId.delete(id);
  return {
    drafts: [...byId.values()],
    added,
    skipped,
    state: next,
    skippedNow,
    counts: { files, otherCompany, alreadyKnown },
  };
}

export type PostPlan = "post" | "already" | "interrupted";

/**
 * Decide what a Post request should do, from the shared draft state.
 * - already: posted or discarded elsewhere; never post again.
 * - interrupted: a post was started and never finished; ask before posting again.
 */
export function planPost(state: DraftStateFile, id: string, force: boolean): PostPlan {
  const cur = state.handled[id];
  if (cur && (cur.state === "posted" || cur.state === "discarded")) return "already";
  if (cur && cur.state === "posting" && !force) return "interrupted";
  return "post";
}

/**
 * Update the phone's drafts from the shared state. Finished drafts (posted or
 * discarded) leave the phone. A sent draft is marked acknowledged once the PC
 * has acknowledged its batch.
 */
/** How long a finished voucher stays on the phone, so its result can be seen. */
export const FINISHED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export function applyReconcile(
  drafts: PhoneDraft[],
  state: DraftStateFile,
  ackedFor: (batch: number) => boolean,
  now: number = Date.now(),
): { drafts: PhoneDraft[]; removed: number } {
  let removed = 0;
  const out: PhoneDraft[] = [];
  for (const d of drafts) {
    const cur = state.handled[d.id];
    if (cur && (cur.state === "posted" || cur.state === "discarded")) {
      const at = Date.parse(cur.at);
      if (!Number.isNaN(at) && now - at > FINISHED_KEEP_MS) {
        removed++;
        continue;
      }
      out.push({
        ...d,
        finished: { state: cur.state, at: cur.at, number: cur.number },
      });
      continue;
    }
    if (d.status === "sent") {
      out.push({ ...d, acked: d.sentBatch !== undefined && ackedFor(d.sentBatch) });
    } else {
      out.push(d);
    }
  }
  return { drafts: out, removed };
}

/**
 * Batches below this number hold only finished drafts and may be deleted.
 * null means no sent draft remains, so every own batch may be deleted.
 */
export function purgeFloor(remaining: PhoneDraft[]): number | null {
  const sent = remaining
    .filter((d) => d.status === "sent" && d.sentBatch !== undefined)
    .map((d) => d.sentBatch as number);
  return sent.length ? Math.min(...sent) : null;
}

/** Run fn once per key: a call made while one is running gets the same promise. */
export function runOnce<T>(running: Map<string, Promise<T>>, key: string, fn: () => Promise<T>): Promise<T> {
  const existing = running.get(key);
  if (existing) return existing;
  const p = fn().finally(() => {
    running.delete(key);
  });
  running.set(key, p);
  return p;
}

// ---------- local storage (per device, per company) ----------

const PHONE_DRAFTS = (c: string) => `ym_sync_phone_drafts:${c}`;
const PHONE_BATCH = (c: string) => `ym_sync_phone_out_batch:${c}`;
const PC_INBOX = (c: string) => `ym_sync_pc_inbox:${c}`;
const PC_DRAFTS = (c: string) => `ym_sync_pc_drafts:${c}`;
/** Written by an earlier version; still read so those drafts are not re-added. */
const PC_FINISHED_LEGACY = (c: string) => `ym_sync_pc_drafts_done:${c}`;
const PC_SKIPPED = (c: string) => `ym_sync_pc_skipped:${c}`;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw) as T;
  } catch {
    // unreadable: use the fallback
  }
  return fallback;
}

/** Drafts must not be lost silently, so a failed write is raised to the caller. */
function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    throw new Error(STORAGE_FULL);
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DRAFTS_CHANGED));
}

// Posts in progress on this PC, so a refresh during a post is not shown as interrupted.
const postingNow = new Set<string>();
const sendsInFlight = new Map<string, Promise<number>>();

// Phone

export function listPhoneDrafts(companyId: string): PhoneDraft[] {
  return readJson<PhoneDraft[]>(PHONE_DRAFTS(companyId), []);
}

/**
 * Numbers already given to this phone's unsent drafts of one voucher type.
 * They are not in the books yet, so the next-number calculation must count
 * them, or two drafts can be given the same number.
 */
export function pendingPhoneVoucherNumbers(
  companyId: string,
  voucherType: string,
): Array<{ voucher_number: string; voucher_date: string }> {
  return listPhoneDrafts(companyId)
    .filter((d) => d.snap.voucherType === voucherType && typeof d.snap.voucherNumber === "string" && d.snap.voucherNumber)
    .map((d) => ({
      voucher_number: String(d.snap.voucherNumber),
      voucher_date: String(d.snap.voucherDate ?? ""),
    }));
}

function savePhoneDrafts(companyId: string, list: PhoneDraft[]): void {
  writeJson(PHONE_DRAFTS(companyId), list);
}

/** Characters used by this company's drafts, for the storage warning. */
export function phoneDraftsChars(companyId: string): number {
  return JSON.stringify(listPhoneDrafts(companyId)).length;
}

/** Keep a voucher the phone user entered as a draft. Nothing is posted here. */
export function addPhoneDraft(companyId: string, kind: DraftKind, snap: Record<string, unknown>): PhoneDraft {
  const draft: PhoneDraft = {
    id: newId(),
    kind,
    companyId,
    createdAt: new Date().toISOString(),
    senderDeviceId: getOrCreateDeviceId(),
    snap: JSON.parse(JSON.stringify(snap)) as Record<string, unknown>,
    status: "waiting",
  };
  savePhoneDrafts(companyId, [...listPhoneDrafts(companyId), draft]);
  return draft;
}

/**
 * Queue the whole draft for direct phone-to-PC sync. The cloud path still runs;
 * the PC keeps one copy per draft id. Phone only; failures leave the cloud path in charge.
 */
async function queueDirect(draft: PhoneDraft): Promise<void> {
  if (!isAndroidTauri()) return;
  try {
    // The PC inbox reads draft_id from the top level and refuses the message without it.
    await phoneQueueVoucher(draft.id, { draft_id: draft.id, draft_json: JSON.stringify(toWire(draft)) });
    await phoneSyncNow();
    await markDirectReceived(draft.companyId, draft.id);
  } catch {
    // Still queued on the phone if the queue saved; sent on the next sync.
  }
}

/**
 * Once the PC has the voucher over direct sync, mark the phone's draft as sent,
 * so the phone does not show it as waiting. Only "ready" or "posted" counts.
 */
export async function markDirectReceived(companyId: string, draftId: string): Promise<boolean> {
  const reply = await phoneVoucherStatus([draftId]);
  const got = reply.ok && reply.statuses.some((s) => s.draft_id === draftId && (s.state === "ready" || s.state === "posted"));
  if (!got) return false;
  const list = listPhoneDrafts(companyId);
  const next = list.map((d) => (d.id === draftId && d.status === "waiting" ? { ...d, status: "sent" as const } : d));
  if (next.some((d, i) => d !== list[i])) savePhoneDrafts(companyId, next);
  return true;
}

/**
 * Save a phone voucher as a draft and send it to the PC straight away when
 * possible. If the phone is offline or not paired the draft waits. Returns
 * true when this draft was sent now.
 */
export async function saveDraftOnPhone(
  companyId: string,
  kind: DraftKind,
  snap: Record<string, unknown>,
): Promise<boolean> {
  const draft = addPhoneDraft(companyId, kind, snap);
  await queueDirect(draft);
  try {
    await sendPhoneDrafts(companyId);
  } catch {
    return false;
  }
  return listPhoneDrafts(companyId).some((d) => d.id === draft.id && d.status === "sent");
}

/**
 * Keep sending until no draft is waiting. A send that is already running may
 * have started before a newer draft was saved, so it is not enough to share it.
 */
export async function sendUntilIdle(sendOnce: () => Promise<number>, hasWaiting: () => boolean): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await sendOnce();
    total += n;
    if (n === 0 || !hasWaiting()) return total;
  }
}

/** Send every waiting draft, including ones saved while a send was running. */
export function sendPhoneDrafts(companyId: string): Promise<number> {
  return sendUntilIdle(
    () => runOnce(sendsInFlight, companyId, () => doSend(companyId)),
    () => listPhoneDrafts(companyId).some((d) => d.status === "waiting"),
  );
}

async function doSend(companyId: string): Promise<number> {
  const waiting = listPhoneDrafts(companyId).filter((d) => d.status === "waiting");
  if (waiting.length === 0) return 0;
  const key = await (await phoneKeyStore()).get(companyId);
  if (!key) throw new Error("This phone is not paired with this company. Pair it from the PC first.");
  const folder = syncFolderFor(getSyncProvider(companyId), await appKeyStore());
  const deviceId = getOrCreateDeviceId();
  // Number after anything already in the folder, so a lost local counter can
  // never overwrite a batch the PC may have read.
  const own = await listOwnBatches(folder, deviceId);
  const highest = own.reduce((m, b) => Math.max(m, b.batch), Number(readJson<number>(PHONE_BATCH(companyId), 0)));
  let sent = 0;
  try {
    await sendDraftBatches(folder, key, companyId, deviceId, waiting, highest, (ids, batch) => {
      const set = new Set(ids);
      savePhoneDrafts(
        companyId,
        listPhoneDrafts(companyId).map((d): PhoneDraft => (set.has(d.id) ? { ...d, status: "sent", sentBatch: batch } : d)),
      );
      writeJson(PHONE_BATCH(companyId), batch);
      sent += ids.length;
    });
  } catch {
    throw new Error(
      sent === 0
        ? "Could not reach your cloud folder. The drafts are kept on this phone; try Send again."
        : `Sent ${sent} of ${waiting.length} drafts. The rest are kept on this phone; try Send again.`,
    );
  }
  return sent;
}

/** Send again the drafts the PC has not acknowledged. Safe to repeat: IDs dedupe. */
export async function resendUnacked(companyId: string): Promise<number> {
  await reconcilePhoneDrafts(companyId).catch(() => 0);
  savePhoneDrafts(
    companyId,
    listPhoneDrafts(companyId).map((d): PhoneDraft =>
      d.status === "sent" && !d.acked ? { ...d, status: "waiting", sentBatch: undefined, acked: undefined } : d,
    ),
  );
  return sendPhoneDrafts(companyId);
}

/**
 * Bring the phone's drafts up to date with the PC: drop finished drafts, mark
 * acknowledged ones, and delete own batch files that hold only finished drafts.
 * Returns how many drafts were removed.
 */
export async function reconcilePhoneDrafts(companyId: string): Promise<number> {
  const key = await (await phoneKeyStore()).get(companyId);
  if (!key) return 0;
  const folder = syncFolderFor(getSyncProvider(companyId), await appKeyStore());
  const deviceId = getOrCreateDeviceId();
  const state = await readDraftState(folder, key, companyId);
  const acks = await readAcksFrom(folder, key, companyId, deviceId);
  const ackedFor = (batch: number) => Object.values(acks).some((b) => b >= batch);
  const { drafts, removed } = applyReconcile(listPhoneDrafts(companyId), state, ackedFor);
  savePhoneDrafts(companyId, drafts);
  const floor = purgeFloor(drafts);
  for (const b of await listOwnBatches(folder, deviceId)) {
    if (floor !== null && b.batch >= floor) continue;
    try {
      await folder.delete(b.name);
    } catch {
      // already gone: nothing to do
    }
  }
  return removed;
}

// PC

export function listPcDrafts(companyId: string): PcDraft[] {
  return readJson<PcDraft[]>(PC_DRAFTS(companyId), []);
}

function savePcDrafts(companyId: string, list: PcDraft[]): void {
  writeJson(PC_DRAFTS(companyId), list);
}

async function pcSyncContext(companyId: string) {
  const store: KeyStore = await appKeyStore();
  const key = await getOrCreateCompanyKey(store, companyId);
  const folder = syncFolderFor(getSyncProvider(companyId), store);
  return { key, folder };
}

/**
 * Read new drafts from the phones into the PC's review list. Drafts already
 * posted or discarded are never added again, even after local data is cleared.
 */
/** What one receive looked at, so a "nothing new" result can be explained. */
export interface ReceiveCounts {
  /** Outbox files in the cloud folder. */
  files: number;
  /** Phone vouchers whose company ID is not this PC's company. */
  otherCompany: number;
  /** Phone vouchers already on this PC (in the review list or handled). */
  alreadyKnown: number;
}

export interface DraftCheck {
  at: string;
  ok: boolean;
  error?: string;
  counts?: ReceiveCounts;
}
const PC_LAST_CHECK = (c: string) => `ym_sync_pc_last_check:${c}`;

/** The result of the last check for phone vouchers on this PC. */
export function lastDraftCheck(companyId: string): DraftCheck | null {
  return readJson<DraftCheck | null>(PC_LAST_CHECK(companyId), null);
}

/**
 * Read every phone batch again from the first one. Safe to repeat: drafts that
 * are posted, discarded or already in the books are not added twice.
 */
export async function rereadPhoneBatches(companyId: string): Promise<{ added: number; skipped: number; counts?: ReceiveCounts }> {
  writeJson(PC_INBOX(companyId), { lastApplied: {} });
  return receivePhoneDrafts(companyId);
}

const receivesInFlight = new Map<string, Promise<{ added: number; skipped: number; counts?: ReceiveCounts }>>();
const RECEIVE_TIMEOUT_MS = 120_000;

/**
 * One receive at a time per company. The automatic check and Sync now share
 * this, so they cannot both write the review list at once. A run that hangs
 * is cut off after two minutes so the next run is never blocked for good.
 */
export function receivePhoneDrafts(companyId: string): Promise<{ added: number; skipped: number; counts?: ReceiveCounts }> {
  return runOnce(receivesInFlight, companyId, () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Reading vouchers from the phones took too long. Try Sync now again.")), RECEIVE_TIMEOUT_MS);
    });
    return Promise.race([recordedReceive(companyId), limit]).finally(() => clearTimeout(timer));
  });
}

async function recordedReceive(companyId: string): Promise<{ added: number; skipped: number; counts?: ReceiveCounts }> {
  try {
    const r = await receiveDraftsOnce(companyId);
    writeJson(PC_LAST_CHECK(companyId), { at: new Date().toISOString(), ok: true, counts: r.counts } satisfies DraftCheck);
    return r;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    writeJson(PC_LAST_CHECK(companyId), { at: new Date().toISOString(), ok: false, error } satisfies DraftCheck);
    throw e;
  }
}

async function receiveDraftsOnce(companyId: string): Promise<{ added: number; skipped: number; counts: ReceiveCounts }> {
  const { key, folder } = await pcSyncContext(companyId);
  const st = await readDraftState(folder, key, companyId);
  const finished = Object.entries(st.handled)
    .filter(([, v]) => v.state === "posted" || v.state === "discarded")
    .map(([id]) => id);
  // The old list was never checked against the books, so it can hide vouchers
  // that were never posted. Keep only the drafts that really are in the books;
  // the rest come back for review. The list is then rewritten with that set.
  const legacyAll = readJson<string[]>(PC_FINISHED_LEGACY(companyId), []);
  const inBooks = legacyAll.length ? await draftIdsInBooks(companyId) : new Set<string>();
  const legacy = legacyAll.filter((id) => inBooks.has(id));
  if (legacy.length !== legacyAll.length) writeJson(PC_FINISHED_LEGACY(companyId), legacy);
  const result = await receiveDraftBatches(
    folder,
    key,
    companyId,
    getOrCreateDeviceId(),
    readJson<SyncState>(PC_INBOX(companyId), { lastApplied: {} }),
    listPcDrafts(companyId),
    [...finished, ...legacy],
    async (drafts, next, skippedNow) => {
      await saveIncomingDrafts(companyId, folder, key, drafts, next);
      if (skippedNow.length) writeJson(PC_SKIPPED(companyId), [...listSkippedBatches(companyId), ...skippedNow]);
    },
  );
  return { added: result.added, skipped: result.skipped, counts: result.counts };
}

/**
 * Save drafts on the PC. A draft already in the books is recorded as posted
 * in the shared state first; the rest become the review list. Runs before
 * any batch is acknowledged, so a failure here means nothing is lost.
 */
async function saveIncomingDrafts(
  companyId: string,
  folder: CloudFolder,
  key: Uint8Array,
  drafts: VoucherDraft[],
  next?: SyncState,
): Promise<void> {
  const cur = await readDraftState(folder, key, companyId);
  const inBooks = await draftIdsInBooks(companyId);
  const now = new Date().toISOString();
  let changed = false;
  for (const d of drafts) {
    if (inBooks.has(d.id) && cur.handled[d.id]?.state !== "posted") {
      cur.handled[d.id] = { state: "posted", at: now };
      changed = true;
    }
  }
  if (changed) await writeDraftState(folder, key, companyId, cur);
  const lastErrors = new Map(listPcDrafts(companyId).map((d) => [d.id, d.lastError] as const));
  const open = drafts.filter((d) => !inBooks.has(d.id));
  // Keep drafts that came over direct sync: a cloud receive must not drop them.
  const direct = listPcDrafts(companyId).filter(
    (d) => d.source === "p2p" && !open.some((o) => o.id === d.id) && !inBooks.has(d.id),
  );
  savePcDrafts(
    companyId,
    [
      ...open.map((d): PcDraft => ({
        ...d,
        interrupted: cur.handled[d.id]?.state === "posting" && !postingNow.has(d.id),
        lastError: lastErrors.get(d.id),
      })),
      ...direct,
    ],
  );
  if (next) writeJson(PC_INBOX(companyId), next);
}

/** This PC's ledgers and items for a company, for matching a phone bill's masters. */
async function loadPcMasterSets(companyId: string): Promise<PcMasterSets> {
  const db = (await getDbInstance()) as {
    cache_ledgers: { where: (k: string) => { equals: (v: string) => { toArray: () => Promise<Array<{ id: string; name: string; is_deleted?: boolean }>> } } };
    cache_items: { where: (k: string) => { equals: (v: string) => { toArray: () => Promise<Array<{ id: string; name: string; is_deleted?: boolean }>> } } };
  };
  const [ledgers, items] = await Promise.all([
    db.cache_ledgers.where("company_id").equals(companyId).toArray(),
    db.cache_items.where("company_id").equals(companyId).toArray(),
  ]);
  return {
    ledgers: ledgers.filter((l) => !l.is_deleted).map((l) => ({ id: l.id, name: l.name })),
    items: items.filter((i) => !i.is_deleted).map((i) => ({ id: i.id, name: i.name })),
  };
}

/**
 * Turn vouchers received over direct sync into drafts the Post list can post.
 * A voucher is postable only when the phone sent its full form (draft_json).
 */
export async function importDirectVouchers(
  companyId: string,
  vouchers: Array<{ draft_id: string; device_id: string; payload: string }>,
): Promise<{ added: number; notPostable: number }> {
  let added = 0;
  let notPostable = 0;
  const existingIds = new Set(listPcDrafts(companyId).map((draft) => draft.id));
  const candidates: PcDraft[] = [];
  let masterSets: PcMasterSets | null = null;
  for (const v of vouchers) {
    if (existingIds.has(v.draft_id)) continue;
    const draft = readDirectDraft(v.payload);
    if (!draft || draft.snap.companyId !== companyId) {
      notPostable++;
      continue;
    }
    existingIds.add(v.draft_id);
    // Match the bill's party and items to this PC's masters, creating any that are missing.
    masterSets ??= await loadPcMasterSets(companyId);
    const snap = await resolveDraftMasters(
      draft.snap,
      draft.snap.masters as DraftMasters | undefined,
      masterSets,
      {
        party: async (p) => {
          const { createLedger } = await import("@/lib/offline/masters");
          const row = await createLedger({ company_id: companyId, name: p.name, type: p.type, gstin: p.gstin, state_code: p.state_code });
          masterSets!.ledgers.push({ id: row.id, name: row.name });
          return row.id;
        },
        item: async (i) => {
          const { createItem } = await import("@/lib/offline/masters");
          const row = await createItem({ company_id: companyId, name: i.name, unit: i.unit, gst_rate: i.gst_rate, hsn_code: i.hsn_code });
          masterSets!.items.push({ id: row.id, name: row.name });
          return row.id;
        },
      },
    );
    candidates.push({
      id: v.draft_id,
      kind: draft.kind,
      companyId,
      createdAt: draft.createdAt,
      senderDeviceId: v.device_id,
      snap,
      source: "p2p",
    });
  }
  if (candidates.length) {
    const posted = await draftIdsInBooks(companyId);
    // Manual and background sync may overlap while the database read is pending.
    const current = listPcDrafts(companyId);
    const present = new Set(current.map((draft) => draft.id));
    const additions = candidates.filter((draft) => !present.has(draft.id) && !posted.has(draft.id));
    added = additions.length;
    if (added) savePcDrafts(companyId, [...current, ...additions]);
  }
  if (added > 0) {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(DRAFTS_CHANGED));
  }
  return { added, notPostable };
}

/** The draft inside a direct-sync payload, or null when it has no full form. */
export function readDirectDraft(payload: string): { kind: DraftKind; createdAt: string; snap: Record<string, unknown> } | null {
  try {
    const outer = JSON.parse(payload) as Record<string, unknown> | null;
    const inner = typeof outer?.draft_json === "string" ? JSON.parse(outer.draft_json) : null;
    const d = inner as Record<string, unknown> | null;
    const snap = d?.snap as Record<string, unknown> | undefined;
    if (!d || (d.kind !== "entry" && d.kind !== "item") || !snap || typeof snap !== "object") return null;
    return {
      kind: d.kind,
      createdAt: typeof d.createdAt === "string" ? d.createdAt : new Date().toISOString(),
      snap,
    };
  } catch {
    return null;
  }
}

// ---------- Batches made under an older key ----------

export interface SkippedBatch {
  sender: string;
  batch: number;
  skippedAt: string;
}

export function listSkippedBatches(companyId: string): SkippedBatch[] {
  return readJson<SkippedBatch[]>(PC_SKIPPED(companyId), []);
}

/**
 * Read skipped batches with a given (older) key. Returns the drafts found and
 * which batches were read, still cannot be read, or are no longer in the folder.
 */
export async function readSkippedWithKey(
  folder: CloudFolder,
  key: Uint8Array,
  companyId: string,
  skipped: SkippedBatch[],
): Promise<{
  drafts: VoucherDraft[];
  read: SkippedBatch[];
  stillUnreadable: SkippedBatch[];
  missing: SkippedBatch[];
}> {
  const drafts: VoucherDraft[] = [];
  const read: SkippedBatch[] = [];
  const stillUnreadable: SkippedBatch[] = [];
  const missing: SkippedBatch[] = [];
  for (const b of skipped) {
    try {
      const entries = await readOutboxBatch(folder, key, companyId, b.sender, b.batch);
      if (entries === null) {
        missing.push(b);
        continue;
      }
      for (const e of entries) {
        if (e.kind !== DRAFT_ENTRY_KIND) continue;
        const d = e.data as VoucherDraft | null;
        if (d && typeof d.id === "string" && d.companyId === companyId) drafts.push(d);
      }
      read.push(b);
    } catch (e) {
      if (e instanceof SyncCryptoError) stillUnreadable.push(b);
      else throw e;
    }
  }
  return { drafts, read, stillUnreadable, missing };
}

/**
 * Read the skipped batches with the recovery copy of the company key that is
 * stored in the cloud folder. The PC's current key is not changed, because the
 * newer batches still need it.
 */
export async function recoverSkippedBatches(
  companyId: string,
): Promise<{ recovered: number; drafts: number; stillUnreadable: number; missing: number }> {
  const { key, folder } = await pcSyncContext(companyId);
  const text = await folder.read(recoveryFileName(companyId));
  if (text === null) throw new Error("No recovery file is in your cloud folder, so the older batches cannot be read.");
  const olderKey = parseRecoveryText(text, companyId);
  const skipped = listSkippedBatches(companyId);
  const res = await readSkippedWithKey(folder, olderKey, companyId, skipped);
  const st = await readDraftState(folder, key, companyId);
  const finished = new Set(
    Object.entries(st.handled)
      .filter(([, v]) => v.state === "posted" || v.state === "discarded")
      .map(([id]) => id),
  );
  const merged = new Map(listPcDrafts(companyId).map((d) => [d.id, d as VoucherDraft] as const));
  for (const d of res.drafts) if (!merged.has(d.id)) merged.set(d.id, d);
  await saveIncomingDrafts(companyId, folder, key, [...merged.values()].filter((d) => !finished.has(d.id)));
  // Batches read or gone leave the list; the rest stay for another try.
  const done = new Set([...res.read, ...res.missing].map((b) => `${b.sender}:${b.batch}`));
  writeJson(
    PC_SKIPPED(companyId),
    skipped.filter((b) => !done.has(`${b.sender}:${b.batch}`)),
  );
  return {
    recovered: res.read.length,
    drafts: res.drafts.length,
    stillUnreadable: res.stillUnreadable.length,
    missing: res.missing.length,
  };
}

/** Drafts whose post was started and never finished. They need a decision. */
export function interruptedCount(companyId: string): number {
  return listPcDrafts(companyId).filter((d) => d.interrupted).length;
}

function setPcDraftError(companyId: string, id: string, message: string): void {
  savePcDrafts(companyId, listPcDrafts(companyId).map((d) => (d.id === id ? { ...d, lastError: message } : d)));
}

function removePcDraft(companyId: string, id: string): void {
  savePcDrafts(companyId, listPcDrafts(companyId).filter((d) => d.id !== id));
}

/**
 * Post a draft to the PC's books. The post is claimed in the shared state
 * before the voucher is saved, so a crash cannot post it twice. If the app
 * stops during a post, the draft is shown as interrupted and is not posted
 * again until the user confirms with force.
 */
export async function postPcDraft(
  companyId: string,
  id: string,
  opts: { force?: boolean } = {},
): Promise<"posted" | "already"> {
  const draft = listPcDrafts(companyId).find((d) => d.id === id);
  if (!draft) throw new Error("This draft is no longer in the list. Check for phone drafts again.");
  if (postingNow.has(id)) throw new Error("This voucher is already being posted.");
  let ctx: Awaited<ReturnType<typeof pcSyncContext>>;
  let st: DraftStateFile;
  try {
    ctx = await pcSyncContext(companyId);
    st = await readDraftState(ctx.folder, ctx.key, companyId);
  } catch {
    throw new Error(CLOUD_UNREACHABLE);
  }
  const plan = planPost(st, id, !!opts.force);
  if (plan === "already") {
    removePcDraft(companyId, id);
    return "already";
  }
  if (plan === "interrupted") {
    throw new Error(
      "This voucher was being posted when the app stopped. Check the books for it first, then use Post anyway.",
    );
  }
  postingNow.add(id);
  try {
    st.handled[id] = { state: "posting", at: new Date().toISOString() };
    try {
      await writeDraftState(ctx.folder, ctx.key, companyId, st);
    } catch {
      throw new Error(CLOUD_UNREACHABLE);
    }
    try {
      // Look in the books first: a voucher from this draft may already exist
      // even though the cloud record does not say so.
      const existing = await voucherForDraft(companyId, id);
      if (existing) {
        st.handled[id] = { state: "posted", at: new Date().toISOString() };
        await writeDraftState(ctx.folder, ctx.key, companyId, st);
        removePcDraft(companyId, id);
        return "already";
      }
      const witnessed = { ...draft.snap, draftId: id };
      if (draft.kind === "entry") await runEntryVoucherCreate(witnessed as unknown as EntryVoucherSnap);
      else await runItemVoucherCreate(witnessed as unknown as ItemVoucherSnap);
    } catch (e) {
      const message = e instanceof Error ? e.message : "The voucher could not be posted.";
      // The voucher was not saved, so release the claim and keep the draft.
      delete st.handled[id];
      try {
        await writeDraftState(ctx.folder, ctx.key, companyId, st);
      } catch {
        // The claim stays and the draft shows as interrupted until checked.
      }
      setPcDraftError(companyId, id, message);
      throw new Error(message);
    }
    // Record the official number so the phone can show it.
    const savedVoucher = await voucherForDraft(companyId, id).catch(() => null);
    const number = savedVoucher?.voucher_number ? String(savedVoucher.voucher_number) : undefined;
    st.handled[id] = { state: "posted", at: new Date().toISOString(), number };
    try {
      await writeDraftState(ctx.folder, ctx.key, companyId, st);
    } catch {
      removePcDraft(companyId, id);
      throw new Error(
        "The voucher was posted, but its record could not be saved to your cloud folder. Check the books before posting again.",
      );
    }
    removePcDraft(companyId, id);
    return "posted";
  } finally {
    postingNow.delete(id);
  }
}

/** Discard a draft without posting it. The record is kept in the cloud, so it does not come back. */
export async function discardPcDraft(companyId: string, id: string): Promise<void> {
  if (postingNow.has(id)) throw new Error("This voucher is being posted. Wait for it to finish.");
  let ctx: Awaited<ReturnType<typeof pcSyncContext>>;
  let st: DraftStateFile;
  try {
    ctx = await pcSyncContext(companyId);
    st = await readDraftState(ctx.folder, ctx.key, companyId);
  } catch {
    throw new Error("Could not reach your cloud folder. The draft stays in the list until you try again.");
  }
  if (st.handled[id]?.state === "posted") {
    removePcDraft(companyId, id);
    return;
  }
  if (st.handled[id]?.state !== "discarded") {
    st.handled[id] = { state: "discarded", at: new Date().toISOString() };
    try {
      await writeDraftState(ctx.folder, ctx.key, companyId, st);
    } catch {
      throw new Error("Could not reach your cloud folder. The draft stays in the list until you try again.");
    }
  }
  removePcDraft(companyId, id);
}
