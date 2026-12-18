import { describe, expect, it } from "vitest";
import { splitPcQr } from "@/lib/phone-bound-company";

describe("splitPcQr", () => {
  it("separates the ticket from the company the PC named", () => {
    expect(splitPcQr("sa1abc234|co=co-montu-1")).toEqual({ ticket: "sa1abc234", companyId: "co-montu-1" });
  });

  it("a plain ticket has no company", () => {
    expect(splitPcQr("  sa1abc234 ")).toEqual({ ticket: "sa1abc234", companyId: null });
  });

  it("an empty company name is treated as none", () => {
    expect(splitPcQr("sa1abc234|co=")).toEqual({ ticket: "sa1abc234", companyId: null });
  });
});
