import { describe, expect, it } from "vitest";
import { idsFromKeys } from "@/lib/sync/auto-drafts";

describe("automatic draft moving", () => {
  it("finds company IDs from stored keys", () => {
    const keys = ["ym_sync_on:co-1", "ym_sync_on:co-2", "ym_sync_phone_drafts:co-1", "other"];
    expect(idsFromKeys(keys, "ym_sync_on:")).toEqual(["co-1", "co-2"]);
    expect(idsFromKeys(keys, "ym_sync_phone_drafts:")).toEqual(["co-1"]);
  });
});
