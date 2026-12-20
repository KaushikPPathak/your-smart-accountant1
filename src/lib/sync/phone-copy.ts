// Phone side: a copy of each company's books in the phone's Downloads folder, so the books
// survive an uninstall (Android deletes the app's own data on uninstall, not Downloads).
//
// The copy goes straight into Downloads (no sub-folder) through MediaStore, which needs no
// storage permission on Android 10 and newer. To restore after a reinstall, the user picks
// the file with the system file chooser, which also needs no permission.

import { appDataDir, join } from "@tauri-apps/api/path";
import { isAndroidTauri, saveToDownloadsAndroid } from "@/lib/native-bridge";

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The phone's saved books file for a company (same name the Rust side uses). */
export function phoneSnapshotFileName(companyId: string): string | null {
  return SAFE_ID.test(companyId) ? `fy-snapshot-${companyId}.json` : null;
}

/** The name of the copy in Downloads: readable, and the same every time for one company. */
export function downloadsCopyName(companyName: string): string {
  const clean = companyName.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() || "Company";
  return `Smart Accountant - ${clean}.json`;
}

/** Copy the phone's saved books for this company into Downloads. */
export async function saveBooksCopy(companyId: string, companyName: string): Promise<{ ok: boolean; displayPath?: string; error?: string }> {
  if (!isAndroidTauri()) return { ok: false, error: "Needs the Android app." };
  const file = phoneSnapshotFileName(companyId);
  if (!file) return { ok: false, error: "BAD_COMPANY" };
  const path = await join(await appDataDir(), "phone-sync", file);
  return saveToDownloadsAndroid({
    filePath: path,
    fileName: downloadsCopyName(companyName),
    mime: "application/json",
    folder: "",
    overwrite: true,
  });
}

/**
 * Put a Downloads copy back on the phone after a reinstall: the books are saved where the
 * phone keeps its own copy, so the next sync compares against them.
 */
export async function restoreBooksFromText(text: string): Promise<{ ok: boolean; companyId?: string; companyName?: string; error?: string }> {
  let parsed: { company?: { id?: unknown; name?: unknown }; ledgers?: unknown; vouchers?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "This file is not a Smart Accountant books copy." };
  }
  const id = typeof parsed.company?.id === "string" ? parsed.company.id : "";
  const name = typeof parsed.company?.name === "string" ? parsed.company.name : "Company";
  const file = phoneSnapshotFileName(id);
  if (!file || !Array.isArray(parsed.ledgers) || !Array.isArray(parsed.vouchers)) {
    return { ok: false, error: "This file is not a Smart Accountant books copy." };
  }
  const { mkdir, writeTextFile } = await import("@tauri-apps/plugin-fs");
  const dir = await join(await appDataDir(), "phone-sync");
  await mkdir(dir, { recursive: true });
  await writeTextFile(await join(dir, file), text);
  return { ok: true, companyId: id, companyName: name };
}
