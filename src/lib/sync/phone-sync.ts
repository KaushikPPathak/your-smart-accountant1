import { forgetVoucherPrefsCache } from "@/lib/voucher-prefs";
// Phone side of book sync. Reads the paired company's batches from the cloud
// the PC chose, and writes the received book rows into this phone's local
// database. Phone entries (drafts) are not sent yet; that comes next.

import { db } from "@/lib/offline/db";
import { CACHE_TABLE } from "@/lib/sync/dexie-book-reader";
import { applyBookEntries, type BookRow, type BookTable, type BookWriter } from "@/lib/sync/book-packets";
import { appKeyStore } from "@/lib/sync/app-key-store";
import { phoneKeyStore } from "@/lib/sync/phone-key-store";
import { processInbox, parseOutboxName, type SyncState } from "@/lib/sync/sync-protocol";
import { SyncCryptoError } from "@/lib/sync/sync-crypto";
import { getOrCreateDeviceId, getSyncProvider, syncFolderFor } from "@/lib/sync/sync-setup";

const stateKey = (companyId: string) => `ym_sync_phone_state:${companyId}`;

function loadPhoneState(companyId: string): SyncState {
  try {
    const raw = localStorage.getItem(stateKey(companyId));
    if (raw) return JSON.parse(raw) as SyncState;
  } catch {
    // fall through
  }
  return { lastApplied: {} };
}

function savePhoneState(companyId: string, state: SyncState): void {
  try {
    localStorage.setItem(stateKey(companyId), JSON.stringify(state));
  } catch {
    // The next run re-reads these batches; applying them twice is harmless.
  }
}

/** Writes received rows into the phone's local tables. */
export const phoneBookWriter: BookWriter = {
  async put(table: BookTable, rows: BookRow[]) {
    if (table === "voucher_prefs") {
      for (const row of rows) {
        const companyId = String(row.company_id ?? "");
        if (!companyId) continue;
        await db.meta.put({ key: `voucher_prefs:${companyId}`, value: row.value, updated_at: new Date().toISOString() });
        forgetVoucherPrefsCache(companyId);
      }
      return;
    }
    await db.table(CACHE_TABLE[table]).bulkPut(rows);
  },
  async remove(table: BookTable, ids: string[]) {
    // Numbering rules are never deleted; the PC always holds the current rule.
    if (table === "voucher_prefs") return;
    await db.table(CACHE_TABLE[table]).bulkDelete(ids);
  },
};

/**
 * A phone that has never applied anything from a sender starts at the
 * earliest batch in the cloud. Without this, a phone paired after the PC
 * moved to a new cloud (where batch numbers continue) would wait forever
 * for batch 1.
 */
export function startFromEarliest(names: string[], state: SyncState, readerId: string): SyncState {
  const lowest = new Map<string, number>();
  for (const n of names) {
    const p = parseOutboxName(n);
    if (!p || p.deviceId === readerId) continue;
    const cur = lowest.get(p.deviceId);
    if (cur === undefined || p.batch < cur) lowest.set(p.deviceId, p.batch);
  }
  const lastApplied = { ...state.lastApplied };
  for (const [sender, first] of lowest) {
    if (lastApplied[sender] === undefined) lastApplied[sender] = first - 1;
  }
  return { lastApplied };
}

export interface PhoneSyncResult {
  entriesReceived: number;
  provider: string;
}

/** Read and apply everything new from the cloud for one paired company. */
export async function syncNowPhone(companyId: string): Promise<PhoneSyncResult> {
  const key = await (await phoneKeyStore()).get(companyId);
  if (!key) throw new Error("This phone is not paired with this company. Pair it from the PC first.");

  const provider = getSyncProvider(companyId);
  const folder = syncFolderFor(provider, await appKeyStore());
  const readerId = getOrCreateDeviceId();

  const names = await folder.list("outbox-");
  const start = startFromEarliest(names, loadPhoneState(companyId), readerId);

  let received = 0;
  let next: SyncState;
  try {
    next = await processInbox(folder, key, companyId, readerId, start, async (entries) => {
      received += await applyBookEntries(entries, phoneBookWriter, companyId);
    });
  } catch (e) {
    if (e instanceof SyncCryptoError) {
      throw new Error(
        "Some files in your cloud folder were made with a different key (from an earlier sync). " +
          "On the PC, turn sync off and on again, then pair this phone again.",
      );
    }
    throw e;
  }
  savePhoneState(companyId, next);
  // New ledgers and items are in the local tables now. Tell the open screens to
  // reload their lists; otherwise sales and purchase forms keep the old, empty list.
  if (received > 0 && typeof window !== "undefined") {
    window.dispatchEvent(new Event("ym:local-data-restored"));
  }
  return { entriesReceived: received, provider };
}

/**
 * Called when the phone pairs. Batches from this PC up to `startAfter` are
 * skipped, so files made with an earlier key are never read.
 */
export function startPhoneReadingAfter(companyId: string, pcDeviceId: string, startAfter: number): void {
  savePhoneState(companyId, { lastApplied: { [pcDeviceId]: startAfter } });
}
