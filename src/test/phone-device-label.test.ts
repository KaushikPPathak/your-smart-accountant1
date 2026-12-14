import { afterEach, describe, expect, it, vi } from "vitest";
import { phoneDeviceLabel } from "@/lib/phone-pairing";

describe("phone name sent with a fetch", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("takes the model from an Android browser identity", () => {
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (Linux; Android 13; LG-K41S Build/TP1A.220624.014; wv) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36",
    });
    expect(phoneDeviceLabel()).toBe("LG-K41S");
  });

  it("falls back when the model is not in the identity", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" });
    expect(phoneDeviceLabel()).toBe("Android phone");
  });
});
