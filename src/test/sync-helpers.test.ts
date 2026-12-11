import { describe, expect, it } from "vitest";
import { describeSyncProblem } from "@/lib/phone-pairing";
import { describeVoucherProblem } from "@/lib/pc-pairing";

describe("describeSyncProblem", () => {
  it("asks for pairing when the phone has no PC", () => {
    expect(describeSyncProblem("NOT_PAIRED")).toBe("Pair with your PC first.");
  });
  it("keeps the data for anything unknown", () => {
    expect(describeSyncProblem("SOMETHING_NEW")).toContain("will be sent later");
  });
});

describe("describeVoucherProblem", () => {
  it("says when the PC sync service is off", () => {
    expect(describeVoucherProblem("SYNC_NOT_RUNNING")).toContain("not running");
  });
});
