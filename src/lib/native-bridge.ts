// Unified native runtime bridge for Electron + Tauri + Web Browser.
//
// All file-saving / "show in folder" / "open path" / WhatsApp integration callers 
// should go through this module instead of poking at global window variables directly.

export type NativeRuntime = "electron" | "tauri" | "browser";

interface ElectronBridge {
  isDesktop: true;
  saveCompanyFile: (
    company: string,
    subFolder: string,
    fileName: string,
    contents: string | ArrayBuffer | Uint8Array,
  ) => Promise<{ ok: boolean; path?: string; error?: string }>;
  showInFolder: (filePath: string) => Promise<{ ok: boolean; error?: string }>;
  openPath: (filePath: string) => Promise<{ ok: boolean; error?: string }>;
  closeApp?: () => Promise<{ ok: boolean; error?: string }>;
  getDataRoot?: () => Promise<{ ok: boolean; path?: string; error?: string }>;
  pickFolder?: (defaultPath?: string) => Promise<SaveNativeResult>;
  pickFile?: (
    defaultPath?: string,
    filters?: { name: string; extensions: string[] }[],
  ) => Promise<SaveNativeResult>;
  saveWithPicker?: (
    defaultFileName: string,
    contents: string | ArrayBuffer | Uint8Array,
    filters?: { name: string; extensions: string[] }[],
  ) => Promise<SaveNativeResult>;
  readTextFile?: (absPath: string) => Promise<{ ok: boolean; text?: string; error?: string }>;
  writeAbsoluteFile?: (
    absDir: string,
    subFolder: string,
    fileName: string,
    contents: string | ArrayBuffer | Uint8Array,
  ) => Promise<SaveNativeResult>;
  readDir?: (absPath: string) => Promise<{ ok: boolean; entries?: string[]; error?: string }>;
  getLegacyScanRoots?: () => Promise<{ ok: boolean; roots?: string[]; error?: string }>;
}


function electronBridge(): ElectronBridge | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { yourMehtaji?: ElectronBridge };
  return w.yourMehtaji?.isDesktop ? w.yourMehtaji : null;
}

function hasTauri(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as { __TAURI__?: unknown; __TAURI_INTERNALS__?: unknown };
  return Boolean(w.__TAURI__ || w.__TAURI_INTERNALS__);
}

export function getNativeRuntime(): NativeRuntime {
  if (electronBridge()) return "electron";
  if (hasTauri()) return "tauri";
  return "browser";
}

/**
 * True wherever the app can read and write files on the device: Windows and
 * Electron, and the Android app (app-private storage). Use this for data
 * paths such as backups, snapshots, mirrors, recovery and export saving, so
 * those keep working on Android exactly as before.
 */
export function hasNativeStorage(): boolean {
  return getNativeRuntime() !== "browser";
}

/**
 * True only for the Windows/Electron desktop app. Android is excluded even
 * though it also runs through Tauri. Use this for desktop-only features:
 * folder pickers, "Show in folder", Windows drive paths.
 */
export function isDesktopRuntime(): boolean {
  return hasNativeStorage() && !isAndroidRuntime();
}

function safeSeg(s: string): string {
  return s.replace(/[^a-zA-Z0-9_\-. ]+/g, "_").slice(0, 80) || "Default";
}

function safeFileName(s: string): string {
  const cleaned = s.replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim();
  return cleaned.slice(0, 180) || "file";
}

export interface SaveNativeResult {
  ok: boolean;
  path?: string;
  error?: string;
}

/**
 * Clean phone numbers to standard format (digits only).
 * Prepends '91' for standard 10-digit Indian numbers.
 */
export function sanitizePhoneNumber(rawPhone: string): string {
  const digits = rawPhone.replace(/[^0-9]/g, "");
  if (digits.length === 10) {
    return `91${digits}`;
  }
  return digits;
}

/**
 * True on Android (the Android app's web view, or ordinary Android Chrome).
 * UI-only: use isAndroidTauri() before invoking native file or share commands.
 */
export function isAndroidRuntime(): boolean {
  return typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
}

/**
 * True only inside the Android Tauri app: Android AND the native Tauri bridge.
 * Ordinary Android Chrome has no native storage, so it must use the browser
 * download path instead of the native save-and-share path.
 */
