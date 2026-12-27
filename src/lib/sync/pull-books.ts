// Phone side: fetch one company's books from the PC.
//
// Two files per company, the open year first. The open-year file is small, so the phone
// can show this year quickly. The full file (every year) is fetched only when the PC has
// changed it since the phone's last pull. A phone that already has the current version
// downloads nothing.

import { applyPcBooksToCache } from "@/lib/sync/pc-books-cache";
import { phoneFySnapshot, phonePullFy } from "@/lib/phone-pairing";
import { saveBooksCopy } from "@/lib/sync/phone-copy";

// v2: builds before this one wrote the version before the apply, so their saved versions are
// not trusted. The new key makes each phone download its books once more.
const versionKey = (key: string) => `ym_pc_version2:${key}`;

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

  // Apply one saved file to the cache, then record its version. The version is written only
  // when the cache really took the books. If the apply was skipped (the phone keeps its cloud
  // data aside) or failed, the next pull downloads the file again.
  const applyFile = async (
    key: string,
    version: string | null | undefined,
    scope: "full" | "open",
  ): Promise<{ applied: boolean; json: string | null }> => {
    const saved = await phoneFySnapshot(key);
    if (!saved.ok || !saved.json) return { applied: false, json: null };
    const r = await applyPcBooksToCache(companyId, saved.json, scope);
    if (r.applied && version) writeVersion(key, version);
    keptCloud ||= !r.applied;
    return { applied: r.applied, json: saved.json };
  };

  // 1. The open year. Only this year's vouchers are replaced; earlier years stay readable.
  const open = await phonePullFy(openKey, readVersion(openKey));
  if (!open.ok) return { ok: false, changed: false, error: open.error ?? "NETWORK_UNAVAILABLE" };
  if (!open.unchanged) openApplied = (await applyFile(openKey, open.version, "open")).applied;

  // 2. Every year, only if the PC's full file changed. An up-to-date phone reads no file here.
  const full = await phonePullFy(companyId, readVersion(companyId));
  if (!full.ok) return { ok: false, changed: openApplied, error: full.error ?? "NETWORK_UNAVAILABLE" };
  let fullJson: string | null = null;
  if (!full.unchanged) {
    const f = await applyFile(companyId, full.version, "full");
    fullApplied = f.applied;
    fullJson = f.json;
  }

  // Keep a copy in Downloads whenever the full books changed, so an uninstall does not lose them.
  // A failed copy never fails the sync.
  let copiedTo: string | undefined;
  let copyError: string | undefined;
  if (fullApplied) {
    // Reuses the file already read for the apply, so the full snapshot is not read twice.
    let name = "Company";
    try {
      const parsed = fullJson ? (JSON.parse(fullJson) as { company?: { name?: unknown } }) : null;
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
