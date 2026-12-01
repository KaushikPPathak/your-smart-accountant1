// KeyStore for the Android app. Keys are kept by the secure-key plugin, which
// wraps them with a hardware-backed Android Keystore key.
//
// The plugin answers a read with an object, { value: "<base64>" | null }. The
// desktop keychain answers with the string itself. Both shapes are accepted.

import { createKeychainKeyStore } from "@/lib/sync/keychain-store";
import type { KeyStore } from "@/lib/sync/sync-crypto";

const COMMANDS: Record<string, string> = {
  sync_key_get: "plugin:secure-key|get_key",
  sync_key_set: "plugin:secure-key|set_key",
  sync_key_delete: "plugin:secure-key|delete_key",
};

/** Turns a plugin reply into the plain key string (or null when no key is stored). */
export function keyFromPluginReply(reply: unknown): string | null {
  if (reply === null || reply === undefined) return null;
  if (typeof reply === "string") return reply === "" ? null : reply;
  if (typeof reply === "object" && "value" in reply) {
    const v = (reply as { value: unknown }).value;
    return typeof v === "string" && v !== "" ? v : null;
  }
  return null;
}

export async function phoneKeyStore(): Promise<KeyStore> {
  const { invoke } = await import("@tauri-apps/api/core");
  return createKeychainKeyStore(async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const target = COMMANDS[cmd];
    if (!target) throw new Error(`Unknown key command ${cmd}`);
    const reply: unknown = await invoke(target, args);
    return (cmd === "sync_key_get" ? keyFromPluginReply(reply) : reply) as T;
  });
}
