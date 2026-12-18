// The PC app's side of direct phone pairing. Each call goes to the Rust command,
// which forwards it to the sync program over its local pipe. Pure helpers here
// are tested without a PC.

export type PcPairState = "idle" | "waiting" | "show_code" | "deciding" | "paired" | "failed";

export interface PcPairReply {
  ok: boolean;
  state?: PcPairState;
  words?: string[];
  pair_port?: number;
  ticket?: string;
  device_id?: string;
  reason?: string;
  error?: string;
}

type Command = "pc_pair_start" | "pc_pair_status" | "pc_pair_cancel";

export async function pcPair(cmd: Command): Promise<PcPairReply> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PcPairReply>(cmd);
}

export async function pcPairDecide(accept: boolean): Promise<PcPairReply> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PcPairReply>("pc_pair_decide", { accept });
}

/** Whether the owner's decision buttons should be shown. */
export function needsDecision(reply: PcPairReply): boolean {
  return reply.state === "show_code" && Array.isArray(reply.words) && reply.words.length === 6;
}

/** Whether the screen should keep checking the status. */
export function isInProgress(reply: PcPairReply | null): boolean {
  return reply?.state === "waiting" || reply?.state === "show_code" || reply?.state === "deciding";
}

/** Plain-language text for an error code or a failure reason. */
export function describePairProblem(code?: string): string {
  switch (code) {
    case "SYNC_NOT_RUNNING":
      return "The sync service on this PC is not running. Start it, then try again.";
    case "ALREADY_PAIRING":
      return "A pairing is already in progress.";
    case "LISTEN_FAILED":
      return "Could not open the pairing port. Check that the firewall allows it.";
    case "REJECTED":
      return "The codes did not match, so pairing was stopped.";
    case "TIMEOUT":
      return "No confirmation was given in time. Start pairing again.";
    case "NOT_AVAILABLE":
      return "Direct pairing is only available on the PC app.";
    case undefined:
      return "";
    default:
      return `Pairing did not complete (${code}).`;
  }
}

/** One voucher received from a phone over direct sync. */
export interface PcVoucher {
  draft_id: string;
  device_id: string;
  state: string;
  summary: string;
  /** The full voucher as JSON text, or "null". */
  payload: string;
}

export interface PcVouchersReply {
  ok: boolean;
  vouchers: PcVoucher[];
  error?: string | null;
}

export interface PcFetchRow {
  at: number;
  device_id: string;
  company_id: string;
  device_name: string;
}

export interface PcFetchLogReply {
  ok: boolean;
  rows: PcFetchRow[];
  error?: string | null;
}

/** Save the status of each direct voucher for phones to read. */
/** Save the companies the PC shares (one `id<TAB>name` line each) for phones to list. */
export async function pcPublishCompanyIndex(text: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  const r = await invoke<{ ok: boolean; error?: string | null }>("pc_publish_company_index", { text });
  if (!r.ok) throw new Error(r.error ?? "SAVE_FAILED");
}

export async function pcPublishVoucherStatus(text: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  const r = await invoke<{ ok: boolean; error?: string | null }>("pc_publish_voucher_status", { text });
  if (!r.ok) throw new Error(r.error ?? "SAVE_FAILED");
}

/** Phones that fetched books from this PC, newest first. */
export async function pcFetchLog(): Promise<PcFetchLogReply> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PcFetchLogReply>("pc_fetch_log");
}

export async function pcListVouchers(): Promise<PcVouchersReply> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PcVouchersReply>("pc_list_vouchers");
}

/** Shown when the vouchers from phones cannot be read. */
export function describeVoucherProblem(code?: string | null): string {
  if (code === "SYNC_NOT_RUNNING") return "The sync service on this PC is not running, so phone vouchers cannot be read.";
  if (code === "NOT_AVAILABLE") return "Phone vouchers can only be read in the desktop app.";
  return "Vouchers from phones could not be read.";
}
