/**
 * The books the PC makes available to paired phones: the company masters plus
 * the vouchers of the current and previous financial year. The desktop app writes
 * this file; the sync service sends it when a phone asks.
 */
import { buildCompanyBackup, type CompanyBackup } from "@/lib/backup";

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
  return snapshotFromBackup(await buildCompanyBackup(companyId), years);
}

/**
 * Cut one snapshot out of an already-built company backup. Lets the publisher read the
 * company's books once and prepare both files from that single read.
 */
export function snapshotFromBackup(
  b: CompanyBackup,
  years?: FyYear[],
): Record<string, unknown> {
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
const lastDigest = new Map<string, string>();

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Write one file for the sync service, but only when its data changed. `exported_at`
 * is left out of the comparison, so an unchanged company does not look new to phones.
 */
async function publishOne(key: string, snap: Record<string, unknown>): Promise<boolean> {
  const { exported_at: _exportedAt, ...body } = snap;
  const digest = await sha256Hex(JSON.stringify(body));
  if (lastDigest.get(key) === digest) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  const r = await invoke<{ ok: boolean; error?: string | null }>("pc_publish_fy_snapshot", {
    companyId: key,
    json: JSON.stringify(snap),
  });
  if (!r.ok) throw new Error(r.error ?? "SAVE_FAILED");
  lastDigest.set(key, digest);
  return true;
}

/**
 * Write the files for the sync service, at most once per FY_PUBLISH_EVERY_MS per company:
 * the whole company ("<id>") and the open financial year only ("<id>-current"), which a
 * phone fetches first. Desktop app only.
 */
export async function publishFySnapshot(companyId: string, now = Date.now()): Promise<boolean> {
  // The sync service asks for a fresh publish when the file a current pointer names is missing.
  // That request goes ahead of the throttle and of the unchanged check.
  const { invoke } = await import("@tauri-apps/api/core");
  const requested = await invoke<boolean>("pc_take_republish_request", { companyId }).catch(() => false);
  if (requested === true) {
    lastDigest.delete(companyId);
    lastDigest.delete(`${companyId}-current`);
    lastPublished.delete(companyId);
  }
  const last = lastPublished.get(companyId);
  if (last !== undefined && now - last < FY_PUBLISH_EVERY_MS) return false;
  // One read of the company's books feeds both files.
  const backup = await buildCompanyBackup(companyId);
  const full = snapshotFromBackup(backup);
  const open = snapshotFromBackup(backup, [fyYearsFor(new Date())[1]]);
  const wrote = await publishOne(companyId, full);
  await publishOne(`${companyId}-current`, open);
  lastPublished.set(companyId, now);
  return wrote;
}
