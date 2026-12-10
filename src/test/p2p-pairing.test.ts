import { describe, expect, it } from "vitest";
import { wordlist } from "@scure/bip39/wordlists/english";
import { PairingSession, issuePairingToken, lookupProof, newEphemeralKey, pairRegistrationId, verifyLookupProof } from "@/lib/p2p/pairing";

const phoneId = { deviceId: "phone-device", signPublicKey: new Uint8Array(32).fill(0x01) };
const pcId = { deviceId: "pc-device", signPublicKey: new Uint8Array(32).fill(0x02) };
const attackerId = { deviceId: "attacker-device", signPublicKey: new Uint8Array(32).fill(0x03) };

async function pair() {
  const phoneKey = newEphemeralKey();
  const pcKey = newEphemeralKey();
  const phone = new PairingSession("phone", phoneKey, phoneId);
  const pc = new PairingSession("pc", pcKey, pcId);
  const phoneWords = await phone.setPeer(pcKey.publicKey, pcId);
  const pcWords = await pc.setPeer(phoneKey.publicKey, phoneId);
  return { phone, pc, phoneWords, pcWords };
}

describe("pairing words", () => {
  it("both devices show the same six words", async () => {
    const { phoneWords, pcWords } = await pair();
    expect(phoneWords).toEqual(pcWords);
    expect(phoneWords).toHaveLength(6);
    for (const w of phoneWords) expect(wordlist).toContain(w);
  });

  it("a man in the middle gets different words on the two sides", async () => {
    const phoneKey = newEphemeralKey();
    const pcKey = newEphemeralKey();
    const attacker = newEphemeralKey();
    const phone = new PairingSession("phone", phoneKey, phoneId);
    const pc = new PairingSession("pc", pcKey, pcId);
    const phoneWords = await phone.setPeer(attacker.publicKey, attackerId); // phone sees the attacker's key
    const pcWords = await pc.setPeer(attacker.publicKey, attackerId); // PC also sees the attacker's key
    expect(phoneWords).not.toEqual(pcWords);
  });
});

describe("pairing completion", () => {
  it("completes only when both sides confirm", async () => {
    const { phone, pc } = await pair();
    expect(phone.status).toBe("show-code");
    const phoneTag = await phone.confirmLocal();
    expect(phone.status).toBe("show-code"); // one-sided: not paired yet
    const pcTag = await pc.confirmLocal();
    expect(await pc.receivePeerConfirm(phoneTag)).toBe(true);
    expect(await phone.receivePeerConfirm(pcTag)).toBe(true);
    expect(phone.status).toBe("paired");
    expect(pc.status).toBe("paired");
  });

  it("a peer tag that was not made from the shared secret is refused", async () => {
    const { pc } = await pair();
    await pc.confirmLocal();
    expect(await pc.receivePeerConfirm(new Uint8Array(32))).toBe(false);
    expect(pc.status).toBe("show-code");
  });

  it("a confirmed tag from the wrong role is refused (a side cannot confirm for the other)", async () => {
    const { phone, pc } = await pair();
    const ownTag = await phone.confirmLocal();
    // The phone's own tag is presented back as if it came from the PC.
    expect(await phone.receivePeerConfirm(ownTag)).toBe(false);
    await pc.confirmLocal();
    expect(await pc.receivePeerConfirm(ownTag)).toBe(true);
  });

  it("a mismatch aborts the session", async () => {
    const { pc } = await pair();
    pc.abort();
    expect(pc.status).toBe("aborted");
    await expect(pc.confirmLocal()).rejects.toThrow();
  });
});

describe("pairing token and lookup proof", () => {
  it("the registration id does not depend on device order", async () => {
    const token = issuePairingToken();
    expect(token).toHaveLength(32);
    expect(await pairRegistrationId("phone-1", "pc-1", token)).toBe(await pairRegistrationId("pc-1", "phone-1", token));
  });

  it("a lookup proof verifies with the token and fails with another", async () => {
    const token = issuePairingToken();
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const proof = await lookupProof(token, "phone-1", "pc-1", nonce);
    expect(await verifyLookupProof(token, "phone-1", "pc-1", nonce, proof)).toBe(true);
    expect(await verifyLookupProof(issuePairingToken(), "phone-1", "pc-1", nonce, proof)).toBe(false);
    expect(await verifyLookupProof(token, "phone-1", "pc-2", nonce, proof)).toBe(false);
  });
});

describe("pairing binds device identities", () => {
  it("a confirmation made for a different device id is refused", async () => {
    const phoneKey = newEphemeralKey();
    const pcKey = newEphemeralKey();
    const phone = new PairingSession("phone", phoneKey, phoneId);
    const pc = new PairingSession("pc", pcKey, pcId);
    await phone.setPeer(pcKey.publicKey, pcId);
    // The PC's view of the phone is a different device id, with the same key.
    await pc.setPeer(phoneKey.publicKey, { ...phoneId, deviceId: "other-phone" });
    const phoneTag = await phone.confirmLocal();
    await pc.confirmLocal();
    expect(await pc.receivePeerConfirm(phoneTag)).toBe(false);
  });

  it("a confirmation made for a different signing key is refused", async () => {
    const phoneKey = newEphemeralKey();
    const pcKey = newEphemeralKey();
    const phone = new PairingSession("phone", phoneKey, phoneId);
    const pc = new PairingSession("pc", pcKey, pcId);
    await phone.setPeer(pcKey.publicKey, pcId);
    await pc.setPeer(phoneKey.publicKey, { ...phoneId, signPublicKey: new Uint8Array(32).fill(0x09) });
    const phoneTag = await phone.confirmLocal();
    await pc.confirmLocal();
    expect(await pc.receivePeerConfirm(phoneTag)).toBe(false);
  });
});
