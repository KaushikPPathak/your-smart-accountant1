// Voucher drafts entered on the phone. A phone never posts a voucher to its
// own books: the entry is kept as a draft, sent to the PC in an encrypted
// batch, and the PC shows it for the user to post or discard. Posting always
// happens on the PC, so the PC stays the authority for posted data.

import type { CloudFolder } from "@/lib/sync/cloud-folder";
import type { KeyStore } from "@/lib/sync/sync-crypto";
import { getOrCreateCompanyKey } from "@/lib/sync/sync-crypto";
import { processInbox, publishBatch, type SyncEntry, type SyncState } from "@/lib/sync/sync-protocol";
import { startFromEarliest } from "@/lib/sync/phone-sync";
import { getOrCreateDeviceId, getSyncProvider, syncFolderFor } from "@/lib/sync/sync-setup";
import { appKeyStore } from "@/lib/sync/app-key-store";
import { phoneKeyStore } from "@/lib/sync/phone-key-store";
import { newId } from "@/lib/utils/sys-utils";
import { runEntryVoucherCreate, runItemVoucherCreate } from "@/lib/offline/voucher-executors";
import type { EntryVoucherSnap, ItemVoucherSnap } from "@/lib/offline/voucher-executors";

export type DraftKind = "entry" | "item";

export interface VoucherDraft {
  id: string;
  kind: DraftKind;
  companyId: string;
  createdAt: string;
  /** The same snapshot the voucher form would post on the PC. */
  snap: Record<string, unknown>;
}

/** Drafts per outbox batch, so one batch stays small. */
export const DRAFTS_PER_BATCH = 100;
export const DRAFT_ENTRY_KIND = "draft.put";

// ---------- pure transport (no storage, testable) ----------

/**
 * Write the drafts to the cloud as outbox batches. Returns the ids sent and
 * the last batch number used, so the caller can keep its counter.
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
    const entries: SyncEntry[] = chunk.map((d) => ({ kind: DRAFT_ENTRY_KIND, data: d }));
    await publishBatch(folder, key, companyId, deviceId, batch, entries);
    const ids = chunk.map((d) => d.id);
    sentIds.push(...ids);
    onBatchSent?.(ids, batch);
  }
  return { sentIds, lastBatch: batch };
}

/**
 * Read new draft batches from the phone. Drafts already known (pending or
 * already handled on the PC) are skipped, so a re-read never duplicates one.
 */
export async function receiveDraftBatches(
  folder: CloudFolder,
  key: Uint8Array,
  companyId: string,
  readerId: string,
  state: SyncState,
  pending: VoucherDraft[],
  handledIds: string[],
): Promise<{ drafts: VoucherDraft[]; added: number; state: SyncState }> {
  const names = await folder.list("outbox-");
  const start = startFromEarliest(names, state, readerId);
  const known = new Set<string>([...handledIds, ...pending.map((d) => d.id)]);
  const byId = new Map(pending.map((d) => [d.id, d] as const));
  let added = 0;
  const next = await processInbox(folder, key, companyId, readerId, start, async (entries) => {
    for (const e of entries) {
      if (e.kind !== DRAFT_ENTRY_KIND) continue;
      const d = e.data as VoucherDraft | null;
      if (!d || typeof d.id !== "string" || d.companyId !== companyId) continue;
      if (known.has(d.id)) continue;
      known.add(d.id);
      byId.set(d.id, d);
      added++;
    }
  });
  return { drafts: [...byId.values()], added, state: next };
}

// ---------- local storage (per device, per company) ----------

const PHONE_DRAFTS = (c: string) => `ym_sync_phone_drafts:${c}`;
const PHONE_BATCH = (c: string) => `ym_sync_phone_out_batch:${c}`;
const PC_INBOX = (c: string) => `ym_sync_pc_inbox:${c}`;
const PC_DRAFTS = (c: string) => `ym_sync_pc_drafts:${c}`;
const PC_HANDLED = (c: string) => `ym_sync_pc_drafts_done:${c}`;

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
  localStorage.setItem(key, JSON.stringify(value));
  window.dispatchEvent(new Event(DRAFTS_CHANGED));
}

