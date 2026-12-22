// Reads the books to see which phone drafts are already posted. Each voucher
// posted from a draft keeps that draft's ID in source_draft_id. The books
// therefore record a post even if the cloud record is lost or rolled back.
// Deleted vouchers still count: a voucher that was posted and then deleted
// must never be posted again.

import { db } from "@/lib/offline/db";

export interface VoucherLike {
  source_draft_id?: string | null;
  voucher_number?: string;
  voucher_date?: string;
  total_paise?: number;
  reference_no?: string | null;
  is_deleted?: boolean;
}

export interface DraftMatchInput {
  voucherDate: string;
  totalPaise: number;
  refNo: string;
}

/** Draft IDs that appear in the given voucher rows. */
export function draftIdsIn(rows: VoucherLike[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) if (r.source_draft_id) out.add(r.source_draft_id);
  return out;
}

/**
 * Vouchers that look like a draft: same date and total, or the same reference.
 * Used only to show the user what is already there before a forced post.
 */
export function nearMatches(rows: VoucherLike[], d: DraftMatchInput, limit = 5): VoucherLike[] {
  return rows
    .filter(
      (r) =>
        !r.is_deleted &&
        ((r.voucher_date === d.voucherDate && r.total_paise === d.totalPaise) ||
          (d.refNo !== "" && r.reference_no === d.refNo)),
    )
    .slice(0, limit);
}

async function companyVouchers(companyId: string): Promise<VoucherLike[]> {
  return (await db.cache_vouchers.where("company_id").equals(companyId).toArray()) as VoucherLike[];
}

/** Draft IDs already posted to this company's books. */
export async function draftIdsInBooks(companyId: string): Promise<Set<string>> {
  return draftIdsIn(await companyVouchers(companyId));
}

/** Build one lookup for a company during a phone-status refresh. Keep the first
 * match, including deleted vouchers, just as voucherForDraft does. */
export async function postedVouchersByDraft(companyId: string): Promise<Map<string, VoucherLike>> {
  const byDraft = new Map<string, VoucherLike>();
  for (const row of await companyVouchers(companyId)) {
    if (row.source_draft_id && !byDraft.has(row.source_draft_id)) byDraft.set(row.source_draft_id, row);
  }
  return byDraft;
}

/** The voucher posted from this draft, if one exists. */
export async function voucherForDraft(companyId: string, draftId: string): Promise<VoucherLike | null> {
  const rows = await companyVouchers(companyId);
  return rows.find((r) => r.source_draft_id === draftId) ?? null;
}

/** Vouchers in the books that look like this draft. */
export async function nearMatchesInBooks(companyId: string, d: DraftMatchInput): Promise<VoucherLike[]> {
  return nearMatches(await companyVouchers(companyId), d);
}
