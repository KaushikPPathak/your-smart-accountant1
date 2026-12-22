// The phone app's side of direct pairing. Same reply shape as the PC app, so the
// status helpers in pc-pairing.ts apply here too.

import type { PcPairReply } from "@/lib/pc-pairing";

export async function phonePairStart(pcAddress: string): Promise<PcPairReply> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PcPairReply>("phone_pair_start", { pcAddress });
}

export async function phonePairStatus(): Promise<PcPairReply> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PcPairReply>("phone_pair_status");
}

export async function phonePairDecide(accept: boolean): Promise<PcPairReply> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PcPairReply>("phone_pair_decide", { accept });
}

export async function phonePairCancel(): Promise<PcPairReply> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PcPairReply>("phone_pair_cancel");
}

/** Shown when the pairing code is not usable. */
export function describeAddressProblem(code?: string): string {
  return code === "BAD_TICKET" ? "That code is not valid. Copy the code shown on the PC again." : "";
}

/** Result of queueing a voucher or syncing with the PC. */
export interface PhoneSyncStatus {
  ok: boolean;
  sent: number;
  pending: number;
  stopped?: string | null;
  error?: string | null;
}

export async function phoneQueueVoucher(
  msgId: string,
  payload: Record<string, string | number | boolean>,
): Promise<PhoneSyncStatus> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PhoneSyncStatus>("phone_queue_voucher", { msgId, payload });
}

export async function phoneSyncNow(): Promise<PhoneSyncStatus> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PhoneSyncStatus>("phone_sync_now");
}

export interface PhonePullStatus {
  ok: boolean;
  /** Size of the saved PC data, in bytes (0 when unchanged). */
  bytes: number;
  /** True when the PC has nothing newer than the version the phone sent. */
  unchanged?: boolean;
  /** Version of the file now saved on the phone. */
  version?: string | null;
  error?: string | null;
}

/** Ask the PC for its FY data and save it on the phone. */
export interface PhoneVoucherStatus {
  draft_id: string;
  /** ready, posted, no_form or unknown */
  state: string;
  /** The voucher number when posted. */
  detail: string;
}

/** What the PC has done with the vouchers this phone sent. */
export async function phoneVoucherStatus(draftIds: string[]): Promise<{ ok: boolean; statuses: PhoneVoucherStatus[]; error?: string | null }> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke("phone_voucher_status", { draftIds });
}

export interface PcCompany {
  id: string;
  name: string;
}

/** The companies the paired PC shares. */
export async function phoneListPcCompanies(): Promise<{ ok: boolean; companies: PcCompany[]; error?: string | null }> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke("phone_list_pc_companies");
}

/** Plain words for a voucher's status on the phone. */
export function describeVoucherState(state: string, detail: string): string {
  switch (state) {
    case "ready":
      return "Received by the PC. Ready to post on the PC.";
    case "posted":
      return detail ? `Posted on the PC as ${detail}.` : "Posted on the PC.";
    case "no_form":
      return "Received by the PC, but it cannot be posted: no voucher form.";
    case "unknown":
      return "Not yet seen by the PC. Open the PC app and press Sync now.";
    default:
      return "Status not known.";
  }
}

/** The phone's model name, as the PC shows it (for example LG-K41S). */
export function phoneDeviceLabel(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const m = /Android[^;]*;\s*([^;)]+?)(?:\s+Build\/|\))/.exec(ua);
  const name = m?.[1]?.trim();
  return name ? name.slice(0, 40) : "Android phone";
}

export async function phonePullFy(companyId: string, have?: string | null): Promise<PhonePullStatus> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PhonePullStatus>("phone_pull_fy", {
    companyId,
    deviceLabel: phoneDeviceLabel(),
    have: have ?? null,
  });
}

export interface PhoneFySnapshotReply {
  ok: boolean;
  json?: string | null;
  error?: string | null;
}

/** The PC data saved on this phone, as JSON text, or null when none. */
export async function phoneFySnapshot(companyId: string): Promise<PhoneFySnapshotReply> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PhoneFySnapshotReply>("phone_fy_snapshot", { companyId });
}

/** Shown when a sync or queue step fails. */
export function describeSyncProblem(code?: string | null): string {
  switch (code) {
    case "NOT_PAIRED":
      return "Pair with your PC first.";
    case "NETWORK_UNAVAILABLE":
      return "This phone has no network connection for sync.";
    case "NO_COMPANY":
      return "Choose a company first.";
    case "BAD_COMPANY":
      return "This company cannot be synced. Check the company on the PC.";
    case "NO_SNAPSHOT":
      return "The PC has no data ready yet. Open the Smart Accountant app on the PC and try again.";
    case "VERSION_MISMATCH":
      return "The PC sent data that did not match its checksum. Nothing was saved. Try again.";
    case "SNAPSHOT_MISSING":
      return "The PC is preparing this company's data again. Try again in a few minutes.";
    case "TOO_LARGE":
      return "The PC data is too large to send in one go.";
    case "SAVE_FAILED":
      return "The PC data could not be saved on this phone.";
    case "OUTBOX_DAMAGED":
    case "OUTBOX_WRITE_FAILED":
      return "The phone's outgoing queue could not be read or saved.";
    case "NOT_A_WHOLE_NUMBER":
    case "UNSUPPORTED_VALUE":
      return "The voucher has a value the sync cannot send.";
    default:
      return "Sync did not complete. The data is kept and will be sent later.";
  }
}
