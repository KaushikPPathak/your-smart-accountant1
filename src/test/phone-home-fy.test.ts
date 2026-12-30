import { describe, expect, it } from "vitest";
import { financialYearLabel } from "@/components/phone/PhoneHome";
import { PHONE_MENU } from "@/components/phone/PhoneMenuSheet";

describe("financialYearLabel", () => {
  it("names the year a company is working in", () => {
    expect(financialYearLabel("2026-04-01")).toBe("FY 2026-27 · 1 Apr 2026 – 31 Mar 2027");
    expect(financialYearLabel("2025-04-01")).toBe("FY 2025-26 · 1 Apr 2025 – 31 Mar 2026");
  });
  it("returns null for a missing or invalid start date", () => {
    expect(financialYearLabel(undefined)).toBeNull();
    expect(financialYearLabel("")).toBeNull();
    expect(financialYearLabel("2026-13-01")).toBeNull();
  });
});

describe("phone menu", () => {
  const labels = PHONE_MENU.flatMap((s) => s.items.map((i) => i.label));
  it("keeps GSTR-1 and GSTR-3B and drops the other GST reports and Trial balance", () => {
    expect(labels).toContain("GSTR-1");
    expect(labels).toContain("GSTR-3B");
    expect(labels).not.toContain("GSTR-2B");
    expect(labels).not.toContain("GST sales book");
    expect(labels).not.toContain("GST purchase book");
    expect(labels).not.toContain("Trial balance");
  });
});
