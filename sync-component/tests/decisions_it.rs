use std::path::PathBuf;
use sync_component::cbor::Value;
use sync_component::decisions::{self, PcIdentity};
use sync_component::inbox;
use sync_component::protocol::{self, build_envelope, sha256, EnvelopeFields, Receipt, Signer, Verifier};
use sync_component::store::Store;

const KEY: [u8; 32] = [5u8; 32];
const PC: &str = "pc-1";
const PHONE: &str = "phone-1";

/// Stand-in signature: SHA-256 of the signed bytes. Only known devices verify.
struct Hash;
impl Signer for Hash {
    fn sign(&self, m: &[u8]) -> Vec<u8> {
        sha256(m).to_vec()
    }
}
impl Verifier for Hash {
    fn verify(&self, device: &str, sig: &[u8], m: &[u8]) -> bool {
        (device == PC || device == PHONE) && sig == sha256(m)
    }
}

fn temp_db(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("decisions-{}-{}.db", name, std::process::id()));
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{}", p.display(), ext));
    }
    p
}

fn pc() -> PcIdentity {
    PcIdentity { device_id: PC.into(), epoch_id: "pc-epoch".into() }
}

/// A voucher posted on the PC, so a POSTED decision is queued.
fn posted_store(path: &PathBuf, draft: &str) -> Store {
    let mut s = Store::open(path, &KEY).unwrap();
    let payload = Value::Map(vec![("draft_id".into(), Value::Text(draft.into()))]);
    let (e, sig) = build_envelope(
        &EnvelopeFields { msg_id: &format!("m-{draft}"), msg_type: "VOUCHER", device_id: PHONE, epoch_id: "e", seq: 1, from_seq: 1, to_seq: 1 },
        &payload,
        &Hash,
    );
    inbox::receive(&mut s, &Hash, &e, &sig, 1).unwrap();
    inbox::review(&mut s, draft, 1).unwrap();
    inbox::begin_post(&mut s, draft, 1).unwrap();
    let hash: String = e.payload_hash.iter().map(|x| format!("{x:02x}")).collect();
    inbox::commit_post(&mut s, draft, 1, &hash).unwrap();
    s
}

fn phone_receipt(env_msg_id: &str, hash: [u8; 32], seq: i64) -> (Receipt, Vec<u8>) {
    let r = Receipt {
        receipt_id: "r1".into(),
        acked_msg_id: env_msg_id.into(),
        acked_hash: hash,
        acked_from_seq: seq,
        acked_to_seq: seq,
        receiver_last_contiguous: seq,
    };
    let sig = protocol::sign_receipt(&r, &Hash);
    (r, sig)
}

#[test]
fn a_posted_decision_is_sent_as_a_signed_message_with_its_content() {
    let path = temp_db("send");
    let mut s = posted_store(&path, "d1");
    let msgs = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap();
    assert_eq!(msgs.len(), 1);
    let (env, sig) = &msgs[0];
    let payload = protocol::verify_envelope(env, sig, &Hash).unwrap();
    let Value::Map(entries) = payload else { panic!("payload is a map") };
    let get = |k: &str| entries.iter().find(|(x, _)| x == k).map(|(_, v)| v.clone()).unwrap();
    assert_eq!(get("draft_id"), Value::Text("d1".into()));
    assert_eq!(get("decision"), Value::Text("POSTED".into()));
    assert_eq!(get("official_number"), Value::Int(1));
    assert_eq!(env.msg_type, "DECISION");
}

#[test]
fn an_unacknowledged_decision_is_resent_with_the_same_message_id_and_sequence() {
    let path = temp_db("resend");
    let mut s = posted_store(&path, "d2");
    let first = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap();
    let second = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap();
    assert_eq!(first[0].0.msg_id, second[0].0.msg_id);
    assert_eq!(first[0].0.seq, second[0].0.seq);
    assert_eq!(first[0].0.payload, second[0].0.payload);
}

