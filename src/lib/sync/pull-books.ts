// Phone side: fetch one company's books from the PC.
//
// Two files per company, the open year first. The open-year file is small, so the phone
// can show this year quickly. The full file (every year) is fetched only when the PC has
// changed it since the phone's last pull. A phone that already has the current version
// downloads nothing.

import { applyPcBooksToCache } from "@/lib/sync/pc-books-cache";
import { phoneFySnapshot, phonePullFy } from "@/lib/phone-pairing";
import { saveBooksCopy } from "@/lib/sync/phone-copy";

const versionKey = (key: string) => `ym_pc_version:${key}`;

function readVersion(key: string): string | null {
  try {
    return localStorage.getItem(versionKey(key));
  } catch {
    return null;
  }
}

function writeVersion(key: string, version: string): void {
  try {
    localStorage.setItem(versionKey(key), version);
  } catch {
    /* without a saved version the next pull downloads the file again */
  }
}

export interface PullBooksResult {
  ok: boolean;
  /** True when the phone's books for this company were updated. */
  changed: boolean;
  /** Set when the copy in Downloads was written; `copyError` when it could not be. */
  copiedTo?: string;
  copyError?: string;
  /** True when the phone already holds cloud data for this company, so PC data was kept aside. */
  keptCloud?: boolean;
  error?: string | null;
}

export async function pullBooks(companyId: string): Promise<PullBooksResult> {
  const openKey = `${companyId}-current`;
  let openApplied = false;
  let fullApplied = false;
  let keptCloud = false;

  // 1. The open year.
  const open = await phonePullFy(openKey, readVersion(openKey));
  if (!open.ok) return { ok: false, changed: false, error: open.error ?? "NETWORK_UNAVAILABLE" };
  if (!open.unchanged) {
    if (open.version) writeVersion(openKey, open.version);
    const saved = await phoneFySnapshot(openKey);
    if (saved.ok && saved.json) {
      const r = await applyPcBooksToCache(companyId, saved.json);
      openApplied = r.applied;
      keptCloud ||= !r.applied;
    }
  }

  // 2. Every year, only if the PC's full file changed.
  const full = await phonePullFy(companyId, readVersion(companyId));
  if (!full.ok) return { ok: false, changed: openApplied, error: full.error ?? "NETWORK_UNAVAILABLE" };
  if (!full.unchanged) {
    if (full.version) writeVersion(companyId, full.version);
    const saved = await phoneFySnapshot(companyId);
    if (saved.ok && saved.json) {
      const r = await applyPcBooksToCache(companyId, saved.json);
      fullApplied = r.applied;
      keptCloud ||= !r.applied;
    }
  } else if (openApplied) {
    // The open year replaced the cache with this year only; put the full books back.
    const saved = await phoneFySnapshot(companyId);
    if (saved.ok && saved.json) await applyPcBooksToCache(companyId, saved.json);
  }

  // Keep a copy in Downloads whenever the full books changed, so an uninstall does not lose them.
  // A failed copy never fails the sync.
  let copiedTo: string | undefined;
  let copyError: string | undefined;
  if (fullApplied) {
    const saved = await phoneFySnapshot(companyId).catch(() => null);
    let name = "Company";
    try {
      const parsed = saved?.json ? (JSON.parse(saved.json) as { company?: { name?: unknown } }) : null;
      if (typeof parsed?.company?.name === "string") name = parsed.company.name;
    } catch {
      /* keep the default name */
    }
    const copy: { ok: boolean; displayPath?: string; error?: string } = await saveBooksCopy(companyId, name).catch(
      (e: unknown) => ({ ok: false, error: String(e) }),
    );
    if (copy.ok) copiedTo = copy.displayPath;
    else copyError = copy.error ?? "SAVE_FAILED";
  }

  return { ok: true, changed: openApplied || fullApplied, keptCloud, copiedTo, copyError };
}
