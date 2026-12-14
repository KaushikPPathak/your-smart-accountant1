/**
 * The FY data the PC makes available to paired phones. The desktop app writes
 * this file; the sync service sends it when a phone asks.
 */
import { buildCompanyBackup } from "@/lib/backup";

/** Financial year 2025-26 (1 April 2025 to 31 March 2026). */
export const FY_2025_26 = { from: "2025-04-01", to: "2026-03-31" } as const;

/** How often the PC rebuilds the file while the app is open. */
export const FY_PUBLISH_EVERY_MS = 10 * 60 * 1000;

type Row = Record<string, unknown>;

/** The company's books for one financial year, as a JSON document. */
export async function buildFySnapshot(
  companyId: string,
  fy: { from: string; to: string } = FY_2025_26,
): Promise<Record<string, unknown>> {
  const b = await buildCompanyBackup(companyId);
  const inFy = (d: unknown) => typeof d === "string" && d >= fy.from && d <= fy.to;
  const vouchers = (b.vouchers as Row[]).filter((v) => inFy(v.voucher_date));
  const ids = new Set(vouchers.map((v) => String(v.id)));
  const ofVoucher = (rows: Row[] | undefined) =>
    (rows ?? []).filter((r) => ids.has(String(r.voucher_id)));
  return {
    schema_version: b.schema_version,
    exported_at: new Date().toISOString(),
    fy,
    company: b.company,
    settings: b.settings,
    ledgers: b.ledgers,
    items: b.items,
    vouchers,
    voucher_items: ofVoucher(b.voucher_items as Row[]),
    voucher_entries: ofVoucher(b.voucher_entries as Row[]),
    bill_allocations: ((b.bill_allocations as Row[]) ?? []).filter(
      (r) => ids.has(String(r.voucher_id)) || ids.has(String(r.invoice_voucher_id)),
    ),
  };
}

const lastPublished = new Map<string, number>();

/**
 * Write the FY file for the sync service, at most once per FY_PUBLISH_EVERY_MS per company.
 * Desktop app only.
 */
export async function publishFySnapshot(companyId: string, now = Date.now()): Promise<boolean> {
  const last = lastPublished.get(companyId);
  if (last !== undefined && now - last < FY_PUBLISH_EVERY_MS) return false;
  const snap = await buildFySnapshot(companyId);
  const { invoke } = await import("@tauri-apps/api/core");
  const r = await invoke<{ ok: boolean; error?: string | null }>("pc_publish_fy_snapshot", {
    json: JSON.stringify(snap),
  });
  if (!r.ok) throw new Error(r.error ?? "SAVE_FAILED");
  lastPublished.set(companyId, now);
  return true;
}
