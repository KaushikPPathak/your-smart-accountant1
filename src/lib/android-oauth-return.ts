// Finishes an Android cloud sign-in when the provider sends the user back.
// This runs when the app's JavaScript loads, before the router mounts, so it
// does not depend on any page or route. Each step is recorded so the Settings
// screen can show where a sign-in stopped.

import { PROVIDERS, completeAndroidSignIn, traceAndroidSignIn, readAndroidSignInTrace } from "@/lib/cloud-providers";
import { isAndroidTauri } from "@/lib/native-bridge";
import { appKeyStore } from "@/lib/sync/app-key-store";
import { vaultFromPlain } from "@/lib/sync/onedrive-session";

export { traceAndroidSignIn, readAndroidSignInTrace };

const FLASH_KEY = "ym_oauth_flash";

/** Message to show once after a provider return (read and cleared by Settings). */
export function takeSignInFlash(): string | null {
  try {
    const v = localStorage.getItem(FLASH_KEY);
    if (v) localStorage.removeItem(FLASH_KEY);
    return v;
  } catch {
    return null;
  }
}

/** If this load is a provider return, finish the sign-in and go to Settings. */
export async function finishAndroidReturnIfAny(): Promise<void> {
  if (!isAndroidTauri()) return;
  const hash = window.location.hash;
  if (!hash.includes("oauth-callback")) return;

  traceAndroidSignIn(`returned from provider: ${hash.slice(0, 40)}...`);
  const params = new URLSearchParams(hash.split("?")[1] ?? "");
  try {
    const id = await completeAndroidSignIn(params);
    // Sync checks the encrypted vault, so OneDrive must also be vaulted here.
    if (id === "onedrive") await vaultFromPlain(await appKeyStore());
    traceAndroidSignIn(`connected ${id}`);
    // Settings shows this once, so the user sees the sign-in finished.
    try {
      localStorage.setItem(FLASH_KEY, `${PROVIDERS[id].label} connected`);
    } catch {
      // ignore
    }
  } catch (e) {
    traceAndroidSignIn(`failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  window.location.hash = "#/app/settings";
}