export function isAndroidTauri(): boolean {
  return isAndroidRuntime() && hasTauri();
}

/**
 * Share text through the Android share sheet (WhatsApp appears there).
 * Never navigates the web view away from the app. Returns false if the
 * share sheet is unavailable or was cancelled.
 */
export async function shareTextAndroid(text: string): Promise<boolean> {
  // Native plugin (src-tauri/plugins/share-text): opens WhatsApp, or the share sheet.
  if (hasTauri()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("plugin:share-text|share_text", { text });
      return true;
    } catch {
      return false;
    }
  }
  const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { share?: (d: ShareData) => Promise<void> }) : null;
  if (!nav?.share) return false;
  try {
    await nav.share({ text });
    return true;
  } catch {
    return false;
  }
}

/** Opens WhatsApp with the text and the PDF attached (Android plugin). */
/**
 * Share backup files through the Android system share sheet (Drive, Files,
 * email...). Each name gives its file type. Returns ok:false on other platforms.
 */
export async function shareFilesAndroid(opts: {
  title: string;
  paths: string[];
  names: string[];
}): Promise<{ ok: boolean; error?: string }> {
  if (!hasTauri()) return { ok: false, error: "Sharing needs the Android app." };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("plugin:share-text|share_files", {
      title: opts.title,
      filePaths: opts.paths,
      fileNames: opts.names,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Copy a saved export into the public Downloads folder (Files app → Download →
 * Your Mehtaji). Android 10 or newer. Resolves with a human-readable location.
 */
export async function saveToDownloadsAndroid(opts: {
  filePath: string;
  fileName: string;
  mime: string;
  /** Sub-folder under Download. Empty saves into Download itself. */
  folder: string;
  /** Replace the copy this app saved earlier under the same name. */
  overwrite?: boolean;
}): Promise<{ ok: boolean; displayPath?: string; error?: string }> {
  if (!isAndroidTauri()) return { ok: false, error: "Needs the Android app." };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const res = await invoke<{ displayPath?: string }>("plugin:share-text|save_to_downloads", {
      filePath: opts.filePath,
      fileName: opts.fileName,
      mime: opts.mime,
      folder: opts.folder,
      overwrite: opts.overwrite ?? false,
    });
    return { ok: true, displayPath: res?.displayPath };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Open a saved file in a viewer the user chooses (PDF reader, Sheets, Word).
 * The viewer is a separate screen, so Back returns to Your Mehtaji.
 */
export async function openFileAndroid(opts: {
  title: string;
  filePath: string;
  fileName: string;
  mime: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (!isAndroidTauri()) return { ok: false, error: "Opening files needs the Android app." };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("plugin:share-text|open_file", opts);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function shareFileAndroid(opts: {
  text: string;
  filePath: string;
  fileName: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (!hasTauri()) return { ok: false, error: "Sharing needs the Android app." };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("plugin:share-text|share_file", opts);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * High-speed WhatsApp opener:
 * 1. Handoff via OS shell (`@tauri-apps/plugin-shell`) if running in Tauri.
 * 2. DOM anchor link dispatch for native URI scheme (`whatsapp://`).
 * 3. Browser fallback.
 */
export async function openWhatsAppChatNative(phone: string, message: string): Promise<SaveNativeResult> {
  const sanitizedPhone = sanitizePhoneNumber(phone);
  const encodedText = encodeURIComponent(message);

  // Android: the web view must not navigate to whatsapp:// or wa.me links (it
  // leaves the app). Use the share sheet instead.
  if (isAndroidRuntime()) {
    const shared = await shareTextAndroid(message);
    return shared ? { ok: true } : { ok: false, error: "Share is not available here." };
  }

  const nativeAppUri = sanitizedPhone
    ? `whatsapp://send?phone=${sanitizedPhone}&text=${encodedText}`
    : `whatsapp://`;

  const webUrl = sanitizedPhone
    ? `https://web.whatsapp.com/send?phone=${sanitizedPhone}&text=${encodedText}`
    : `https://web.whatsapp.com`;

  // 1. Tauri Runtime Handoff via Shell
  if (hasTauri()) {
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(nativeAppUri);
      return { ok: true };
    } catch {
      try {
        const { open } = await import("@tauri-apps/plugin-shell");
        await open(webUrl);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  // 2. DOM Trigger for Web / Electron
  if (typeof window !== "undefined") {
    const link = document.createElement("a");
    link.href = nativeAppUri;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();

    setTimeout(() => {
      if (document.body.contains(link)) {
        document.body.removeChild(link);
      }
    }, 500);

    return { ok: true };
  }

  return { ok: false, error: "Failed to open WhatsApp target" };
}

/**
 * Save a file to the platform-native company export folder.
 */
export async function saveCompanyFileNative(
  company: string,
  subFolder: string,
  fileName: string,
  contents: string | ArrayBuffer | Uint8Array,
): Promise<SaveNativeResult> {
  const cleanName = safeFileName(fileName);
  const eb = electronBridge();
  if (eb) {
    return eb.saveCompanyFile(company, subFolder, cleanName, contents);
  }
  if (hasTauri()) {
    try {
      const [{ appLocalDataDir, join }, fs, { getShortDataRoot }] = await Promise.all([
        import("@tauri-apps/api/path"),
        import("@tauri-apps/plugin-fs"),
        import("./short-data-root"),
      ]);
      let base = await getShortDataRoot();
      if (!base) {
        const appBase = await appLocalDataDir();
        base = await join(appBase, "mirror");
      }
      const dir = await join(base, safeSeg(company), safeSeg(subFolder));
      await fs.mkdir(dir, { recursive: true });
      const fullPath = await join(dir, safeFileName(fileName));
      if (typeof contents === "string") {
        await fs.writeTextFile(fullPath, contents);
      } else {
        const bytes =
          contents instanceof Uint8Array ? contents : new Uint8Array(contents as ArrayBuffer);
        await fs.writeFile(fullPath, bytes);
      }
      return { ok: true, path: fullPath };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: false, error: "No native runtime" };
}

export async function showInFolderNative(filePath: string): Promise<SaveNativeResult> {
  const eb = electronBridge();
  if (eb) return eb.showInFolder(filePath);
  if (hasTauri()) {
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      const parent = filePath.replace(/[\\/][^\\/]*$/, "");
      await open(parent || filePath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: false, error: "No native runtime" };
}

export async function openPathNative(filePath: string): Promise<SaveNativeResult> {
  const eb = electronBridge();
  if (eb) return eb.openPath(filePath);
  if (hasTauri()) {
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(filePath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: false, error: "No native runtime" };
}

export async function closeNativeApp(): Promise<SaveNativeResult> {
  const eb = electronBridge();
  if (eb?.closeApp) return eb.closeApp();
  if (hasTauri()) {
    // Preferred: native command that ends the whole process. Closing only the
    // main window can leave the hidden WhatsApp window keeping the app alive.
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("exit_app");
      return { ok: true };
    } catch { /* older desktop build without exit_app — fall through */ }
    try {
      const w = window as unknown as {
        __TAURI__?: {
          window?: { getCurrentWindow?: () => { destroy?: () => Promise<void>; close?: () => Promise<void> } };
          process?: { exit?: (code?: number) => Promise<void> };
        };
      };
      const getCurr = w.__TAURI__?.window?.getCurrentWindow;
      if (typeof getCurr === "function") {
        const win = getCurr();
        if (win?.destroy) { await win.destroy(); return { ok: true }; }
        if (win?.close)   { await win.close();   return { ok: true }; }
      }
      if (w.__TAURI__?.process?.exit) {
        await w.__TAURI__.process.exit(0);
        return { ok: true };
      }
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const currentWindow = getCurrentWindow();
      if (typeof currentWindow.destroy === "function") {
        await currentWindow.destroy();
      } else {
        await currentWindow.close();
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: false, error: "No native runtime" };
}

export const NO_NATIVE_PICKER = "NO_NATIVE_PICKER";

function downloadInBrowser(fileName: string, contents: string | ArrayBuffer | Uint8Array): SaveNativeResult {
  try {
    if (typeof document === "undefined") return { ok: false, error: NO_NATIVE_PICKER };
    const blobPart: BlobPart =
      typeof contents === "string"
        ? contents
        : contents instanceof Uint8Array
          ? new Uint8Array(contents).buffer
          : (contents as ArrayBuffer);
    const bytes = new Blob([blobPart], {
      type: typeof contents === "string" ? "application/json;charset=utf-8" : "application/octet-stream",
    });

    if (isAndroidRuntime()) {
      // Android web view: a download link can navigate the app away. Use the
      // share sheet (Drive, WhatsApp, Files...) for the file instead.
      const name = safeFileName(fileName);
      const file = new File([bytes], name, { type: bytes.type });
      const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean; share?: (d: ShareData) => Promise<void> };
      if (nav.share && nav.canShare?.({ files: [file] })) {
        void nav.share({ files: [file], title: name }).catch(() => undefined);
        return { ok: true, path: "Share sheet" };
      }
      return { ok: false, error: "Saving files is not supported on this phone yet." };
    }

    const url = URL.createObjectURL(bytes);
    const a = document.createElement("a");
    a.href = url;
    a.download = safeFileName(fileName);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return { ok: true, path: "Downloads folder" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function saveWithPickerNative(
  defaultFileName: string,
  contents: string | ArrayBuffer | Uint8Array,
  filters?: { name: string; extensions: string[] }[],
): Promise<SaveNativeResult> {
  const eb0 = electronBridge();
  if (eb0?.saveWithPicker) return eb0.saveWithPicker(defaultFileName, contents, filters);
  if (!hasTauri()) {
    const w = window as unknown as { showSaveFilePicker?: (o: unknown) => Promise<any> };
    if (typeof w.showSaveFilePicker === "function") {
      try {
        const handle = await w.showSaveFilePicker({
          suggestedName: safeFileName(defaultFileName),
          types: (filters ?? []).map((f) => ({
            description: f.name,
            accept: { "application/octet-stream": f.extensions.map((e) => `.${e}`) },
          })),
        });
        const writable = await handle.createWritable();
        await writable.write(
          typeof contents === "string"
            ? contents
            : contents instanceof Uint8Array
              ? contents
              : new Uint8Array(contents as ArrayBuffer),
        );
        await writable.close();
        return { ok: true, path: handle.name ?? defaultFileName };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/abort/i.test(msg)) return { ok: false, error: "cancelled" };
      }
    }
    return downloadInBrowser(defaultFileName, contents);
  }

  try {
    const w = window as unknown as {
      __TAURI__?: {
        dialog?: { save?: (opts: unknown) => Promise<string | null> };
        fs?: {
          writeTextFile?: (p: string, c: string) => Promise<void>;
          writeFile?: (p: string, c: Uint8Array) => Promise<void>;
        };
      };
    };
    let chosen: string | null = null;
    if (w.__TAURI__?.dialog?.save) {
      chosen = await w.__TAURI__.dialog.save({ defaultPath: defaultFileName, filters });
    } else {
      const dlg = await import("@tauri-apps/plugin-dialog");
      chosen = await dlg.save({ defaultPath: defaultFileName, filters });
    }
    if (!chosen) return { ok: false, error: "cancelled" };
    if (w.__TAURI__?.fs?.writeTextFile && typeof contents === "string") {
      await w.__TAURI__.fs.writeTextFile(chosen, contents);
    } else {
      const fs = await import("@tauri-apps/plugin-fs");
      if (typeof contents === "string") {
        await fs.writeTextFile(chosen, contents);
      } else {
        const bytes =
          contents instanceof Uint8Array ? contents : new Uint8Array(contents as ArrayBuffer);
        await fs.writeFile(chosen, bytes);
      }
    }
    return { ok: true, path: chosen };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function pickFolderNative(defaultPath?: string): Promise<SaveNativeResult> {
  const eb = electronBridge();
  if (eb?.pickFolder) return eb.pickFolder(defaultPath);
  if (!hasTauri()) return { ok: false, error: NO_NATIVE_PICKER };
  try {
    const dlg = await import("@tauri-apps/plugin-dialog");
    const chosen = await dlg.open({ directory: true, multiple: false, defaultPath });
    if (!chosen || Array.isArray(chosen)) return { ok: false, error: "cancelled" };
    return { ok: true, path: chosen };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function pickFileNative(
  defaultPath?: string,
  filters?: { name: string; extensions: string[] }[],
): Promise<SaveNativeResult> {
  const eb = electronBridge();
  if (eb?.pickFile) return eb.pickFile(defaultPath, filters);
  if (!hasTauri()) return { ok: false, error: NO_NATIVE_PICKER };
  try {
    const dlg = await import("@tauri-apps/plugin-dialog");
    const chosen = await dlg.open({ directory: false, multiple: false, defaultPath, filters });
    if (!chosen || Array.isArray(chosen)) return { ok: false, error: "cancelled" };
    return { ok: true, path: chosen };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function readAbsoluteTextFileNative(absPath: string): Promise<{ ok: boolean; text?: string; error?: string }> {
  const eb = electronBridge();
  if (eb?.readTextFile) return eb.readTextFile(absPath);
  if (!hasTauri()) return { ok: false, error: "This build cannot read files directly — use the file chooser instead." };
  try {
    const fs = await import("@tauri-apps/plugin-fs");
    const text = await fs.readTextFile(absPath);
    return { ok: true, text };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function writeAbsoluteFileNative(
  absDir: string,
  subFolder: string,
  fileName: string,
  contents: string | ArrayBuffer | Uint8Array,
): Promise<SaveNativeResult> {
  const eb = electronBridge();
  if (eb?.writeAbsoluteFile) return eb.writeAbsoluteFile(absDir, subFolder, fileName, contents);
  if (!hasTauri()) return { ok: false, error: NO_NATIVE_PICKER };
  try {
    const [{ join }, fs] = await Promise.all([
      import("@tauri-apps/api/path"),
      import("@tauri-apps/plugin-fs"),
    ]);
    const segments = subFolder
      .split(/[\\/]+/)
      .map((segment) => segment.trim())
      .filter((segment) => segment && segment !== "." && segment !== "..")
      .map(safeSeg);
    const dir = segments.length ? await join(absDir, ...segments) : absDir;
    await fs.mkdir(dir, { recursive: true });
    const fullPath = await join(dir, fileName);
    if (typeof contents === "string") {
      await fs.writeTextFile(fullPath, contents);
    } else {
      const bytes =
        contents instanceof Uint8Array ? contents : new Uint8Array(contents as ArrayBuffer);
      await fs.writeFile(fullPath, bytes);
    }
    return { ok: true, path: fullPath };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function listDirectoriesNative(absPath: string): Promise<{ ok: boolean; entries?: string[]; error?: string }> {
  const eb = electronBridge();
  if (eb?.readDir) return eb.readDir(absPath);
  if (hasTauri()) {
    try {
      const fs = await import("@tauri-apps/plugin-fs");
      const entries = await fs.readDir(absPath);
      return { 
        ok: true, 
        entries: entries
          .map(e => e.name)
          .filter((name): name is string => typeof name === "string")
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: false, error: "No native runtime" };
}


/**
 * The ONLY filesystem roots the fresh-install legacy backup scanner is allowed
 * to touch. Never returns a drive root — a full C:\ scan is forbidden.
 */
export async function getLegacyScanRootsNative(): Promise<{
  ok: boolean;
  roots?: string[];
  error?: string;
}> {
  const eb = electronBridge();
  if (eb?.getLegacyScanRoots) return eb.getLegacyScanRoots();
  if (!hasTauri()) return { ok: false, error: "No native runtime" };
  try {
    const { documentDir, join } = await import("@tauri-apps/api/path");
    const roots: string[] = [];
    try {
      const docs = await documentDir();
      roots.push(await join(docs, "SmartAccountant", "Exports"));
    } catch { /* documents dir unavailable */ }
    const isWindows =
      typeof navigator !== "undefined" && /win/i.test(navigator.userAgent || "");
    if (isWindows) roots.push("C:\\smartaccountant");
    return { ok: true, roots };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Read-only text read used by legacy backup discovery. */
export async function readLegacyTextFileNative(
  absPath: string,
): Promise<{ ok: boolean; text?: string; error?: string }> {
  return readAbsoluteTextFileNative(absPath);
}
