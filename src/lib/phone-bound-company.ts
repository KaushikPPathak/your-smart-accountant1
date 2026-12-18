// The PC's pairing QR code carries the company selected on the PC, after the ticket:
//   <ticket>|co=<company id>
// The phone pairs with the ticket and remembers the company, so it fetches only that
// company's books. A code typed by hand has no company and clears the remembered one.

const KEY = "ym_bound_company";

/** Split scanned or typed pairing text into the ticket and the company it names, if any. */
export function splitPcQr(content: string): { ticket: string; companyId: string | null } {
  const [head, ...rest] = content.trim().split("|");
  let companyId: string | null = null;
  for (const part of rest) {
    const p = part.trim();
    if (p.startsWith("co=")) companyId = p.slice(3).trim() || null;
  }
  return { ticket: (head ?? "").trim(), companyId };
}

export function getBoundCompany(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function setBoundCompany(companyId: string | null): void {
  try {
    if (companyId) localStorage.setItem(KEY, companyId);
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable: the phone simply lists the PC's companies */
  }
}
