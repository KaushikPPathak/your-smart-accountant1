import { beforeEach, describe, expect, it, vi } from "vitest";
import { isDirectShareOn, isPhoneSharingOn, isSyncOn, setDirectShareOn, setSyncOn } from "@/lib/sync/sync-setup";

describe("direct sharing with phones (no cloud folder)", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });

  it("a company shared directly is visible to phones without cloud sync", () => {
    setDirectShareOn("co-d", true);
    expect(isDirectShareOn("co-d")).toBe(true);
    expect(isSyncOn("co-d")).toBe(false);
    expect(isPhoneSharingOn("co-d")).toBe(true);
  });

  it("a company with neither flag is not shared", () => {
    expect(isPhoneSharingOn("co-none")).toBe(false);
  });

  it("cloud sync alone still shares the company", () => {
    setSyncOn("co-c", true);
    expect(isPhoneSharingOn("co-c")).toBe(true);
  });

  it("turning direct sharing off stops sharing when cloud sync is also off", () => {
    setDirectShareOn("co-d2", true);
    setDirectShareOn("co-d2", false);
    expect(isPhoneSharingOn("co-d2")).toBe(false);
  });
});
