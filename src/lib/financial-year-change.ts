import { isLocalOnlyMode } from "@/lib/local-only-mode";
import { supabase } from "@/integrations/supabase/client";

/**
 * Move a company one financial year forward (+1) or back (-1).
 * Writes financial_year_start (always April 1 of the new year) to the local company cache first,
 * then mirrors it to the cloud when not in local-only mode. Returns the new start year.
 * Callers reload the company list themselves.
 */
export async function shiftFinancialYear(
  companyId: string,
  currentStart: string,
  direction: -1 | 1,
): Promise<number> {
  const currentYear = new Date(currentStart).getFullYear();
  if (!Number.isFinite(currentYear)) throw new Error("Financial year information is not available");
  const newYear = currentYear + direction;
  const newStart = `${newYear}-04-01`;

  const { offlineDb } = await import("@/lib/offline/db");
  // Local-only mode: the local company cache is authoritative, so update it first.
  const existing = await offlineDb.cache_companies.get(companyId);
  if (!existing) throw new Error("Local company record not found");
  await offlineDb.cache_companies.put({
    ...existing,
    financial_year_start: newStart,
    updated_at: new Date().toISOString(),
  });

  if (!isLocalOnlyMode()) {
    const { error } = await supabase.from("companies").update({ financial_year_start: newStart }).eq("id", companyId);
    if (error) throw error;
  }
  return newYear;
}
