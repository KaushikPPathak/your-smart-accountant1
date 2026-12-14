/**
 * The books the PC makes available to paired phones: the company masters plus
 * the vouchers of the current and previous financial year. The desktop app writes
 * this file; the sync service sends it when a phone asks.
 */
import { buildCompanyBackup } from "@/lib/backup";

export interface FyYear {
  label: string;
  from: string;
  to: string;
  /** True for a year that has ended and is no longer changed. */
  closed: boolean;
}

/** How often the PC rebuilds the file while the app is open. */
export const FY_PUBLISH_EVERY_MS = 10 * 60 * 1000;

type Row = Record<string, unknown>;

/** The financial year that contains `today` (Indian FY: 1 April to 31 March). */
export function fyYearsFor(today: Date): FyYear[] {
  const startYear = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
  const year = (y: number): FyYear => ({
    label: `${String(y).slice(2)}-${String(y + 1).slice(2)}`,
    from: `${y}-04-01`,
    to: `${y + 1}-03-31`,
    closed: y < startYear,
  });
  return [year(startYear - 1), year(startYear)];
}

/**
 * Every financial year that has a voucher, from the earliest to the current one.
 * The current year is always included, even with no vouchers yet.
 */
export function fyYearsCovering(voucherDates: string[], today: Date): FyYear[] {
  const current = fyYearsFor(today);
  const openStart = Number(current[1].from.slice(0, 4));
  let first = openStart - 1;
  for (const d of voucherDates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const y = Number(d.slice(0, 4));
    const start = Number(d.slice(5, 7)) >= 4 ? y : y - 1;
    if (start < first) first = start;
  }
  const out: FyYear[] = [];
  for (let y = first; y <= openStart; y++) {
    out.push({
      label: `${String(y).slice(2)}-${String(y + 1).slice(2)}`,
      from: `${y}-04-01`,
      to: `${y + 1}-03-31`,
      closed: y < openStart,
    });
  }
  return out;
}

/** The company's books, every financial year in them, as a JSON document. */
export async function buildFySnapshot(
  companyId: string,
  years?: FyYear[],
): Promise<Record<string, unknown>> {
  const b = await buildCompanyBackup(companyId);
  years ??= fyYearsCovering((b.vouchers as Row[]).map((v) => String(v.voucher_date ?? "")), new Date());
  const from = years.map((y) => y.from).sort()[0];
  const to = years.map((y) => y.to).sort().at(-1) ?? "";
  const inRange = (d: unknown) => typeof d === "string" && d >= from && d <= to;
  const vouchers = (b.vouchers as Row[]).filter((v) => inRange(v.voucher_date));
  const ids = new Set(vouchers.map((v) => String(v.id)));
  const ofVoucher = (rows: Row[] | undefined) => (rows ?? []).filter((r) => ids.has(String(r.voucher_id)));
  return {
    schema_version: b.schema_version,
    exported_at: new Date().toISOString(),
    years,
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
 * Write the file for the sync service, at most once per FY_PUBLISH_EVERY_MS per company.
 * Desktop app only.
 */
export async function publishFySnapshot(companyId: string, now = Date.now()): Promise<boolean> {
  const last = lastPublished.get(companyId);
  if (last !== undefined && now - last < FY_PUBLISH_EVERY_MS) return false;
  const snap = await buildFySnapshot(companyId);
  const { invoke } = await import("@tauri-apps/api/core");
  const r = await invoke<{ ok: boolean; error?: string | null }>("pc_publish_fy_snapshot", {
    companyId,
    json: JSON.stringify(snap),
  });
  if (!r.ok) throw new Error(r.error ?? "SAVE_FAILED");
  lastPublished.set(companyId, now);
  return true;
}
