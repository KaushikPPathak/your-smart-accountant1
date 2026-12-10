import { describe, expect, it } from "vitest";
import { BackupError, decryptBackup, encryptBackup, passphraseProblem, readHeader } from "@/lib/p2p/backup-crypto";

const data = new TextEncoder().encode("sales: 59000 paise");
const opts = { epochId: "epoch-7", highestSeq: 412 };

describe("backup passphrase policy", () => {
  it("a strong passphrase needs 12 characters", () => {
    expect(passphraseProblem("short-pass", "strong")).toMatch(/12 characters/);
    expect(passphraseProblem("long-enough-1", "strong")).toBeNull();
  });

  it("a simple passphrase needs 6 characters and an explicit acceptance", () => {
    expect(passphraseProblem("abc123", "simple")).toMatch(/confirmed/);
    expect(passphraseProblem("abc12", "simple", true)).toMatch(/6 characters/);
    expect(passphraseProblem("abc123", "simple", true)).toBeNull();
  });
});

describe("encrypted backup", () => {
  it("round-trips with a strong passphrase and exposes the header", async () => {
    const file = await encryptBackup(data, "owner-passphrase-2026", { ...opts, policy: "strong" });
    const { plain, header } = await decryptBackup(file, "owner-passphrase-2026");
    expect(new TextDecoder().decode(plain)).toBe("sales: 59000 paise");
    expect(header).toEqual({ policy: "strong", epochId: "epoch-7", highestSeq: 412 });
    expect(readHeader(file).header.highestSeq).toBe(412);
  });

  it("round-trips with a simple passphrase only when accepted", async () => {
    await expect(encryptBackup(data, "abc123", { ...opts, policy: "simple" })).rejects.toBeInstanceOf(BackupError);
    const file = await encryptBackup(data, "abc123", { ...opts, policy: "simple", acceptWeak: true });
    const { header } = await decryptBackup(file, "abc123");
    expect(header.policy).toBe("simple");
  });

  it("a wrong passphrase is reported as such", async () => {
    const file = await encryptBackup(data, "owner-passphrase-2026", { ...opts, policy: "strong" });
    await expect(decryptBackup(file, "owner-passphrase-2027")).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
  });

  it("changing a header byte fails decryption (the header is authenticated)", async () => {
    const file = await encryptBackup(data, "owner-passphrase-2026", { ...opts, policy: "strong" });
    const tampered = file.slice();
    tampered[tampered.length - 9] ^= 0x01; // inside the highest_seq field
    await expect(decryptBackup(tampered, "owner-passphrase-2026")).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
  });

  it("a file that is not a backup is refused as corrupt", async () => {
    await expect(decryptBackup(new Uint8Array(64), "anything-long-enough")).rejects.toMatchObject({ code: "CORRUPT" });
  });
});
