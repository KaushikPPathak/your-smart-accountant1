import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { getRouter } from "./router";
import { finishAndroidReturnIfAny } from "./lib/android-oauth-return";
import { startDraftAutoSync } from "./lib/sync/auto-drafts";
import { setupAppShellCache } from "./lib/pwa-registration";
import { checkSchemaVersionOnBoot } from "./lib/offline/schema-version";
import "./styles.css";
import { isAndroidTauri } from "./lib/native-bridge";

// Android: the page is set to 95% and kept clear of the status and gesture bars (see styles.css).
if (isAndroidTauri()) document.documentElement.classList.add("android-app");

// Self-healing schema check: if the local cache was written by an older
// version of the app, silently trigger a full snapshot refetch (when
// online + not local-only). Fire-and-forget — never blocks first paint.
void checkSchemaVersionOnBoot().catch((err) => {
  console.warn("schema-version check failed:", err);
});

// Ask the browser to keep our IndexedDB / cache data across eviction
// pressure. Best-effort: silently no-ops on browsers without the API.
if (typeof navigator !== "undefined" && navigator.storage?.persist) {
  void navigator.storage.persisted().then((already) => {
    if (!already) {
      navigator.storage.persist().catch(() => {
        /* user denied or unsupported — ignore */
      });
    }
  });
}

setupAppShellCache();

// Move phone drafts automatically (send on the phone, receive on the PC).
startDraftAutoSync();

// A cloud provider sent the user back on Android: finish the sign-in first.
void finishAndroidReturnIfAny().finally(() => {
  const router = getRouter();
  const container = document.getElementById("root");
  if (!container) throw new Error("Root container #root not found");
  createRoot(container).render(<RouterProvider router={router} />);
});
