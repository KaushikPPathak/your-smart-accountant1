import { describe, expect, it } from "vitest";
import { keyFromPluginReply } from "@/lib/sync/phone-key-store";

describe("phone key reply", () => {
  it("reads the value inside the plugin's object reply", () => {
    expect(keyFromPluginReply({ value: "AAEC" })).toBe("AAEC");
  });
  it("accepts a plain string reply", () => {
    expect(keyFromPluginReply("AAEC")).toBe("AAEC");
  });
  it("treats a missing key as null", () => {
    expect(keyFromPluginReply({ value: null })).toBeNull();
    expect(keyFromPluginReply(null)).toBeNull();
    expect(keyFromPluginReply({})).toBeNull();
  });
});
