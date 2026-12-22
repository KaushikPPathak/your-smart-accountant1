import { describe, expect, it, vi } from "vitest";

// The republish path has its own file: the invoke mock is hoisted here, not swapped per test.
const invoke = vi.fn(async (_cmd: string, _args?: unknown) => ({ ok: true }) as unknown);
let asked = false;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => {
    if (cmd === "pc_take_republish_request") {
      const was = asked;
      asked = false;
      return Promise.resolve(was);
    }
    return invoke(cmd, args);
  },
}));
vi.mock("@/lib/backup", () => ({
  buildCompanyBackup: vi.fn(async () => ({
    schema_version: 2,
    company: { id: "c3" },
    settings: null,
    ledgers: [],
    items: [],
    vouchers: [{ id: "v1", voucher_date: "2026-05-01" }],
    voucher_items: [],
    voucher_entries: [],
    bill_allocations: [],
    recurring_invoices: [],
  })),
}));

import { publishFySnapshot, FY_PUBLISH_EVERY_MS } from "@/lib/sync/fy-snapshot";

describe("republish request from the sync service", () => {
  it("publishes again at once when asked, even inside the throttle window", async () => {
    const t0 = 2_000_000;
    expect(await publishFySnapshot("c3", t0)).toBe(true);
    const first = invoke.mock.calls.filter((c) => c[0] === "pc_publish_fy_snapshot").length;
    expect(first).toBe(2);
    // Inside the window and nothing asked: nothing is written.
    expect(await publishFySnapshot("c3", t0 + 1000)).toBe(false);
    expect(invoke.mock.calls.filter((c) => c[0] === "pc_publish_fy_snapshot").length).toBe(2);
    // The service asked: written again straight away, both files.
    asked = true;
    expect(await publishFySnapshot("c3", t0 + 2000)).toBe(true);
    expect(invoke.mock.calls.filter((c) => c[0] === "pc_publish_fy_snapshot").length).toBe(4);
    // Taken once: the next call is back to normal.
    expect(await publishFySnapshot("c3", t0 + FY_PUBLISH_EVERY_MS + 5000)).toBe(false);
  });
});
