// The key store for the platform this app is running on: the Android Keystore
// plugin on the phone, the Windows keychain on the PC.

import { isAndroidTauri } from "@/lib/native-bridge";
import { defaultKeychainKeyStore } from "@/lib/sync/keychain-store";
import { phoneKeyStore } from "@/lib/sync/phone-key-store";
import type { KeyStore } from "@/lib/sync/sync-crypto";

export async function appKeyStore(): Promise<KeyStore> {
  return isAndroidTauri() ? phoneKeyStore() : defaultKeychainKeyStore();
}
