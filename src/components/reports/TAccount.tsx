import * as React from "react";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/i18n";
import { tReportText } from "@/lib/report-i18n-rules";

function loc(node: React.ReactNode, lang: string): React.ReactNode {
  return typeof node === "string" ? tReportText(node, lang as never) : node;
}

/**
 * T-format account renderer.
 * Renders a classic two-column ledger layout:
 *   Dr (left)  ‖  Cr (right)
 * with a thick vertical separator and a horizontal rule between every entry,
 * matching a manual ledger book / Excel sheet feel.
 *
 * Printing uses a separate table (data-print-only) with one row per Dr/Cr
 * pair, so the rules on both sides always line up and nothing runs past the
 * page edge. The screen layout is hidden while printing.
 */
export interface TRow {
  /** Particulars text (e.g. "To Sales A/c", "By Cash A/c", or just a name) */
  label: React.ReactNode;
  /** Optional small detail line under the label (date, voucher no., etc.) */
  hint?: React.ReactNode;
  /** Amount in the inner (ledger-level) column */
  amount: React.ReactNode;
  /** Amount in the outer (group subtotal / grand) column */
  outerAmount?: React.ReactNode;
  /** Optional click handler for drill-down */
  onClick?: () => void;
  /** Mark as bold/total/c-d style */
  emphasis?: "normal" | "bold" | "total";
}

export interface TAccountProps {
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Header for left column. Default: "Dr.  Particulars" */
  leftHeader?: React.ReactNode;
  /** Header for right column. Default: "Particulars  Cr." */
  rightHeader?: React.ReactNode;
  /** Small "Amount (₹)" sub-header label, shown above the amount column */
  amountHeader?: React.ReactNode;
  leftRows: TRow[];
  rightRows: TRow[];
  /** Total rows shown in the bold totals strip at the bottom */
  leftTotal: React.ReactNode;
  rightTotal: React.ReactNode;
  /** Show "₹" prefix in amount header. Default true. */
  className?: string;
}

function RowCell({ row }: { row: TRow }) {
  const weight =
    row.emphasis === "total"
      ? "font-semibold"
      : row.emphasis === "bold"
        ? "font-medium"
        : "";
  return (
    <div
      className={cn(
        "flex items-start gap-2 px-2 py-1.5 text-[12px] leading-tight print:py-1 print:text-[9pt]",
        row.onClick && "cursor-pointer hover:bg-muted/40",
        weight,
      )}
      onClick={row.onClick}
    >
      <div className="min-w-0 flex-1">
        <div className="break-words sm:truncate print:whitespace-normal print:break-words">{row.label}</div>
        {row.hint && (
          <div className="break-words text-[10px] text-muted-foreground sm:truncate print:text-[8pt]">{row.hint}</div>
        )}
      </div>
      {/* Phone: an empty amount column takes no width; desktop keeps the fixed columns. */}
      <div className="max-sm:empty:hidden w-auto min-w-[4.5rem] shrink-0 whitespace-nowrap text-right font-mono tabular-nums text-[12px] sm:w-[6.5rem] print:w-[5rem] print:text-[9pt]">
        {row.amount}
      </div>
      <div className="max-sm:empty:hidden w-auto min-w-[4.5rem] shrink-0 whitespace-nowrap text-right font-mono tabular-nums text-[12px] sm:w-[6.5rem] print:w-[5rem] print:text-[9pt]">
        {row.outerAmount}
      </div>
    </div>
  );
}

/** Three print cells for one side of a Dr/Cr row: particulars, amount, outer amount. */
function PrintSide({ row }: { row: TRow | null }) {
  if (!row) {
    return (
      <>
        <td />
        <td />
        <td />
      </>
    );
  }
  const bold = row.emphasis === "bold" || row.emphasis === "total";
  return (
    <>
      <td className={bold ? "font-bold" : undefined}>
        {row.label}
        {row.hint && <div className="text-[7.5pt] text-[#444]">{row.hint}</div>}
      </td>
      <td className={cn("num", bold && "font-bold")}>{row.amount}</td>
      <td className={cn("num", bold && "font-bold")}>{row.outerAmount}</td>
    </>
  );
}

