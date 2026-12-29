// Moves phone drafts without any button press.
// - Phone: a sales bill saved on the phone is sent at once. Anything still waiting
//   (offline at the time) is sent again when the network returns and every minute.
// - PC: every minute, and when the network returns, reads new drafts from the
//   phones for each company whose sync is on.

import { toast } from "sonner";
import { isAndroidTauri } from "@/lib/native-bridge";
import { isPhoneSharingOn } from "@/lib/sync/sync-setup";
import { publishFySnapshot } from "@/lib/sync/fy-snapshot";
import { phoneSyncNow } from "@/lib/phone-pairing";
import { pcListVouchers, pcPublishCompanyIndex, pcPublishVoucherStatus } from "@/lib/pc-pairing";
import { offlineDb } from "@/lib/offline/db";
import {
  DRAFTS_CHANGED,
  listPhoneDrafts,
  receivePhoneDrafts,
  reconcilePhoneDrafts,
  sendPhoneDrafts,
  importDirectVouchers,
  readDirectDraft,
} from "@/lib/sync/phone-drafts";
import { postedVouchersByDraft, type VoucherLike } from "@/lib/sync/draft-books";

export const AUTO_INTERVAL_MS = 60_000;
const PHONE_DRAFTS_PREFIX = "ym_sync_phone_drafts:";
const SYNC_ON_PREFIX = "ym_sync_on:";
const DIRECT_ON_PREFIX = "ym_direct_on:";

/** The company IDs stored under a key prefix, e.g. "ym_sync_on:<companyId>". */
export function idsFromKeys(keys: string[], prefix: string): string[] {
  return keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)).filter(Boolean);
}

function allKeys(): string[] {
  const out: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k) out.push(k);
  }
  return out;
}

let started = false;
let running = false;

/** Stops one step from holding the loop forever. */
const STEP_TIMEOUT_MS = 120_000;
function bounded<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Sync step timed out")), STEP_TIMEOUT_MS);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

function logStepError(step: string, companyId: string, e: unknown): void {
  // Visible in the developer console; the Sync card shows the PC's last check.
  console.warn(`[drafts] ${step} failed for ${companyId}:`, e instanceof Error ? e.message : e);
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    if (isAndroidTauri()) {
      // Send anything queued for direct sync, including drafts saved while the PC was away.
      await bounded(phoneSyncNow()).catch((e) => console.warn("[drafts] direct sync failed:", e));
      for (const companyId of idsFromKeys(allKeys(), PHONE_DRAFTS_PREFIX)) {
        if (listPhoneDrafts(companyId).length === 0) continue;
        await bounded(sendPhoneDrafts(companyId)).catch((e) => logStepError("send", companyId, e));
        await bounded(reconcilePhoneDrafts(companyId)).catch((e) => logStepError("reconcile", companyId, e));
      }
    } else {
      // Companies phones can use: cloud sync on, or shared directly (no cloud folder).
      const companies = [
        ...new Set([...idsFromKeys(allKeys(), SYNC_ON_PREFIX), ...idsFromKeys(allKeys(), DIRECT_ON_PREFIX)]),
      ].filter((c) => isPhoneSharingOn(c));
      // Vouchers sent straight from phones (no cloud folder) go into the same Post list.
      if (companies.length > 0) {
        const direct = await pcListVouchers().catch(() => null);
        if (direct?.ok) {
          for (const companyId of companies) {
            await importDirectVouchers(companyId, direct.vouchers).catch((e) => logStepError("direct", companyId, e));
          }
          // Tell the phones what became of each voucher they sent.
          const lines: string[] = [];
          const byCompany = new Map<string, Map<string, VoucherLike>>();
          let complete = true;
          for (const v of direct.vouchers) {
            const d = readDirectDraft(v.payload);
            if (!d) {
              lines.push(`${v.draft_id}\tno_form\t`);
              continue;
            }
            const company = String(d.snap.companyId);
            let vouchers = byCompany.get(company);
            if (!vouchers) {
              try {
                vouchers = await postedVouchersByDraft(company);
                byCompany.set(company, vouchers);
              } catch (error) {
                logStepError("status", company, error);
                complete = false;
                break;
              }
            }
            const inBooks = vouchers.get(v.draft_id);
            lines.push(
              inBooks
                ? `${v.draft_id}\tposted\t${String(inBooks.voucher_number ?? "").replace(/[\t\n\r]/g, " ")}`
                : `${v.draft_id}\tready\t`,
            );
          }
          if (complete) await pcPublishVoucherStatus(lines.join("\n")).catch((e) => console.warn("[drafts] status not saved:", e));
        }
      }
      // The companies phones can add after pairing: the same ones whose snapshot is published.
      const index: string[] = [];
      for (const companyId of companies) {
        const name = (await offlineDb.companies.get(companyId).catch(() => undefined))?.name ?? "Company";
        index.push(`${companyId}\t${name.replace(/[\t\n\r]/g, " ")}`);
      }
      await pcPublishCompanyIndex(index.join("\n")).catch((e) => console.warn("[drafts] company list not saved:", e));
      for (const companyId of companies) {
        const r = await bounded(receivePhoneDrafts(companyId)).catch((e) => {
          logStepError("receive", companyId, e);
          return null;
        });
        if (r && r.added > 0) {
          toast.success(`${r.added} new voucher${r.added === 1 ? "" : "s"} from the phone to review.`);
        }
        // Keep the FY file current for phones that pull it.
        await bounded(publishFySnapshot(companyId)).catch((e) => logStepError("publish", companyId, e));
      }
    }
  } finally {
    running = false;
    window.dispatchEvent(new Event(DRAFTS_CHANGED));
  }
}

/** Start the automatic loop once for the app. Safe to call again. */
export function startDraftAutoSync(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  void tick();
  window.setInterval(() => void tick(), AUTO_INTERVAL_MS);
  window.addEventListener("online", () => void tick());
}
