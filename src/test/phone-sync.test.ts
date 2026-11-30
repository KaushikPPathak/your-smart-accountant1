import { describe, expect, it } from "vitest";
import { startFromEarliest } from "@/lib/sync/phone-sync";
import { outboxName } from "@/lib/sync/sync-protocol";

describe("phone sync start point", () => {
  it("a new phone starts at the earliest batch in the cloud, not batch 1", () => {
    const names = [outboxName("pcdev001", 5), outboxName("pcdev001", 6)];
    const st = startFromEarliest(names, { lastApplied: {} }, "phonedev1");
    expect(st.lastApplied.pcdev001).toBe(4); // next expected is 5
  });

  it("keeps the position for a sender it has already read", () => {
    const names = [outboxName("pcdev001", 5), outboxName("pcdev001", 6)];
    const st = startFromEarliest(names, { lastApplied: { pcdev001: 5 } }, "phonedev1");
    expect(st.lastApplied.pcdev001).toBe(5);
  });

  it("ignores its own batches", () => {
    const names = [outboxName("phonedev1", 1)];
    const st = startFromEarliest(names, { lastApplied: {} }, "phonedev1");
    expect(st.lastApplied).toEqual({});
  });
});
