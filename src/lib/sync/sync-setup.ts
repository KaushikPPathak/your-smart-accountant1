// Turning sync on and pairing a phone. Logic only; the screen calls these.

import { createOneDriveFolder, type CloudFolder } from "@/lib/sync/cloud-folder";
import { generateDeviceId, createPairingOffer, type PairingOffer } from "@/lib/sync/pairing";
import { ensureRecoveryCopy } from "@/lib/sync/recovery-key";
import type { KeyStore } from "@/lib/sync/sync-crypto";
import { getOrCreateCompanyKey } from "@/lib/sync/sync-crypto";
import { oneDriveTokenProvider } from "@/lib/sync/onedrive-session";
import { appFetch } from "@/lib/http-client";
import { createDropboxFolder, createGoogleDriveFolder } from "@/lib/sync/dropbox-google-folders";
import { getFreshAccessToken } from "@/lib/cloud-providers";
import { dexieBookReader } from "@/lib/sync/dexie-book-reader";
import { forgetPublishedRows, loadPublishState, publishChanges, savePublishState, type PublishResult } from "@/lib/sync/pc-publisher";

const DEVICE_KEY = "ym_sync_device_id";

/** This PC's device id. Created once and kept in local storage. */
export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_KEY);
    if (existing && /^[a-z0-9]{6,32}$/.test(existing)) return existing;
    const fresh = generateDeviceId();
    localStorage.setItem(DEVICE_KEY, fresh);
    return fresh;
  } catch {
    return generateDeviceId();
  }
}

/** The OneDrive folder for sync, using the encrypted token vault. */
export function oneDriveSyncFolder(store: KeyStore): CloudFolder {
  return createOneDriveFolder(oneDriveTokenProvider(store), appFetch);
}

/**
 * Turn sync on for a company: makes sure the company key exists and that its
 * recovery copy is saved in the cloud folder.
 */
export async function turnOnSync(
  folder: CloudFolder,
  store: KeyStore,
  companyId: string,
): Promise<{ recoveryCreated: boolean }> {
  const res = await ensureRecoveryCopy(folder, store, companyId);
  return { recoveryCreated: res.created };
}

/** Create a pairing offer for a phone (QR text and PIN, valid for five minutes). */
export async function startPhonePairing(
  store: KeyStore,
  companyId: string,
  now?: number,
  companyName?: string,
): Promise<PairingOffer & { pcDeviceId: string }> {
  const companyKey = await getOrCreateCompanyKey(store, companyId);
  const pcDeviceId = getOrCreateDeviceId();
  // The phone starts after the batches that exist now, so older files (made
  // with an earlier key) are skipped. Every row is sent again on the next Sync
  // now, so the phone still receives the full set of books.
  const { batch } = forgetPublishedRows(companyId);
  const offer = await createPairingOffer({
    companyId,
    companyKey,
    pcDeviceId,
    now,
    provider: getSyncProvider(companyId),
    companyName,
    startAfter: batch,
  });
  return { ...offer, pcDeviceId };
}

// ---------- Sync on / Sync now (PC) ----------

const syncOnKey = (companyId: string) => `ym_sync_on:${companyId}`;

/** Whether sync was turned on for this company on this PC. */
export function isSyncOn(companyId: string): boolean {
  try {
    return localStorage.getItem(syncOnKey(companyId)) === "1";
  } catch {
    return false;
  }
}

const directShareKey = (companyId: string) => `ym_direct_on:${companyId}`;

/**
 * Share this company with phones over the direct network connection only. No cloud folder is
 * used, and the company's books stay in the local AccountingSync folder.
 */
export function isDirectShareOn(companyId: string): boolean {
  try {
    return localStorage.getItem(directShareKey(companyId)) === "1";
  } catch {
    return false;
  }
}

export function setDirectShareOn(companyId: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(directShareKey(companyId), "1");
    else localStorage.removeItem(directShareKey(companyId));
  } catch {
    // Ignore: the user can turn sharing on again.
  }
}

/** Whether phones can see this company: either the cloud sync or the direct share is on. */
export function isPhoneSharingOn(companyId: string): boolean {
  return isSyncOn(companyId) || isDirectShareOn(companyId);
}

export function setSyncOn(companyId: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(syncOnKey(companyId), "1");
    else localStorage.removeItem(syncOnKey(companyId));
  } catch {
    // Ignore: the user can turn sync on again.
  }
}

/**
 * Publish this company's changes to the phone through OneDrive.
 * Requires sync to be turned on for the company first.
 */
export async function syncNowPc(store: KeyStore, companyId: string): Promise<PublishResult> {
  if (!isSyncOn(companyId)) throw new Error("Turn on sync for this company first.");
  const folder = syncFolderFor(getSyncProvider(companyId), store);
  const key = await getOrCreateCompanyKey(store, companyId);
  return publishChanges({
    folder,
    key,
    companyId,
    deviceId: getOrCreateDeviceId(),
    reader: dexieBookReader,
    state: loadPublishState(companyId),
  });
}

// ---------- Which cloud holds the sync files ----------

export type SyncProvider = "onedrive" | "dropbox" | "gdrive";
export const SYNC_PROVIDERS: SyncProvider[] = ["onedrive", "dropbox", "gdrive"];
export const SYNC_PROVIDER_LABEL: Record<SyncProvider, string> = {
  onedrive: "OneDrive",
  dropbox: "Dropbox",
  gdrive: "Google Drive",
};

const providerKey = (companyId: string) => `ym_sync_provider:${companyId}`;

/** The cloud used for this company's sync. Defaults to OneDrive. */
export function getSyncProvider(companyId: string): SyncProvider {
  try {
    const v = localStorage.getItem(providerKey(companyId));
    if (v === "onedrive" || v === "dropbox" || v === "gdrive") return v;
  } catch {
    // fall through
  }
  return "onedrive";
}

/** Choose the cloud for a company. Locked once sync is on, so the data never splits. */
export function setSyncProvider(companyId: string, p: SyncProvider): void {
  if (isSyncOn(companyId)) throw new Error("Sync is already on. Its cloud cannot be changed.");
  try {
    localStorage.setItem(providerKey(companyId), p);
  } catch {
    // ignore
  }
}

/** The sync folder for a given cloud. Tokens come from the provider's own storage. */
export function syncFolderFor(p: SyncProvider, store: KeyStore): CloudFolder {
  if (p === "onedrive") return oneDriveSyncFolder(store);
  if (p === "dropbox") return createDropboxFolder(() => getFreshAccessToken("dropbox"), appFetch);
  return createGoogleDriveFolder(() => getFreshAccessToken("gdrive"), appFetch);
}

/**
 * Turn sync off for a company so its cloud can be changed. Nothing is deleted
 * from the old cloud. The next sync on the new cloud sends the full set of
 * records again, because the previous send record is cleared. The phone must
 * sign in to the new cloud and pair again.
 */
export function turnOffSync(companyId: string): void {
  setSyncOn(companyId, false);
  const prev = loadPublishState(companyId);
  savePublishState(companyId, { batch: prev.batch, digests: {} });
}
