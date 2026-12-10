// Deterministic CBOR (RFC 8949 §4.2) for the P2P sync protocol.
//
// Supported: null, booleans, integers (safe range), text strings, byte strings,
// arrays and maps with text keys. Floats are rejected on purpose: every amount
// is an integer count of paise, so a float is always a bug.
//
// Map keys are sorted by their encoded bytes (shorter first, then bytewise),
// so the same value always produces the same bytes on every device.

export type CborValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | CborValue[]
  | { [key: string]: CborValue };

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

export class CborError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CborError";
  }
}

function head(major: number, n: number): number[] {
  const m = major << 5;
  if (!Number.isSafeInteger(n) || n < 0) throw new CborError("head value out of range");
  if (n < 24) return [m | n];
  if (n < 0x100) return [m | 24, n];
  if (n < 0x10000) return [m | 25, n >> 8, n & 0xff];
  if (n < 0x100000000) return [m | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const hi = Math.floor(n / 0x100000000);
  const lo = n >>> 0;
  return [m | 27, (hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff,
    (lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff];
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encodeInto(v: CborValue): Uint8Array {
  if (v === null) return Uint8Array.of(0xf6);
  if (v === true) return Uint8Array.of(0xf5);
  if (v === false) return Uint8Array.of(0xf4);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new CborError("only safe integers are allowed");
    return v >= 0 ? Uint8Array.from(head(0, v)) : Uint8Array.from(head(1, -1 - v));
  }
  if (typeof v === "string") {
    const b = enc.encode(v);
    return concat([Uint8Array.from(head(3, b.length)), b]);
  }
  if (v instanceof Uint8Array) return concat([Uint8Array.from(head(2, v.length)), v]);
  if (Array.isArray(v)) {
    return concat([Uint8Array.from(head(4, v.length)), ...v.map(encodeInto)]);
  }
  if (typeof v === "object") {
    const entries = Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => ({ key: enc.encode(k), value: encodeInto((v as Record<string, CborValue>)[k]) }));
    entries.sort((a, b) => a.key.length - b.key.length || compareBytes(a.key, b.key));
    const parts: Uint8Array[] = [Uint8Array.from(head(5, entries.length))];
    for (const e of entries) {
      parts.push(Uint8Array.from(head(3, e.key.length)), e.key, e.value);
    }
    return concat(parts);
  }
  throw new CborError(`unsupported type: ${typeof v}`);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** Canonical bytes of a value. Keys with value `undefined` are omitted. */
export function encodeCanonical(v: CborValue): Uint8Array {
  return encodeInto(v);
}

type Reader = { bytes: Uint8Array; pos: number };

function readHead(r: Reader): { major: number; n: number; minimal: boolean } {
  if (r.pos >= r.bytes.length) throw new CborError("unexpected end of input");
  const first = r.bytes[r.pos++];
  const major = first >> 5;
  const info = first & 0x1f;
  if (info < 24) return { major, n: info, minimal: true };
  const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : -1;
  if (size < 0) throw new CborError("indefinite or reserved length is not allowed");
  if (r.pos + size > r.bytes.length) throw new CborError("unexpected end of input");
  let n = 0;
  for (let i = 0; i < size; i++) n = n * 256 + r.bytes[r.pos++];
  const minimal = size === 1 ? n >= 24 : size === 2 ? n >= 0x100 : size === 4 ? n >= 0x10000 : n >= 0x100000000;
  if (!Number.isSafeInteger(n)) throw new CborError("integer outside the safe range");
  return { major, n, minimal };
}

function readItem(r: Reader): CborValue {
  const start = r.pos;
  if (r.pos >= r.bytes.length) throw new CborError("unexpected end of input");
  const first = r.bytes[r.pos];
  if (first === 0xf6) { r.pos++; return null; }
  if (first === 0xf5) { r.pos++; return true; }
  if (first === 0xf4) { r.pos++; return false; }
  if ((first >> 5) === 7) throw new CborError("floats and other simple values are not allowed");
  const { major, n, minimal } = readHead(r);
  if (!minimal) throw new CborError("non-minimal integer encoding");
  switch (major) {
    case 0:
      return n;
    case 1:
      return -1 - n;
    case 2: {
      if (r.pos + n > r.bytes.length) throw new CborError("unexpected end of input");
      const out = r.bytes.slice(r.pos, r.pos + n);
      r.pos += n;
      return out;
    }
    case 3: {
      if (r.pos + n > r.bytes.length) throw new CborError("unexpected end of input");
      const s = dec.decode(r.bytes.subarray(r.pos, r.pos + n));
      r.pos += n;
      return s;
    }
    case 4: {
      const arr: CborValue[] = [];
      for (let i = 0; i < n; i++) arr.push(readItem(r));
      return arr;
    }
    case 5: {
      const obj: Record<string, CborValue> = {};
      let prevKey: Uint8Array | null = null;
      for (let i = 0; i < n; i++) {
        const keyStart = r.pos;
        const kh = readHead(r);
        if (kh.major !== 3 || !kh.minimal) throw new CborError("map keys must be minimal text strings");
        if (r.pos + kh.n > r.bytes.length) throw new CborError("unexpected end of input");
        const keyBytes = r.bytes.slice(keyStart, r.pos + kh.n);
        const key = dec.decode(r.bytes.subarray(r.pos, r.pos + kh.n));
        r.pos += kh.n;
        if (prevKey && compareKeyOrder(prevKey, keyBytes) >= 0) {
          throw new CborError("map keys are not in canonical order or are duplicated");
        }
        prevKey = keyBytes;
        if (Object.prototype.hasOwnProperty.call(obj, key)) throw new CborError("duplicate map key");
        obj[key] = readItem(r);
      }
      return obj;
    }
    default:
      throw new CborError("unsupported major type");
  }
  void start;
}

function compareKeyOrder(a: Uint8Array, b: Uint8Array): number {
  return a.length - b.length || compareBytes(a, b);
}

/**
 * Decode canonical bytes. Anything that would not re-encode to the same bytes
 * is rejected, so a receiver never accepts a non-canonical payload.
 */
export function decodeCanonical(bytes: Uint8Array): CborValue {
  const r: Reader = { bytes, pos: 0 };
  const value = readItem(r);
  if (r.pos !== bytes.length) throw new CborError("trailing bytes after value");
  const again = encodeCanonical(value);
  if (compareBytes(again, bytes) !== 0 || again.length !== bytes.length) {
    throw new CborError("input is not in canonical form");
  }
  return value;
}
