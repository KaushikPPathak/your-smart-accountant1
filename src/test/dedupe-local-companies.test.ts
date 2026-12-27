import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  picker: [] as Array<{ id: string; name: string }>,
  snapshot: [] as Array<{ id: string; name: string }>,
  counts: {} as Record<string, number | "throw">,
  pickerThrows: false,
}));

const bulkDelete = vi.hoisted(() => vi.fn(async () => undefined));
const settingsDelete = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@/lib/local-only-mode", () => ({ isLocalOnlyMode: () => true }));
vi.mock("@/lib/native-bridge", () => ({ hasNativeStorage: () => true }));
vi.mock("@/lib/offline/db", () => {
  const counted = () => ({
    where: () => ({
      equals: (id: string) => ({
        count: async () => {
          const c = state.counts[id] ?? 0;
          if (c === "throw") throw new Error("read failed");
          return c;
        },
      }),
    }),
  });
  return {
    default: {
      companies: {
        toArray: async () => {
          if (state.pickerThrows) throw new Error("picker read failed");
          return state.picker;
        },
        bulkDelete,
      },
      cache_companies: { toArray: async () => state.snapshot, bulkDelete },
      cache_ledgers: counted(),
      cache_items: counted(),
      cache_vouchers: counted(),
      cache_company_settings: { where: () => ({ anyOf: () => ({ delete: settingsDelete }) }) },
    },
  };
});

import { dedupeLocalCompaniesOnce } from "@/lib/dedupe-local-companies";

describe("startup dedupe of local companies", () => {
  beforeEach(() => {
    state.picker = [{ id: "c1", name: "Asha Traders" }, { id: "c2", name: "asha traders " }];
    state.snapshot = [];
    state.counts = {};
    state.pickerThrows = false;
    bulkDelete.mockClear();
    settingsDelete.mockClear();
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
    });
  });

  it("removes an empty duplicate when the other copy holds business rows", async () => {
    state.counts = { c1: 12, c2: 0 };
    const r = await dedupeLocalCompaniesOnce();
    expect(r).toEqual({ removed: 1 });
    expect(bulkDelete).toHaveBeenCalledWith(["c2"]);
    expect(settingsDelete).toHaveBeenCalled();
  });

  it("does not delete a company whose row counts cannot be read", async () => {
    state.counts = { c1: 12, c2: "throw" };
    const r = await dedupeLocalCompaniesOnce();
    expect(r).toEqual({ removed: 0 });
    expect(bulkDelete).not.toHaveBeenCalled();
    expect(settingsDelete).not.toHaveBeenCalled();
  });

  it("does nothing when the company list itself cannot be read", async () => {
    state.counts = { c1: 12, c2: 0 };
    state.pickerThrows = true;
    const r = await dedupeLocalCompaniesOnce();
    expect(r).toBeNull();
    expect(bulkDelete).not.toHaveBeenCalled();
  });

  it("keeps both rows when both companies are empty", async () => {
    state.counts = { c1: 0, c2: 0 };
    const r = await dedupeLocalCompaniesOnce();
    expect(r).toEqual({ removed: 0 });
    expect(bulkDelete).not.toHaveBeenCalled();
  });
});
