// Wide HSN/SAC catalog (CBIC / WCO Harmonized System Nomenclature, via the
// hsn-code-package data, ISC licence). Codes and descriptions only: the GST
// rates in that package are chapter-level and are NOT used here. A code found
// only in this catalog is returned with `catalog_only: true` so the UI never
// fills a rate from it.
import type { HsnRecord } from "@/repositories/hsnRepository";

type Row = [string, string];

let _hsn: Row[] | null = null;
let _sac: Row[] | null = null;
let _loading: Promise<void> | null = null;

function load(): Promise<void> {
  if (!_loading) {
    _loading = Promise.all([import("./catalog-hsn.json"), import("./catalog-sac.json")]).then(([h, s]) => {
      _hsn = h.default as Row[];
      _sac = s.default as Row[];
    });
  }
  return _loading;
}

/** First index whose code is >= prefix (rows are sorted by code). */
function lowerBound(rows: Row[], prefix: string): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] < prefix) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function toRecord([code, desc]: Row): HsnRecord {
  return {
    hsn_code: code,
    description: desc,
    cgst_rate: 0,
    sgst_rate: 0,
    igst_rate: 0,
    is_exempt: false,
    catalog_only: true,
  };
}

/**
 * Codes that start with the typed digits (HSN first, then SAC), or whose
 * description contains the typed words. Skips codes in `exclude`.
 */
export async function catalogSearch(query: string, limit: number, exclude: Set<string>): Promise<HsnRecord[]> {
  const term = (query || "").trim();
  if (term.length < 2 || limit <= 0) return [];
  await load();
  const out: HsnRecord[] = [];
  const push = (row: Row) => {
    if (out.length >= limit || exclude.has(row[0])) return;
    out.push(toRecord(row));
  };
  if (/^\d+$/.test(term)) {
    for (const rows of [_hsn ?? [], _sac ?? []]) {
      const start = lowerBound(rows, term);
      for (let i = start; i < rows.length && rows[i][0].startsWith(term) && out.length < limit; i++) {
        push(rows[i]);
      }
    }
  } else {
    const needle = term.toLowerCase();
    for (const rows of [_hsn ?? [], _sac ?? []]) {
      for (const row of rows) {
        if (out.length >= limit) break;
        if (row[1].toLowerCase().includes(needle)) push(row);
      }
    }
  }
  return out;
}
