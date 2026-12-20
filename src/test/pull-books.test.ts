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
    localStorage.setItem(`ym_pc_version:${OPEN}`, "v-open");
    localStorage.setItem("ym_pc_version:co-1", "v-full");
    pull.mockResolvedValue({ ok: true, bytes: 0, unchanged: true });
    const r = await pullBooks("co-1");
    expect(r).toEqual({ ok: true, changed: false, keptCloud: false });
    expect(apply).not.toHaveBeenCalled();
    expect(pull).toHaveBeenCalledWith(OPEN, "v-open");
    expect(pull).toHaveBeenCalledWith("co-1", "v-full");
  });

  it("applies the open year first, then the full books when both changed", async () => {
    pull.mockResolvedValueOnce({ ok: true, bytes: 10, version: "o2" }).mockResolvedValueOnce({ ok: true, bytes: 99, version: "f2" });
    const r = await pullBooks("co-1");
    expect(r.changed).toBe(true);
    expect(apply.mock.calls.map((c) => c[1])).toEqual([`{"key":"${OPEN}"}`, `{"key":"co-1"}`]);
    expect(localStorage.getItem(`ym_pc_version:${OPEN}`)).toBe("o2");
    expect(localStorage.getItem("ym_pc_version:co-1")).toBe("f2");
  });

  it("puts the full books back when only the open year changed", async () => {
    pull.mockResolvedValueOnce({ ok: true, bytes: 10, version: "o2" }).mockResolvedValueOnce({ ok: true, bytes: 0, unchanged: true });
    await pullBooks("co-1");
    // open year applied, then the saved full file re-applied so the cache is not left with one year
    expect(apply.mock.calls.map((c) => c[1])).toEqual([`{"key":"${OPEN}"}`, `{"key":"co-1"}`]);
  });

  it("reports a failed pull and keeps what the phone has", async () => {
    pull.mockResolvedValueOnce({ ok: false, bytes: 0, error: "NO_SNAPSHOT" });
    const r = await pullBooks("co-1");
    expect(r.ok).toBe(false);
    expect(r.error).toBe("NO_SNAPSHOT");
    expect(apply).not.toHaveBeenCalled();
  });
});
