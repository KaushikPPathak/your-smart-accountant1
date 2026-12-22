import { beforeEach, describe, expect, it, vi } from "vitest";

const queue = vi.hoisted(() => vi.fn(async () => ({ ok: true, pending: 1 })));
const syncNow = vi.hoisted(() => vi.fn(async () => ({ ok: true })));

vi.mock("@/lib/phone-pairing", () => ({
  phoneQueueVoucher: queue,
  phoneSyncNow: syncNow,
}));
vi.mock("@/lib/native-bridge", () => ({
  isAndroidTauri: () => true,
}));

import { saveDraftOnPhone } from "@/lib/sync/phone-drafts";

describe("phone queue payload", () => {
  beforeEach(() => {
    queue.mockClear();
    vi.stubGlobal("window", { dispatchEvent: () => true });
  });

  it("sends draft_id at the top level so the PC inbox accepts the message", async () => {
    await saveDraftOnPhone("co-queue-1", "entry", {
      voucherType: "sales",
      voucherDate: "2026-12-22",
      total: 1180,
    });

    expect(queue).toHaveBeenCalledTimes(1);
    const [msgId, payload] = queue.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(payload.draft_id).toBe(msgId);
    expect(typeof payload.draft_json).toBe("string");
    expect(JSON.parse(payload.draft_json as string).id).toBe(msgId);
  });
});
