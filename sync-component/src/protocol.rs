//! Envelopes, receipts and duplicate detection (design v5.2 §4). Same rules as
//! `src/lib/p2p/protocol.ts`. Signing and verification are injected, so this
//! module does no I/O.

use crate::cbor::{self, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const PROTOCOL_VERSION: i64 = 1;

pub trait Signer {
    fn sign(&self, message: &[u8]) -> Vec<u8>;
}

pub trait Verifier {
    fn verify(&self, device_id: &str, signature: &[u8], message: &[u8]) -> bool;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Envelope {
    pub v: i64,
    pub msg_id: String,
    pub msg_type: String,
    pub device_id: String,
    pub epoch_id: String,
    pub seq: i64,
    pub from_seq: i64,
    pub to_seq: i64,
    pub payload: Vec<u8>,
    pub payload_hash: [u8; 32],
    pub sig_alg: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolError {
    pub reason: &'static str,
    pub message: String,
}

fn perr<T>(reason: &'static str, message: &str) -> Result<T, ProtocolError> {
    Err(ProtocolError { reason, message: message.to_string() })
}

pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(bytes);
    h.finalize().into()
}

fn envelope_body(e: &Envelope) -> Value {
    Value::Map(vec![
        ("v".into(), Value::Int(e.v)),
        ("msg_id".into(), Value::Text(e.msg_id.clone())),
        ("msg_type".into(), Value::Text(e.msg_type.clone())),
        ("device_id".into(), Value::Text(e.device_id.clone())),
        ("epoch_id".into(), Value::Text(e.epoch_id.clone())),
        ("seq".into(), Value::Int(e.seq)),
        ("from_seq".into(), Value::Int(e.from_seq)),
        ("to_seq".into(), Value::Int(e.to_seq)),
        ("payload".into(), Value::Bytes(e.payload.clone())),
        ("payload_hash".into(), Value::Bytes(e.payload_hash.to_vec())),
        ("sig_alg".into(), Value::Text(e.sig_alg.clone())),
    ])
}

pub struct EnvelopeFields<'a> {
    pub msg_id: &'a str,
    pub msg_type: &'a str,
    pub device_id: &'a str,
    pub epoch_id: &'a str,
    pub seq: i64,
    pub from_seq: i64,
    pub to_seq: i64,
}

/// Build a signed envelope around a canonical payload.
pub fn build_envelope(f: &EnvelopeFields, payload_value: &Value, signer: &dyn Signer) -> (Envelope, Vec<u8>) {
    let payload = cbor::encode(payload_value).expect("payload must be encodable");
    let envelope = Envelope {
        v: PROTOCOL_VERSION,
        msg_id: f.msg_id.into(),
        msg_type: f.msg_type.into(),
        device_id: f.device_id.into(),
        epoch_id: f.epoch_id.into(),
        seq: f.seq,
        from_seq: f.from_seq,
        to_seq: f.to_seq,
        payload_hash: sha256(&payload),
        payload,
        sig_alg: "ed25519".into(),
    };
    let signature = signer.sign(&cbor::encode(&envelope_body(&envelope)).expect("body encodable"));
    (envelope, signature)
}

/// Check signature, payload hash and canonical payload. Returns the decoded payload.
pub fn verify_envelope(e: &Envelope, signature: &[u8], verifier: &dyn Verifier) -> Result<Value, ProtocolError> {
    if e.v != PROTOCOL_VERSION {
        return perr("VERSION", "unsupported protocol version");
    }
    if e.sig_alg != "ed25519" {
        return perr("SIG_ALG", "unsupported signature algorithm");
    }
    let body = cbor::encode(&envelope_body(e)).map_err(|_| ProtocolError { reason: "BODY", message: "body not encodable".into() })?;
    if !verifier.verify(&e.device_id, signature, &body) {
        return perr("SIGNATURE", "signature does not verify");
    }
    if sha256(&e.payload) != e.payload_hash {
        return perr("PAYLOAD_HASH", "payload does not match its hash");
    }
    cbor::decode(&e.payload).map_err(|_| ProtocolError { reason: "NON_CANONICAL", message: "payload is not canonical CBOR".into() })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    pub receipt_id: String,
    pub acked_msg_id: String,
    pub acked_hash: [u8; 32],
    pub acked_from_seq: i64,
    pub acked_to_seq: i64,
    pub receiver_last_contiguous: i64,
}

/// Outbox row as the sender holds it.
pub struct OutboxRow<'a> {
    pub msg_id: &'a str,
    pub is_sent: bool,
    pub payload_hash: [u8; 32],
    pub from_seq: i64,
    pub to_seq: i64,
}

/// Sender-side checks of a receipt against its outbox row (design §4).
pub fn receipt_matches_outbox(r: &Receipt, row: &OutboxRow) -> bool {
    row.is_sent
        && r.acked_msg_id == row.msg_id
        && r.acked_hash == row.payload_hash
        && r.acked_from_seq <= row.from_seq
        && r.acked_to_seq >= row.to_seq
}