export function TAccount({
  title,
  subtitle,
  leftHeader = "Dr.  Particulars",
  rightHeader = "Particulars  Cr.",
  amountHeader = "Amount (₹)",
  leftRows,
  rightRows,
  leftTotal,
  rightTotal,
  className,
}: TAccountProps) {
  const { lang } = useI18n();
  const totalLabel = tReportText("Total", lang);
  const max = Math.max(leftRows.length, rightRows.length);
  // pad shorter side with empty rows so the separator lines up
  const lpad: (TRow | null)[] = [...leftRows];
  const rpad: (TRow | null)[] = [...rightRows];
  while (lpad.length < max) lpad.push(null);
  while (rpad.length < max) rpad.push(null);

  return (
    <>
      <div
        data-print-hide
        className={cn(
          "w-full max-w-full overflow-x-auto print:overflow-hidden rounded-md border-2 border-foreground bg-card text-card-foreground print:border-black",
          className,
        )}
      >
        {(title || subtitle) && (
          <div className="border-b-2 border-foreground px-4 py-2 text-center print:border-black print:py-1">
            {title && <div className="text-base font-semibold">{loc(title, lang)}</div>}
            {subtitle && (
              <div className="text-xs text-muted-foreground">{loc(subtitle, lang)}</div>
            )}
          </div>
        )}
        <div className="hidden sm:block">
        {/* Column headers */}
        <div className="grid grid-cols-1 border-b-2 border-foreground bg-muted/40 sm:grid-cols-2 print:grid-cols-2 text-[11px] font-semibold uppercase tracking-wide print:border-black print:text-[10px]">
          <div className="flex min-w-0 items-center gap-2 border-b-2 border-foreground px-2 py-1.5 sm:border-b-0 sm:border-r-2 print:border-b-0 print:border-r-2 print:border-black">
            <span className="min-w-0 flex-1 truncate">{loc(leftHeader, lang)}</span>
            <span className="w-[7.5rem] shrink-0 whitespace-nowrap text-right sm:w-[13rem] print:w-[10rem]">{loc(amountHeader, lang)}</span>
          </div>
          <div className="flex min-w-0 items-center gap-2 px-2 py-1.5">
            <span className="min-w-0 flex-1 truncate">{loc(rightHeader, lang)}</span>
            <span className="w-[7.5rem] shrink-0 whitespace-nowrap text-right sm:w-[13rem] print:w-[10rem]">{loc(amountHeader, lang)}</span>
          </div>
        </div>
        {/* Body */}
        <div className="grid grid-cols-1 sm:grid-cols-2 print:grid-cols-2">
          {/* Left column (Dr) */}
          <div className="min-w-0 border-b-2 border-foreground sm:border-b-0 sm:border-r-2 print:border-b-0 print:border-r-2 print:border-black">
            {lpad.length === 0 ? (
              <div className="px-3 py-6 text-center text-sm text-muted-foreground">—</div>
            ) : (
              lpad.map((row, i) => (
                <div
                  key={`l-${i}`}
                  className={cn(i !== 0 && "border-t border-foreground/60 print:border-black")}
                >
                  {row ? <RowCell row={row} /> : <div className="px-2 py-1.5 text-[12px]">&nbsp;</div>}
                </div>
              ))
            )}
          </div>
          {/* Right column (Cr) */}
          <div className="min-w-0">
            {rpad.length === 0 ? (
              <div className="px-3 py-6 text-center text-sm text-muted-foreground">—</div>
            ) : (
              rpad.map((row, i) => (
                <div
                  key={`r-${i}`}
                  className={cn(i !== 0 && "border-t border-foreground/60 print:border-black")}
                >
                  {row ? <RowCell row={row} /> : <div className="px-2 py-1.5 text-[12px]">&nbsp;</div>}
                </div>
              ))
            )}
          </div>
        </div>
        {/* Totals strip */}
        <div className="grid grid-cols-1 border-t-2 border-foreground bg-muted/50 sm:grid-cols-2 print:grid-cols-2 text-[12px] font-semibold print:border-black print:text-[9pt]">
          <div className="flex min-w-0 items-center gap-2 border-b-2 border-foreground px-2 py-1.5 sm:border-b-0 sm:border-r-2 print:border-b-0 print:border-r-2 print:border-black print:py-1">
            <span className="min-w-0 flex-1 truncate">{totalLabel}</span>
            <span className="w-[6.5rem] shrink-0 print:w-[5rem]" />
            <span className="w-[6.5rem] shrink-0 whitespace-nowrap text-right font-mono tabular-nums print:w-[5rem]">{leftTotal}</span>
          </div>
          <div className="flex min-w-0 items-center gap-2 px-2 py-1.5 print:py-1">
            <span className="min-w-0 flex-1 truncate">{totalLabel}</span>
            <span className="w-[6.5rem] shrink-0 print:w-[5rem]" />
            <span className="w-[6.5rem] shrink-0 whitespace-nowrap text-right font-mono tabular-nums print:w-[5rem]">{rightTotal}</span>
          </div>
        </div>
        </div>
        {/* Phone: stacked. Each side shows its own rows and its own total. */}
        <div className="sm:hidden">
          {[
            { header: leftHeader, rows: leftRows, total: leftTotal },
            { header: rightHeader, rows: rightRows, total: rightTotal },
          ].map((side, si) => (
            <div key={`side-${si}`} className={cn(si === 0 && "border-b-2 border-foreground")}>
              <div className="flex items-center gap-2 border-b-2 border-foreground bg-muted/40 px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wide">
                <span className="min-w-0 flex-1 truncate">{loc(side.header, lang)}</span>
                <span className="w-[7.5rem] shrink-0 whitespace-nowrap text-right">{loc(amountHeader, lang)}</span>
              </div>
              {side.rows.length === 0 ? (
                <div className="px-3 py-6 text-center text-sm text-muted-foreground">—</div>
              ) : (
                side.rows.map((row, i) => (
                  <div key={`m-${si}-${i}`} className={cn(i !== 0 && "border-t border-foreground/60")}>
                    <RowCell row={row} />
                  </div>
                ))
              )}
              <div className="flex items-center gap-2 border-t-2 border-foreground bg-muted/50 px-2 py-1.5 text-[12px] font-semibold">
                <span className="min-w-0 flex-1 truncate">{totalLabel}</span>
                <span className="w-[7.5rem] shrink-0 whitespace-nowrap text-right font-mono tabular-nums">{side.total}</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Print version: one row per Dr/Cr pair, Word-style grid. */}
      <table data-print-only className="report-data-table hidden w-full">
        <colgroup>
          <col style={{ width: "25%" }} />
          <col style={{ width: "12%" }} />
          <col style={{ width: "13%" }} />
          <col style={{ width: "25%" }} />
          <col style={{ width: "12%" }} />
          <col style={{ width: "13%" }} />
        </colgroup>
        {(title || subtitle) && (
          <caption className="report-print-caption">
            {title && <div className="font-bold">{loc(title, lang)}</div>}
            {subtitle && <div>{loc(subtitle, lang)}</div>}
          </caption>
        )}
        <thead>
          <tr>
            <th>{loc(leftHeader, lang)}</th>
            <th colSpan={2} className="num">{loc(amountHeader, lang)}</th>
            <th>{loc(rightHeader, lang)}</th>
            <th colSpan={2} className="num">{loc(amountHeader, lang)}</th>
          </tr>
        </thead>
        <tbody>
          {lpad.map((_, i) => (
            <tr key={i}>
              <PrintSide row={lpad[i]} />
              <PrintSide row={rpad[i]} />
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td>{totalLabel}</td>
            <td className="num" />
            <td className="num">{leftTotal}</td>
            <td>{totalLabel}</td>
            <td className="num" />
            <td className="num">{rightTotal}</td>
          </tr>
        </tfoot>
      </table>
    </>
  );
}