/** Fired whenever a draft list changes, so open screens can refresh. */
export const DRAFTS_CHANGED = "ym-drafts-changed";

// Phone

export function listPhoneDrafts(companyId: string): VoucherDraft[] {
  return readJson<VoucherDraft[]>(PHONE_DRAFTS(companyId), []);
}

/** Keep a voucher the phone user entered as a draft. Nothing is posted here. */
export function addPhoneDraft(companyId: string, kind: DraftKind, snap: Record<string, unknown>): VoucherDraft {
  const draft: VoucherDraft = {
    id: newId(),
    kind,
    companyId,
    createdAt: new Date().toISOString(),
    snap: JSON.parse(JSON.stringify(snap)) as Record<string, unknown>,
  };
  writeJson(PHONE_DRAFTS(companyId), [...listPhoneDrafts(companyId), draft]);
  return draft;
}

/**
 * Save a phone voucher as a draft and send it to the PC straight away when
 * possible. If the phone is offline or not paired the draft waits and goes
 * with the next send. Returns true when it was sent now.
 */
export async function saveDraftOnPhone(companyId: string, kind: DraftKind, snap: Record<string, unknown>): Promise<boolean> {
  addPhoneDraft(companyId, kind, snap);
  try {
    await sendPhoneDrafts(companyId);
    return listPhoneDrafts(companyId).length === 0;
  } catch {
    return false;
  }
}

/** Send every waiting draft to the PC. Sent drafts leave the phone. */
export async function sendPhoneDrafts(companyId: string): Promise<number> {
  const drafts = listPhoneDrafts(companyId);
  if (drafts.length === 0) return 0;
  const key = await (await phoneKeyStore()).get(companyId);
  if (!key) throw new Error("This phone is not paired with this company. Pair it from the PC first.");
  const folder = syncFolderFor(getSyncProvider(companyId), await appKeyStore());
  const last = Number(readJson<number>(PHONE_BATCH(companyId), 0));
  const result = await sendDraftBatches(folder, key, companyId, getOrCreateDeviceId(), drafts, last, (sentIds, batch) => {
    writeJson(PHONE_BATCH(companyId), batch);
    const gone = new Set(sentIds);
    writeJson(PHONE_DRAFTS(companyId), listPhoneDrafts(companyId).filter((d) => !gone.has(d.id)));
  });
  return result.sentIds.length;
}

// PC

export function listPcDrafts(companyId: string): VoucherDraft[] {
  return readJson<VoucherDraft[]>(PC_DRAFTS(companyId), []);
}

/** Read new drafts from the phones into the PC's review list. */
export async function receivePhoneDrafts(companyId: string): Promise<number> {
  const store: KeyStore = await appKeyStore();
  const key = await getOrCreateCompanyKey(store, companyId);
  const folder = syncFolderFor(getSyncProvider(companyId), store);
  const result = await receiveDraftBatches(
    folder,
    key,
    companyId,
    getOrCreateDeviceId(),
    readJson<SyncState>(PC_INBOX(companyId), { lastApplied: {} }),
    listPcDrafts(companyId),
    readJson<string[]>(PC_HANDLED(companyId), []),
  );
  writeJson(PC_DRAFTS(companyId), result.drafts);
  writeJson(PC_INBOX(companyId), result.state);
  return result.added;
}

function markHandled(companyId: string, id: string): void {
  const done = readJson<string[]>(PC_HANDLED(companyId), []);
  if (!done.includes(id)) writeJson(PC_HANDLED(companyId), [...done, id]);
  writeJson(PC_DRAFTS(companyId), listPcDrafts(companyId).filter((d) => d.id !== id));
}

/** Post a draft to the PC's books through the normal voucher path. */
export async function postPcDraft(draft: VoucherDraft): Promise<void> {
  if (draft.kind === "entry") {
    await runEntryVoucherCreate(draft.snap as unknown as EntryVoucherSnap);
  } else {
    await runItemVoucherCreate(draft.snap as unknown as ItemVoucherSnap);
  }
  markHandled(draft.companyId, draft.id);
}

/** Drop a draft without posting it. It is not read again from the phone. */
export function discardPcDraft(companyId: string, id: string): void {
  markHandled(companyId, id);
}
