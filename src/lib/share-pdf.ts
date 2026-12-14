/**
 * Save a PDF in the company's folder and open the share sheet with it.
 * On the phone the share sheet is shown; on the desktop the file is saved.
 */
import { saveCompanyFileNative, shareFileAndroid } from "@/lib/native-bridge";

export async function sharePdf(opts: {
  company: string;
  fileName: string;
  bytes: ArrayBuffer;
  title: string;
}): Promise<{ ok: boolean; error?: string }> {
  const saved = await saveCompanyFileNative(opts.company, "Shared", opts.fileName, opts.bytes);
  if (!saved.ok || !saved.path) return { ok: false, error: saved.error ?? "The file could not be saved." };
  return shareFileAndroid({ text: opts.title, filePath: saved.path, fileName: opts.fileName });
}
