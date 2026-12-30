// Financial-year label shown on the phone and PC home screens.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The financial year a company's books are in, from its financial_year_start (YYYY-MM-DD).
 * "2026-04-01" gives "FY 2026-27 · 1 Apr 2026 – 31 Mar 2027". Null when the date is not valid.
 */
export function financialYearLabel(start: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(start ?? "");
  if (!m) return null;
  const y = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const endYear = y + 1;
  const startDay = `${day} ${MONTHS[month - 1]} ${y}`;
  const endDay = `31 Mar ${endYear}`;
  return `FY ${y}-${String(endYear % 100).padStart(2, "0")} · ${startDay} – ${endDay}`;
}
