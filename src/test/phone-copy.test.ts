import { describe, expect, it } from "vitest";
import { downloadsCopyName, phoneSnapshotFileName, restoreBooksFromText } from "@/lib/sync/phone-copy";

describe("phone books copy", () => {
  it("names the file after the company, without characters Android rejects", () => {
    expect(downloadsCopyName("Mrs. Avni / Jenish: Shah?")).toBe("Smart Accountant - Mrs. Avni Jenish Shah.json");
    expect(downloadsCopyName("   ")).toBe("Smart Accountant - Company.json");
  });

  it("uses the same saved-file name as the PC protocol, and refuses unsafe ids", () => {
    expect(phoneSnapshotFileName("co-1")).toBe("fy-snapshot-co-1.json");
    expect(phoneSnapshotFileName("../secret")).toBeNull();
    expect(phoneSnapshotFileName("")).toBeNull();
  });

  it("rejects text that is not a books copy, before touching the phone's files", async () => {
    expect((await restoreBooksFromText("not json")).ok).toBe(false);
    expect((await restoreBooksFromText('{"company":{"id":"co-1"}}')).ok).toBe(false);
    expect((await restoreBooksFromText('{"company":{"id":"../x"},"ledgers":[],"vouchers":[]}')).ok).toBe(false);
  });
});