#[test]
fn a_valid_signed_receipt_removes_the_decision() {
    let path = temp_db("ack");
    let mut s = posted_store(&path, "d3");
    let (env, _) = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap().remove(0);
    let (r, sig) = phone_receipt(&env.msg_id, env.payload_hash, env.seq);
    assert!(decisions::accept_receipt(&mut s, &r, &sig, &Hash, PHONE).unwrap());
    assert!(inbox::pending_decisions(&s).unwrap().is_empty());
}

#[test]
fn a_receipt_with_a_bad_signature_does_not_remove_the_decision() {
    let path = temp_db("badsig");
    let mut s = posted_store(&path, "d4");
    let (env, _) = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap().remove(0);
    let (r, _) = phone_receipt(&env.msg_id, env.payload_hash, env.seq);
    assert!(!decisions::accept_receipt(&mut s, &r, &[0u8; 32], &Hash, PHONE).unwrap());
    assert_eq!(inbox::pending_decisions(&s).unwrap().len(), 1);
}

#[test]
fn a_receipt_from_a_device_that_is_not_the_phone_does_not_remove_the_decision() {
    let path = temp_db("otherdev");
    let mut s = posted_store(&path, "d5");
    let (env, _) = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap().remove(0);
    let (r, sig) = phone_receipt(&env.msg_id, env.payload_hash, env.seq);
    assert!(!decisions::accept_receipt(&mut s, &r, &sig, &Hash, "phone-2").unwrap());
    assert_eq!(inbox::pending_decisions(&s).unwrap().len(), 1);
}

#[test]
fn a_receipt_for_different_content_does_not_remove_the_decision() {
    let path = temp_db("wronghash");
    let mut s = posted_store(&path, "d6");
    let (env, _) = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap().remove(0);
    let (r, sig) = phone_receipt(&env.msg_id, [0xee; 32], env.seq);
    assert!(!decisions::accept_receipt(&mut s, &r, &sig, &Hash, PHONE).unwrap());
    assert_eq!(inbox::pending_decisions(&s).unwrap().len(), 1);
}

#[test]
fn an_unacknowledged_decision_is_still_resent_after_a_restart() {
    let path = temp_db("restart");
    let first_id = {
        let mut s = posted_store(&path, "d7");
        decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap()[0].0.msg_id.clone()
    };
    let mut s = Store::open(&path, &KEY).unwrap();
    let again = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap();
    assert_eq!(again[0].0.msg_id, first_id);
}

#[test]
fn a_discarded_decision_carries_no_number() {
    let path = temp_db("discard");
    let mut s = Store::open(&path, &KEY).unwrap();
    let payload = Value::Map(vec![("draft_id".into(), Value::Text("d8".into()))]);
    let (e, sig) = build_envelope(
        &EnvelopeFields { msg_id: "m-d8", msg_type: "VOUCHER", device_id: PHONE, epoch_id: "e", seq: 1, from_seq: 1, to_seq: 1 },
        &payload,
        &Hash,
    );
    inbox::receive(&mut s, &Hash, &e, &sig, 1).unwrap();
    inbox::discard(&mut s, "d8").unwrap();
    let (env, sig) = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap().remove(0);
    let Value::Map(entries) = protocol::verify_envelope(&env, &sig, &Hash).unwrap() else { panic!() };
    assert!(entries.iter().any(|(k, v)| k == "official_number" && *v == Value::Null));
}

#[test]
fn a_receipt_signature_is_tied_to_its_content() {
    let r = Receipt {
        receipt_id: "r".into(),
        acked_msg_id: "m".into(),
        acked_hash: [1; 32],
        acked_from_seq: 1,
        acked_to_seq: 1,
        receiver_last_contiguous: 1,
    };
    let sig = protocol::sign_receipt(&r, &Hash);
    assert!(protocol::verify_receipt(&r, &sig, &Hash, PHONE));
    let changed = Receipt { acked_to_seq: 9, ..r.clone() };
    assert!(!protocol::verify_receipt(&changed, &sig, &Hash, PHONE));
}