/// The signed part of a receipt.
pub fn receipt_body(r: &Receipt) -> Value {
    Value::Map(vec![
        ("receipt_id".into(), Value::Text(r.receipt_id.clone())),
        ("acked_msg_id".into(), Value::Text(r.acked_msg_id.clone())),
        ("acked_hash".into(), Value::Bytes(r.acked_hash.to_vec())),
        ("acked_from_seq".into(), Value::Int(r.acked_from_seq)),
        ("acked_to_seq".into(), Value::Int(r.acked_to_seq)),
        ("receiver_last_contiguous".into(), Value::Int(r.receiver_last_contiguous)),
    ])
}

/// Sign a receipt with the receiving device's key.
pub fn sign_receipt(r: &Receipt, signer: &dyn Signer) -> Vec<u8> {
    signer.sign(&cbor::encode(&receipt_body(r)).expect("receipt encodable"))
}

/// Check a receipt was signed by the device that claims to have sent it.
pub fn verify_receipt(r: &Receipt, signature: &[u8], verifier: &dyn Verifier, receiver_device: &str) -> bool {
    let body = match cbor::encode(&receipt_body(r)) {
        Ok(b) => b,
        Err(_) => return false,
    };
    verifier.verify(receiver_device, signature, &body)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeenRecord {
    pub msg_id: String,
    pub payload_hash: [u8; 32],
    pub from_seq: i64,
    pub to_seq: i64,
}

pub enum Recorded {
    New,
    Duplicate(SeenRecord),
}

/// seen_versions: a message is a duplicate only if (draft_id, payload_hash) was seen before (design §4).
#[derive(Default)]
pub struct SeenVersions {
    rows: HashMap<(String, [u8; 32]), SeenRecord>,
}

impl SeenVersions {
    pub fn record(&mut self, draft_id: &str, rec: SeenRecord) -> Recorded {
        let key = (draft_id.to_string(), rec.payload_hash);
        if let Some(existing) = self.rows.get(&key) {
            return Recorded::Duplicate(existing.clone());
        }
        self.rows.insert(key, rec);
        Recorded::New
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Stand-in for Ed25519: the "signature" is the SHA-256 of the signed bytes.
    struct HashSigner;
    impl Signer for HashSigner {
        fn sign(&self, m: &[u8]) -> Vec<u8> {
            sha256(m).to_vec()
        }
    }
    struct HashVerifier;
    impl Verifier for HashVerifier {
        fn verify(&self, _d: &str, sig: &[u8], m: &[u8]) -> bool {
            sig == sha256(m)
        }
    }

    fn fields(seq: i64) -> (String, String) {
        (format!("msg-{seq}"), "phone-1".into())
    }

    fn payload(draft: &str, total: i64) -> Value {
        Value::Map(vec![
            ("draft_id".into(), Value::Text(draft.into())),
            ("total_paise".into(), Value::Int(total)),
        ])
    }

    fn make(seq: i64, draft: &str, total: i64) -> (Envelope, Vec<u8>) {
        let (msg_id, device) = fields(seq);
        build_envelope(
            &EnvelopeFields { msg_id: &msg_id, msg_type: "VOUCHER", device_id: &device, epoch_id: "epoch-1", seq, from_seq: seq, to_seq: seq },
            &payload(draft, total),
            &HashSigner,
        )
    }

    #[test]
    fn signed_envelope_verifies_and_returns_payload() {
        let (e, sig) = make(1, "d1", 590000);
        let p = verify_envelope(&e, &sig, &HashVerifier).unwrap();
        assert_eq!(p, payload("d1", 590000));
    }

    #[test]
    fn changed_payload_fails_the_signature_check() {
        let (mut e, sig) = make(1, "d1", 100);
        e.payload = cbor::encode(&payload("d2", 100)).unwrap();
        e.payload_hash = sha256(&e.payload);
        assert_eq!(verify_envelope(&e, &sig, &HashVerifier).unwrap_err().reason, "SIGNATURE");
    }

    #[test]
    fn signed_non_canonical_payload_is_rejected() {
        // {"b":1,"a":2} with keys out of order, signed correctly.
        let payload = vec![0xa2, 0x61, 0x62, 0x01, 0x61, 0x61, 0x02];
        let mut e = Envelope {
            v: 1, msg_id: "m".into(), msg_type: "VOUCHER".into(), device_id: "phone-1".into(),
            epoch_id: "epoch-1".into(), seq: 1, from_seq: 1, to_seq: 1,
            payload_hash: sha256(&payload), payload: payload.clone(), sig_alg: "ed25519".into(),
        };
        let sig = HashSigner.sign(&cbor::encode(&envelope_body(&e)).unwrap());
        e.payload_hash = sha256(&payload);
        assert_eq!(verify_envelope(&e, &sig, &HashVerifier).unwrap_err().reason, "NON_CANONICAL");
    }

    #[test]
    fn receipt_must_match_the_outbox_row() {
        let hash = [7u8; 32];
        let row = OutboxRow { msg_id: "m1", is_sent: true, payload_hash: hash, from_seq: 1, to_seq: 3 };
        let good = Receipt { receipt_id: "r".into(), acked_msg_id: "m1".into(), acked_hash: hash, acked_from_seq: 1, acked_to_seq: 3, receiver_last_contiguous: 3 };
        assert!(receipt_matches_outbox(&good, &row));
        let wrong_hash = Receipt { acked_hash: [9u8; 32], ..good.clone() };
        assert!(!receipt_matches_outbox(&wrong_hash, &row));
        let short_range = Receipt { acked_from_seq: 2, ..good.clone() };
        assert!(!receipt_matches_outbox(&short_range, &row));
        let not_sent = OutboxRow { is_sent: false, ..row };
        assert!(!receipt_matches_outbox(&good, &not_sent));
    }

    #[test]
    fn same_draft_same_hash_is_duplicate_and_new_hash_is_new() {
        let mut seen = SeenVersions::default();
        let rec = SeenRecord { msg_id: "m1".into(), payload_hash: [1u8; 32], from_seq: 5, to_seq: 5 };
        assert!(matches!(seen.record("draft-A", rec.clone()), Recorded::New));
        match seen.record("draft-A", SeenRecord { msg_id: "m2".into(), ..rec.clone() }) {
            Recorded::Duplicate(orig) => assert_eq!(orig.msg_id, "m1"),
            Recorded::New => panic!("expected duplicate"),
        }
        assert!(matches!(seen.record("draft-A", SeenRecord { payload_hash: [2u8; 32], ..rec }), Recorded::New));
    }
}

/// Wire form of an envelope (the same map that is signed, without the signature).
pub fn envelope_to_value(e: &Envelope) -> Value {
    envelope_body(e)
}

pub(crate) fn field<'a>(m: &'a [(String, Value)], k: &str) -> Option<&'a Value> {
    m.iter().find(|(x, _)| x == k).map(|(_, v)| v)
}

