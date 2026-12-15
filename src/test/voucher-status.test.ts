import { describe, expect, it } from "vitest";
import { describeVoucherState } from "@/lib/phone-pairing";

describe("voucher status wording on the phone", () => {
  it("says what the PC did in plain words", () => {
    expect(describeVoucherState("ready", "")).toBe("Received by the PC. Ready to post on the PC.");
    expect(describeVoucherState("posted", "S/12")).toBe("Posted on the PC as S/12.");
    expect(describeVoucherState("no_form", "")).toBe("Received by the PC, but it cannot be posted: no voucher form.");
    expect(describeVoucherState("unknown", "")).toBe("Not yet seen by the PC. Open the PC app and press Sync now.");
  });
});
