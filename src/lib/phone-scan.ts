/**
 * Scan the QR code shown on the PC. Every outcome is reported: a cancelled or empty
 * scan, a refused camera permission, or the code itself.
 */
export async function scanPcQrCode(): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  try {
    const { checkPermissions, requestPermissions, scan, Format } = await import("@tauri-apps/plugin-barcode-scanner");
    if ((await checkPermissions()) !== "granted" && (await requestPermissions()) !== "granted") {
      return { ok: false, error: "Camera permission is needed to scan the code. Allow it in the phone's app settings, then try again." };
    }
    const result = await scan({ formats: [Format.QRCode], windowed: false });
    if (!result.content?.trim()) {
      return { ok: false, error: "No code was scanned. Try again, or type the code shown on the PC." };
    }
    return { ok: true, content: result.content.trim() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Scanning failed. Try again." };
  }
}
