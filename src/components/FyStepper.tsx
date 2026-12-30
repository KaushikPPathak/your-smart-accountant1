import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { toast } from "sonner";
import { useCompany } from "@/lib/company-context";
import { shiftFinancialYear } from "@/lib/financial-year-change";
import { cn } from "@/lib/utils";

/** "FY 2026-27" for a financial_year_start of 2026-04-01; null when unknown. */
export function fyShortLabel(start: string | null | undefined): string | null {
  const y = Number(String(start ?? "").slice(0, 4));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(start ?? "")) || !Number.isFinite(y)) return null;
  return `FY ${y}-${String((y + 1) % 100).padStart(2, "0")}`;
}

/** "< FY 2026-27 >": steps the company's financial year back or forward. */
export function FyStepper({ className }: { className?: string }) {
  const { activeCompanyId, activeMembership, refresh } = useCompany();
  const [busy, setBusy] = useState(false);
  const start = activeMembership?.companies?.financial_year_start;
  const label = fyShortLabel(start);

  const step = async (direction: -1 | 1) => {
    if (!activeCompanyId || !start || busy) return;
    setBusy(true);
    try {
      const newYear = await shiftFinancialYear(activeCompanyId, start, direction);
      await refresh();
      toast.success(`Financial year changed to FY ${newYear}-${String(newYear + 1).slice(-2)}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to change financial year");
    } finally {
      setBusy(false);
    }
  };

  const disabled = !activeCompanyId || !label || busy;
  const btn = "inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40";

  return (
    <div className={cn("inline-flex items-center gap-1 rounded-md border border-border px-1 py-0.5", className)}>
      <button type="button" className={btn} onClick={() => step(-1)} disabled={disabled} aria-label="Previous financial year">
        <ChevronLeft className="h-4 w-4" aria-hidden="true" />
      </button>
      <span className="min-w-[88px] text-center text-sm font-medium tabular-nums" aria-live="polite">
        {label ?? "FY not set"}
      </span>
      <button type="button" className={btn} onClick={() => step(1)} disabled={disabled} aria-label="Next financial year">
        <ChevronRight className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