fn text_field(m: &[(String, Value)], k: &str) -> Result<String, ProtocolError> {
    match field(m, k) {
        Some(Value::Text(t)) => Ok(t.clone()),
        _ => perr("WIRE", "missing or non-text field"),
    }
}

fn int_field(m: &[(String, Value)], k: &str) -> Result<i64, ProtocolError> {
    match field(m, k) {
        Some(Value::Int(i)) => Ok(*i),
        _ => perr("WIRE", "missing or non-integer field"),
    }
}

pub(crate) fn bytes_field(m: &[(String, Value)], k: &str) -> Result<Vec<u8>, ProtocolError> {
    match field(m, k) {
        Some(Value::Bytes(b)) => Ok(b.clone()),
        _ => perr("WIRE", "missing or non-bytes field"),
    }
}

pub(crate) fn hash_field(m: &[(String, Value)], k: &str) -> Result<[u8; 32], ProtocolError> {
    bytes_field(m, k)?.try_into().or_else(|_| perr("WIRE", "hash is not 32 bytes"))
}

/// Parse an envelope from its wire map. Signature checking happens in `verify_envelope`.
pub fn envelope_from_value(v: &Value) -> Result<Envelope, ProtocolError> {
    let m = match v {
        Value::Map(m) => m,
        _ => return perr("WIRE", "envelope is not a map"),
    };
    Ok(Envelope {
        v: int_field(m, "v")?,
        msg_id: text_field(m, "msg_id")?,
        msg_type: text_field(m, "msg_type")?,
        device_id: text_field(m, "device_id")?,
        epoch_id: text_field(m, "epoch_id")?,
        seq: int_field(m, "seq")?,
        from_seq: int_field(m, "from_seq")?,
        to_seq: int_field(m, "to_seq")?,
        payload: bytes_field(m, "payload")?,
        payload_hash: hash_field(m, "payload_hash")?,
        sig_alg: text_field(m, "sig_alg")?,
    })
}

/// Parse a receipt from its wire map (the signed body).
pub fn receipt_from_value(v: &Value) -> Result<Receipt, ProtocolError> {
    let m = match v {
        Value::Map(m) => m,
        _ => return perr("WIRE", "receipt is not a map"),
    };
    Ok(Receipt {
        receipt_id: text_field(m, "receipt_id")?,
        acked_msg_id: text_field(m, "acked_msg_id")?,
        acked_hash: hash_field(m, "acked_hash")?,
        acked_from_seq: int_field(m, "acked_from_seq")?,
        acked_to_seq: int_field(m, "acked_to_seq")?,
        receiver_last_contiguous: int_field(m, "receiver_last_contiguous")?,
    })
}
