// Checks at launch that the phone's pairing key is protected by the Android Keystore.
// Problems go to the local Diagnostics log. Only the app's own messages are recorded,
// never key material.
import { isAndroidRuntime } from "@/lib/native-bridge";
import { recordFailure } from "@/lib/crash-log";

export interface PhoneIdentityStatus {
  protected: boolean;
  note: string | null;
}

export async function checkPhoneIdentityProtection(): Promise<PhoneIdentityStatus | null> {
  if (!isAndroidRuntime()) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const status = await invoke<PhoneIdentityStatus>("phone_identity_status");
    if (!status.protected || status.note) {
      recordFailure("phone-identity", new Error(status.note ?? "Phone key is not protected"), {
        protected: status.protected,
      });
    }
    return status;
  } catch (err) {
    recordFailure("phone-identity", err);
    return null;
  }
}
