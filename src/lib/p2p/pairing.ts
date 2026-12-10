// Pairing between a phone and the PC (design §2 and §3). Pure logic.
//
// 1. Both sides create an ephemeral X25519 key pair and exchange public keys.
// 2. Both compute the same shared secret, and from it six BIP39 words (66 bits).
//    A man in the middle would produce different words on each side.
// 3. Each person checks the words match and taps "The codes match". Each side
//    sends a confirmation tag keyed by the shared secret. Pairing completes only
//    when both local confirmation and a valid peer tag are present. A one-sided
//    confirmation never completes pairing.
// 4. The PC then issues a random 256-bit pairing token. It is used later to prove
//    to the discovery service that a lookup is allowed (§3).

import { x25519 } from "@noble/curves/ed25519";
import { wordlist } from "@scure/bip39/wordlists/english";
import { sha256, bytesEqual } from "@/lib/p2p/protocol";

export type PairingRole = "phone" | "pc";
export type PairingStatus = "waiting" | "show-code" | "paired" | "aborted";

const enc = new TextEncoder();

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function newEphemeralKey(): { secret: Uint8Array; publicKey: Uint8Array } {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  return { secret, publicKey: x25519.getPublicKey(secret) };
}

/** Six words from the shared secret and both ephemeral public keys (phone first). */
export async function sasWords(
  shared: Uint8Array,
  phonePublic: Uint8Array,
  pcPublic: Uint8Array,
): Promise<string[]> {
  const digest = await sha256(concat([enc.encode("sync-sas-v1"), phonePublic, pcPublic, shared]));
  // 9 bytes = 72 bits; take six 11-bit groups (66 bits).
  let bits = 0n;
  for (let i = 0; i < 9; i++) bits = (bits << 8n) | BigInt(digest[i]);
  const words: string[] = [];
  for (let i = 0; i < 6; i++) {
    const shift = BigInt(72 - 11 * (i + 1));
    words.push(wordlist[Number((bits >> shift) & 0x7ffn)]);
  }
  return words;
}

export type PairingIdentity = { deviceId: string; signPublicKey: Uint8Array };

function hexOf(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

// The tag covers both devices (phone first), so swapping a device id or its key fails.
async function confirmTag(shared: Uint8Array, role: PairingRole, phone: PairingIdentity, pc: PairingIdentity): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", shared as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const message = `confirm-${role}|${phone.deviceId}|${pc.deviceId}|${hexOf(phone.signPublicKey)}|${hexOf(pc.signPublicKey)}`;
  const tag = await crypto.subtle.sign("HMAC", key, enc.encode(message) as BufferSource);
  return new Uint8Array(tag);
}

export class PairingSession {
  private shared: Uint8Array | null = null;
  private words: string[] | null = null;
  private peer: PairingIdentity | null = null;
  private localConfirmed = false;
  private peerConfirmed = false;
  private aborted = false;

  constructor(
    readonly role: PairingRole,
    private readonly own: { secret: Uint8Array; publicKey: Uint8Array },
    private readonly identity: PairingIdentity,
  ) {}

  get publicKey(): Uint8Array {
    return this.own.publicKey;
  }

  /** Called once the other side's ephemeral public key and identity are known. */
  async setPeer(peerPublic: Uint8Array, peerIdentity: PairingIdentity): Promise<string[]> {
    this.shared = x25519.getSharedSecret(this.own.secret, peerPublic);
    this.peer = peerIdentity;
    const [phonePub, pcPub] = this.role === "phone" ? [this.own.publicKey, peerPublic] : [peerPublic, this.own.publicKey];
    this.words = await sasWords(this.shared, phonePub, pcPub);
    return this.words;
  }

  get status(): PairingStatus {
    if (this.aborted) return "aborted";
    if (this.localConfirmed && this.peerConfirmed) return "paired";
    if (this.words) return "show-code";
    return "waiting";
  }

  private ordered(): [PairingIdentity, PairingIdentity] {
    if (!this.peer) throw new Error("no peer yet");
    return this.role === "phone" ? [this.identity, this.peer] : [this.peer, this.identity];
  }

  /** The owner tapped "The codes match". Returns the tag to send to the peer. */
  async confirmLocal(): Promise<Uint8Array> {
    if (!this.shared || this.aborted) throw new Error("pairing is not ready to confirm");
    this.localConfirmed = true;
    const [phone, pc] = this.ordered();
    return confirmTag(this.shared, this.role, phone, pc);
  }

  /** The owner tapped "They don't match". Pairing is aborted on both sides. */
  abort(): void {
    this.aborted = true;
  }

  /** The peer's confirmation tag. Accepted only if it is valid for the peer's role and these identities. */
  async receivePeerConfirm(tag: Uint8Array): Promise<boolean> {
    if (!this.shared || this.aborted || !this.peer) return false;
    const peerRole: PairingRole = this.role === "phone" ? "pc" : "phone";
    const [phone, pc] = this.ordered();
    const expected = await confirmTag(this.shared, peerRole, phone, pc);
    if (!bytesEqual(expected, tag)) return false;
    this.peerConfirmed = true;
    return true;
  }
}

/** Pairing token issued by the PC once both sides have confirmed. */
export function issuePairingToken(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** Registration id sent to the discovery service: H(device_a || device_b || token), devices sorted. */
export async function pairRegistrationId(deviceA: string, deviceB: string, token: Uint8Array): Promise<string> {
  const [a, b] = [deviceA, deviceB].sort();
  const digest = await sha256(concat([enc.encode("pair-reg-v1"), enc.encode(a), enc.encode("|"), enc.encode(b), token]));
  return Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Proof that a lookup comes from a paired device: HMAC(token, requester || target || nonce). */
export async function lookupProof(token: Uint8Array, requester: string, target: string, nonce: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", token as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const msg = concat([enc.encode("lookup-v1|"), enc.encode(requester), enc.encode("|"), enc.encode(target), enc.encode("|"), nonce]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, msg as BufferSource));
}

export async function verifyLookupProof(
  token: Uint8Array,
  requester: string,
  target: string,
  nonce: Uint8Array,
  proof: Uint8Array,
): Promise<boolean> {
  return bytesEqual(await lookupProof(token, requester, target, nonce), proof);
}
