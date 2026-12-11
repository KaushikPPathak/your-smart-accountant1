//! Deterministic CBOR (RFC 8949 §4.2), the same rules as `src/lib/p2p/canonical-cbor.ts`.
//!
//! Supported: null, booleans, integers in the JavaScript safe range, text, bytes,
//! arrays and maps with text keys. There is no float type, so amounts can only be
//! whole numbers of paise. Map keys are sorted by encoded bytes (shorter first,
//! then bytewise). The decoder accepts only input that re-encodes to the same bytes.

use std::fmt;

const MAX_SAFE: i64 = (1i64 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Value {
    Null,
    Bool(bool),
    Int(i64),
    Text(String),
    Bytes(Vec<u8>),
    Array(Vec<Value>),
    /// Entries in any order; the encoder sorts them.
    Map(Vec<(String, Value)>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CborError(pub String);

impl fmt::Display for CborError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

fn err<T>(msg: &str) -> Result<T, CborError> {
    Err(CborError(msg.to_string()))
}

fn head(major: u8, n: u64) -> Vec<u8> {
    let m = major << 5;
    if n < 24 {
        vec![m | n as u8]
    } else if n < 0x100 {
        vec![m | 24, n as u8]
    } else if n < 0x10000 {
        vec![m | 25, (n >> 8) as u8, n as u8]
    } else if n < 0x1_0000_0000 {
        let mut v = vec![m | 26];
        v.extend_from_slice(&(n as u32).to_be_bytes());
        v
    } else {
        let mut v = vec![m | 27];
        v.extend_from_slice(&n.to_be_bytes());
        v
    }
}

fn encode_into(v: &Value, out: &mut Vec<u8>) -> Result<(), CborError> {
    match v {
        Value::Null => out.push(0xf6),
        Value::Bool(true) => out.push(0xf5),
        Value::Bool(false) => out.push(0xf4),
        Value::Int(n) => {
            if n.abs() > MAX_SAFE {
                return err("only safe integers are allowed");
            }
            if *n >= 0 {
                out.extend(head(0, *n as u64));
            } else {
                out.extend(head(1, (-1 - *n) as u64));
            }
        }
        Value::Text(s) => {
            out.extend(head(3, s.len() as u64));
            out.extend_from_slice(s.as_bytes());
        }
        Value::Bytes(b) => {
            out.extend(head(2, b.len() as u64));
            out.extend_from_slice(b);
        }
        Value::Array(items) => {
            out.extend(head(4, items.len() as u64));
            for item in items {
                encode_into(item, out)?;
            }
        }
        Value::Map(entries) => {
            let mut encoded: Vec<(Vec<u8>, Vec<u8>)> = Vec::with_capacity(entries.len());
            for (k, val) in entries {
                let mut kb = head(3, k.len() as u64);
                kb.extend_from_slice(k.as_bytes());
                let mut vb = Vec::new();
                encode_into(val, &mut vb)?;
                encoded.push((kb, vb));
            }
            encoded.sort_by(|a, b| a.0.len().cmp(&b.0.len()).then_with(|| a.0.cmp(&b.0)));
            out.extend(head(5, encoded.len() as u64));
            for (kb, vb) in encoded {
                out.extend(kb);
                out.extend(vb);
            }
        }
    }
    Ok(())
}

/// Canonical bytes of a value.
pub fn encode(v: &Value) -> Result<Vec<u8>, CborError> {
    let mut out = Vec::new();
    encode_into(v, &mut out)?;
    Ok(out)
}

struct Reader<'a> {
    b: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], CborError> {
        if self.pos + n > self.b.len() {
            return err("unexpected end of input");
        }
        let s = &self.b[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
}

fn read_head(r: &mut Reader) -> Result<(u8, u64, bool), CborError> {
    let first = r.take(1)?[0];
    let major = first >> 5;
    let info = first & 0x1f;
    if info < 24 {
        return Ok((major, info as u64, true));
    }
    let size = match info {
        24 => 1,
        25 => 2,
        26 => 4,
        27 => 8,
        _ => return err("indefinite or reserved length is not allowed"),
    };
    let bytes = r.take(size)?;
    let mut n: u64 = 0;
    for &x in bytes {
        n = (n << 8) | x as u64;
    }
    let minimal = match size {
        1 => n >= 24,
        2 => n >= 0x100,
        4 => n >= 0x10000,
        _ => n >= 0x1_0000_0000,
    };
    if n > MAX_SAFE as u64 {
        return err("integer outside the safe range");
    }
    Ok((major, n, minimal))
}

fn read_item(r: &mut Reader) -> Result<Value, CborError> {
    let first = *r.b.get(r.pos).ok_or_else(|| CborError("unexpected end of input".into()))?;
    match first {
        0xf6 => {
            r.pos += 1;
            return Ok(Value::Null);
        }
        0xf5 => {
            r.pos += 1;
            return Ok(Value::Bool(true));
        }
        0xf4 => {
            r.pos += 1;
            return Ok(Value::Bool(false));
        }
        _ => {}
    }
    if first >> 5 == 7 {
        return err("floats and other simple values are not allowed");
    }
    let (major, n, minimal) = read_head(r)?;
    if !minimal {
        return err("non-minimal integer encoding");
    }
    match major {
        0 => Ok(Value::Int(n as i64)),
        1 => Ok(Value::Int(-1 - n as i64)),
        2 => Ok(Value::Bytes(r.take(n as usize)?.to_vec())),
        3 => {
            let s = std::str::from_utf8(r.take(n as usize)?).map_err(|_| CborError("invalid UTF-8".into()))?;
            Ok(Value::Text(s.to_string()))
        }
        4 => {
            let mut items = Vec::with_capacity(n as usize);
            for _ in 0..n {
                items.push(read_item(r)?);
            }
            Ok(Value::Array(items))
        }
        5 => {
            let mut entries: Vec<(String, Value)> = Vec::with_capacity(n as usize);
            let mut prev: Option<Vec<u8>> = None;
            for _ in 0..n {
                let key_start = r.pos;
                let (km, kn, kminimal) = read_head(r)?;
                if km != 3 || !kminimal {
                    return err("map keys must be minimal text strings");
                }
                let key_bytes = r.take(kn as usize)?;
                let key = std::str::from_utf8(key_bytes)
                    .map_err(|_| CborError("invalid UTF-8".into()))?
                    .to_string();
                let full_key = r.b[key_start..r.pos].to_vec();
                if let Some(p) = &prev {
                    let ord = p.len().cmp(&full_key.len()).then_with(|| p.cmp(&full_key));
                    if ord != std::cmp::Ordering::Less {
                        return err("map keys are not in canonical order or are duplicated");
                    }
                }
                prev = Some(full_key);
                if entries.iter().any(|(k, _)| *k == key) {
                    return err("duplicate map key");
                }
                let val = read_item(r)?;
                entries.push((key, val));
            }
            Ok(Value::Map(entries))
        }
        _ => err("unsupported major type"),
    }
}

/// Decode canonical bytes. Anything that would not re-encode to the same bytes is rejected.
pub fn decode(bytes: &[u8]) -> Result<Value, CborError> {
    let mut r = Reader { b: bytes, pos: 0 };
    let value = read_item(&mut r)?;
    if r.pos != bytes.len() {
        return err("trailing bytes after value");
    }
    if encode(&value)? != bytes {
        return err("input is not in canonical form");
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn map_key_order_does_not_change_bytes() {
        let a = Value::Map(vec![
            ("b".into(), Value::Int(1)),
            ("a".into(), Value::Text("x".into())),
            ("cc".into(), Value::Array(vec![Value::Int(1), Value::Int(2)])),
        ]);
        let b = Value::Map(vec![
            ("cc".into(), Value::Array(vec![Value::Int(1), Value::Int(2)])),
            ("a".into(), Value::Text("x".into())),
            ("b".into(), Value::Int(1)),
        ]);
        assert_eq!(encode(&a).unwrap(), encode(&b).unwrap());
    }

    #[test]
    fn round_trips_every_supported_type() {
        let v = Value::Map(vec![
            ("n".into(), Value::Null),
            ("t".into(), Value::Bool(true)),
            ("f".into(), Value::Bool(false)),
            ("neg".into(), Value::Int(-5)),
            ("big".into(), Value::Int(1_000_000)),
            ("s".into(), Value::Text("नमस्ते".into())),
            ("by".into(), Value::Bytes(vec![1, 2, 255])),
            ("arr".into(), Value::Array(vec![Value::Int(1), Value::Text("a".into())])),
        ]);
        let bytes = encode(&v).unwrap();
        let back = decode(&bytes).unwrap();
        assert_eq!(encode(&back).unwrap(), bytes);
    }

    #[test]
    fn rejects_unsafe_integers() {
        assert!(encode(&Value::Int(MAX_SAFE + 1)).is_err());
    }

    #[test]
    fn rejects_non_minimal_integer() {
        assert!(decode(&[0x18, 0x05]).is_err());
    }

    #[test]
    fn rejects_keys_out_of_order() {
        // {"b":1,"a":2}
        assert!(decode(&[0xa2, 0x61, 0x62, 0x01, 0x61, 0x61, 0x02]).is_err());
    }

    #[test]
    fn rejects_trailing_bytes() {
        assert!(decode(&[0x01, 0x02]).is_err());
    }
}

#[cfg(test)]
mod parity {
    use super::*;

    /// Byte-for-byte parity with the TypeScript encoder.
    #[test]
    fn matches_typescript_bytes() {
        let v = Value::Map(vec![
            ("voucher_type".into(), Value::Text("sales".into())),
            ("total_paise".into(), Value::Int(590000)),
            ("draft_id".into(), Value::Text("d1".into())),
            ("lines".into(), Value::Array(vec![Value::Int(1), Value::Int(-7), Value::Text("x".into())])),
            ("flag".into(), Value::Bool(true)),
            ("none".into(), Value::Null),
            ("b".into(), Value::Bytes(vec![1, 2, 255])),
        ]);
        let hex: String = encode(&v).unwrap().iter().map(|b| format!("{b:02x}")).collect();
        // Output of encodeCanonical() in src/lib/p2p/canonical-cbor.ts for the same value.
        assert_eq!(
            hex,
            "a76162430102ff64666c6167f5646e6f6e65f6656c696e657383012661786864726166745f69646264316b746f74616c5f70616973651a000900b06c766f75636865725f747970656573616c6573"
        );
    }
}
