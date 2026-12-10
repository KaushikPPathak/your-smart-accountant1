// Encrypted phone backup (design §5). The backup is a file the owner keeps on
// the phone, so it is encrypted with a key derived from a passphrase.
//
// Two passphrase policies, chosen by the owner:
//   - "strong" (default): at least 12 characters.
//   - "simple": at least 6 characters. Allowed only when the owner explicitly
//     accepts the risk (acceptWeak). A short passphrase can be guessed by anyone
//     who gets the file, so the app shows that warning before the choice.
// The key derivation is the same for both: Argon2id, 64 MB, 3 passes, 4 lanes.
//
// File layout: header || AES-256-GCM ciphertext. The header is the GCM
// additional data, so changing any header byte fails decryption.

import { argon2id } from "hash-wasm";

export type PassphrasePolicy = "strong" | "simple";

const MAGIC = new TextEncoder().encode("SABK");
const VERSION = 1;
const POLICY_BYTE: Record<PassphrasePolicy, number> = { strong: 1, simple: 2 };
const MIN_LENGTH: Record<PassphrasePolicy, number> = { strong: 12, simple: 6 };
const KDF = { memorySize: 64 * 1024, iterations: 3, parallelism: 4, hashLength: 32 } as const;

export class BackupError extends Error {
  constructor(public readonly code: "POLICY" | "WRONG_PASSWORD" | "CORRUPT" | "UNSUPPORTED", message: string) {
    super(message);
    this.name = "BackupError";
  }
}

export interface BackupHeader {
  policy: PassphrasePolicy;
  epochId: string;
  highestSeq: number;
}

/** Returns a message if the passphrase does not meet the chosen policy, else null. */
export function passphraseProblem(passphrase: string, policy: PassphrasePolicy, acceptWeak = false): string | null {
  if (policy === "simple" && !acceptWeak) {
    return "A simple passphrase must be confirmed first. Anyone who gets this file could guess it.";
  }
  if ([...passphrase].length < MIN_LENGTH[policy]) {
    return `The passphrase must be at least ${MIN_LENGTH[policy]} characters.`;
  }
  return null;
}

function u64(n: number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(n / 0x100000000));
  view.setUint32(4, n >>> 0);
  return out;
}

function readU64(b: Uint8Array): number {
  const view = new DataView(b.buffer, b.byteOffset, 8);
  return view.getUint32(0) * 0x100000000 + view.getUint32(4);
}

function buildHeader(h: BackupHeader, salt: Uint8Array, iv: Uint8Array): Uint8Array {
  const epoch = new TextEncoder().encode(h.epochId);
  if (epoch.length > 255) throw new BackupError("UNSUPPORTED", "epoch id too long");
  const parts = [MAGIC, Uint8Array.of(VERSION, POLICY_BYTE[h.policy]), salt, iv, Uint8Array.of(epoch.length), epoch, u64(h.highestSeq)];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Parses the header. Returns the header fields and where the ciphertext starts. */
export function readHeader(file: Uint8Array): { header: BackupHeader; salt: Uint8Array; iv: Uint8Array; headerLength: number } {
  if (file.length < 4 + 2 + 16 + 12 + 1 + 8) throw new BackupError("CORRUPT", "file is too short");
  if (!MAGIC.every((b, i) => file[i] === b)) throw new BackupError("CORRUPT", "not a backup file");
  if (file[4] !== VERSION) throw new BackupError("UNSUPPORTED", "backup format version not supported");
  const policy = file[5] === 1 ? "strong" : file[5] === 2 ? "simple" : null;
  if (!policy) throw new BackupError("CORRUPT", "unknown passphrase policy");
  const salt = file.slice(6, 22);
  const iv = file.slice(22, 34);
  const epochLen = file[34];
  let pos = 35;
  if (file.length < pos + epochLen + 8) throw new BackupError("CORRUPT", "file is truncated");
  const epochId = new TextDecoder().decode(file.subarray(pos, pos + epochLen));
  pos += epochLen;
  const highestSeq = readU64(file.subarray(pos, pos + 8));
  pos += 8;
  return { header: { policy, epochId, highestSeq }, salt, iv, headerLength: pos };
}

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const raw = await argon2id({
    password: passphrase,
    salt,
    ...KDF,
    outputType: "binary",
  });
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptBackup(
  plain: Uint8Array,
  passphrase: string,
  opts: { policy: PassphrasePolicy; epochId: string; highestSeq: number; acceptWeak?: boolean },
): Promise<Uint8Array> {
  const problem = passphraseProblem(passphrase, opts.policy, opts.acceptWeak ?? false);
  if (problem) throw new BackupError("POLICY", problem);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const header = buildHeader({ policy: opts.policy, epochId: opts.epochId, highestSeq: opts.highestSeq }, salt, iv);
  const key = await deriveKey(passphrase, salt);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: header as BufferSource }, key, plain as BufferSource),
  );
  const out = new Uint8Array(header.length + cipher.length);
  out.set(header, 0);
  out.set(cipher, header.length);
  return out;
}

export async function decryptBackup(file: Uint8Array, passphrase: string): Promise<{ plain: Uint8Array; header: BackupHeader }> {
  const { header, salt, iv, headerLength } = readHeader(file);
  const key = await deriveKey(passphrase, salt);
  try {
    const plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: iv as BufferSource, additionalData: file.subarray(0, headerLength) as BufferSource },
        key,
        file.subarray(headerLength) as BufferSource,
      ),
    );
    return { plain, header };
  } catch {
    throw new BackupError("WRONG_PASSWORD", "wrong passphrase, or the file was changed");
  }
}
