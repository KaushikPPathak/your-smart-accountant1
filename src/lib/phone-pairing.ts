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

/** Shown when the PC address is not usable. */
export function describeAddressProblem(code?: string): string {
  return code === "BAD_ADDRESS" ? "Enter the PC's address, for example 192.168.1.20." : "";
}
