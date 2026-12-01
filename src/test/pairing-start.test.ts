import { describe, expect, it } from "vitest";
import { forgetPublishedRows, savePublishState } from "@/lib/sync/pc-publisher";
import { startPhoneReadingAfter } from "@/lib/sync/phone-sync";

describe("pairing start point", () => {
  it("forgets sent rows but keeps the batch counter", () => {
    savePublishState("co-x", { batch: 7, digests: { vouchers: { v1: "abc" } } });
    const st = forgetPublishedRows("co-x");
    expect(st.batch).toBe(7);
    expect(st.digests).toEqual({});
  });

  it("starts the phone after the given batch for that PC", () => {
    startPhoneReadingAfter("co-y", "pcdev001", 7);
    const raw = JSON.parse(localStorage.getItem("ym_sync_phone_state:co-y") ?? "{}");
    expect(raw.lastApplied).toEqual({ pcdev001: 7 });
  });
});
