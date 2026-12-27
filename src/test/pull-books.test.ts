import { beforeEach, describe, expect, it, vi } from "vitest";

const pull = vi.fn();
const saved = vi.fn();
const apply = vi.fn();

vi.mock("@/lib/phone-pairing", () => ({
  phonePullFy: (...a: unknown[]) => pull(...a),
  phoneFySnapshot: (...a: unknown[]) => saved(...a),
}));
vi.mock("@/lib/sync/pc-books-cache", () => ({
  applyPcBooksToCache: (...a: unknown[]) => apply(...a),
}));

import { pullBooks } from "@/lib/sync/pull-books";

const OPEN = "co-1-current";

beforeEach(() => {
  pull.mockReset();
  saved.mockReset();
  apply.mockReset();
  localStorage.clear();
  apply.mockResolvedValue({ applied: true });
  saved.mockImplementation(async (key: string) => ({ ok: true, json: `{"key":"${key}"}` }));
});

describe("pullBooks", () => {
  it("downloads nothing and applies nothing when the PC has no change", async () => {
    localStorage.setItem(`ym_pc_version2:${OPEN}`, "v-open");
    localStorage.setItem("ym_pc_version2:co-1", "v-full");
    pull.mockResolvedValue({ ok: true, bytes: 0, unchanged: true });
    const r = await pullBooks("co-1");
    expect(r).toEqual({ ok: true, changed: false, keptCloud: false });
    expect(apply).not.toHaveBeenCalled();
    expect(pull).toHaveBeenCalledWith(OPEN, "v-open");
    expect(pull).toHaveBeenCalledWith("co-1", "v-full");
  });

  it("applies the open year first (open scope), then the full books when both changed", async () => {
    pull.mockResolvedValueOnce({ ok: true, bytes: 10, version: "o2" }).mockResolvedValueOnce({ ok: true, bytes: 99, version: "f2" });
    const r = await pullBooks("co-1");
    expect(r.changed).toBe(true);
    expect(apply.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [`{"key":"${OPEN}"}`, "open"],
      [`{"key":"co-1"}`, "full"],
    ]);
    expect(localStorage.getItem(`ym_pc_version2:${OPEN}`)).toBe("o2");
    expect(localStorage.getItem("ym_pc_version2:co-1")).toBe("f2");
  });

  it("does not re-read the full file when only the open year changed", async () => {
    pull.mockResolvedValueOnce({ ok: true, bytes: 10, version: "o2" }).mockResolvedValueOnce({ ok: true, bytes: 0, unchanged: true });
    await pullBooks("co-1");
    // Only the open-year file is read and applied; earlier years in the cache stay as they are.
    expect(apply.mock.calls.map((c) => [c[1], c[2]])).toEqual([[`{"key":"${OPEN}"}`, "open"]]);
    expect(saved.mock.calls.map((c) => c[0])).toEqual([OPEN]);
  });

  it("keeps the previous version when the apply fails, so the next pull downloads again", async () => {
    localStorage.setItem(`ym_pc_version2:${OPEN}`, "o1");
    pull.mockResolvedValueOnce({ ok: true, bytes: 10, version: "o2" }).mockResolvedValueOnce({ ok: true, bytes: 0, unchanged: true });
    apply.mockRejectedValueOnce(new Error("disk full"));
    await expect(pullBooks("co-1")).rejects.toThrow("disk full");
    expect(localStorage.getItem(`ym_pc_version2:${OPEN}`)).toBe("o1");
  });

  it("reports a failed pull and keeps what the phone has", async () => {
    pull.mockResolvedValueOnce({ ok: false, bytes: 0, error: "NO_SNAPSHOT" });
    const r = await pullBooks("co-1");
    expect(r.ok).toBe(false);
    expect(r.error).toBe("NO_SNAPSHOT");
    expect(apply).not.toHaveBeenCalled();
  });
});

describe("pullBooks version recording", () => {
  it("does not record a version when the cache skipped the books (cloud data kept aside)", async () => {
    apply.mockResolvedValue({ applied: false, reason: "CLOUD_DATA_PRESENT" });
    pull.mockResolvedValueOnce({ ok: true, bytes: 10, version: "o2" }).mockResolvedValueOnce({ ok: true, bytes: 0, unchanged: true });
    const r = await pullBooks("co-1");
    expect(r.keptCloud).toBe(true);
    expect(localStorage.getItem(`ym_pc_version2:${OPEN}`)).toBeNull();
  });

  it("ignores a version saved by an older build, so the books are downloaded once more", async () => {
    localStorage.setItem(`ym_pc_version:${OPEN}`, "old-build");
    pull.mockResolvedValue({ ok: true, bytes: 10, version: "o2" });
    await pullBooks("co-1");
    expect(pull.mock.calls[0]).toEqual([OPEN, null]);
  });
});
