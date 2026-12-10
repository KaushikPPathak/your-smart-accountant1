use std::path::PathBuf;
use sync_component::cbor::Value;
use sync_component::inbox::{self, InboxError, Outcome};
use sync_component::protocol::{build_envelope, sha256, Envelope, EnvelopeFields, Signer, Verifier};
use sync_component::store::Store;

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

const KEY: [u8; 32] = [9u8; 32];

fn temp_db(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("inbox-{}-{}.db", name, std::process::id()));
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{}", p.display(), ext));
    }
    p
}

static SEQ: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

fn msg(msg_type: &str, draft: &str, total: i64) -> (Envelope, Vec<u8>) {
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let id = format!("msg-{seq}");
    let payload = Value::Map(vec![
        ("draft_id".into(), Value::Text(draft.into())),
        ("total_paise".into(), Value::Int(total)),
    ]);
    build_envelope(
        &EnvelopeFields { msg_id: &id, msg_type, device_id: "phone-1", epoch_id: "epoch-1", seq, from_seq: seq, to_seq: seq },
        &payload,
        &HashSigner,
    )
}

fn hash_hex(e: &Envelope) -> String {
    e.payload_hash.iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn new_voucher_is_stored_and_acknowledged() {
    let mut s = Store::open(&temp_db("new"), &KEY).unwrap();
    let (e, sig) = msg("VOUCHER", "d1", 100);
    let r = inbox::receive(&mut s, &HashVerifier, &e, &sig).unwrap();
    assert_eq!(r.outcome, Outcome::New);
    assert_eq!(r.receipt.acked_msg_id, e.msg_id);
    assert_eq!(s.voucher("d1").unwrap().unwrap().voucher.state, sync_component::voucher_state::State::Received);
}

#[test]
fn repeat_is_reacknowledged_for_the_original_and_stored_once() {
    let mut s = Store::open(&temp_db("dup"), &KEY).unwrap();
    let (e, sig) = msg("VOUCHER", "d2", 100);
    inbox::receive(&mut s, &HashVerifier, &e, &sig).unwrap();
    let again = inbox::receive(&mut s, &HashVerifier, &e, &sig).unwrap();
    assert_eq!(again.outcome, Outcome::Duplicate);
    assert_eq!(again.receipt.acked_msg_id, e.msg_id);
    assert!(inbox::pending_decisions(&s).unwrap().is_empty());
}

#[test]
fn duplicate_is_still_recognised_after_a_restart() {
    let path = temp_db("restart");
    let (e, sig) = msg("VOUCHER", "d3", 100);
    {
        let mut s = Store::open(&path, &KEY).unwrap();
        inbox::receive(&mut s, &HashVerifier, &e, &sig).unwrap();
    }
    let mut s = Store::open(&path, &KEY).unwrap();
    let again = inbox::receive(&mut s, &HashVerifier, &e, &sig).unwrap();
    assert_eq!(again.outcome, Outcome::Duplicate);
}

#[test]
fn unverified_message_stores_nothing() {
    let mut s = Store::open(&temp_db("tamper"), &KEY).unwrap();
    let (mut e, sig) = msg("VOUCHER", "d4", 100);
    e.payload[0] ^= 0x01;
    assert!(matches!(inbox::receive(&mut s, &HashVerifier, &e, &sig), Err(InboxError::Protocol(_))));
    assert!(s.voucher("d4").unwrap().is_none());
}

#[test]
fn edit_during_review_is_rejected_and_voucher_is_unchanged() {
    let mut s = Store::open(&temp_db("review"), &KEY).unwrap();
    let (e, sig) = msg("VOUCHER", "d5", 100);
    inbox::receive(&mut s, &HashVerifier, &e, &sig).unwrap();
    let before = s.voucher("d5").unwrap().unwrap().voucher.payload_hash;
    inbox::review(&mut s, "d5", 1).unwrap();
    let (edit, esig) = msg("EDIT", "d5", 999);
    let r = inbox::receive(&mut s, &HashVerifier, &edit, &esig).unwrap();
    assert_eq!(r.outcome, Outcome::Rejected("REVIEW_IN_PROGRESS"));
    assert_eq!(s.voucher("d5").unwrap().unwrap().voucher.payload_hash, before);
}

#[test]
fn edit_to_a_received_voucher_is_applied() {
    let mut s = Store::open(&temp_db("edit"), &KEY).unwrap();
    let (e, sig) = msg("VOUCHER", "d6", 100);
    inbox::receive(&mut s, &HashVerifier, &e, &sig).unwrap();
    let (edit, esig) = msg("EDIT", "d6", 250);
    let r = inbox::receive(&mut s, &HashVerifier, &edit, &esig).unwrap();
    assert_eq!(r.outcome, Outcome::Edited);
    assert_eq!(s.voucher("d6").unwrap().unwrap().voucher.payload_hash, hash_hex(&edit));
}

#[test]
fn posting_queues_a_decision_that_survives_restart_until_removed() {
    let path = temp_db("decision");
    let (e, sig) = msg("VOUCHER", "d7", 100);
    {
        let mut s = Store::open(&path, &KEY).unwrap();
        inbox::receive(&mut s, &HashVerifier, &e, &sig).unwrap();
        inbox::review(&mut s, "d7", 1).unwrap();
        inbox::begin_post(&mut s, "d7", 2).unwrap();
        assert_eq!(inbox::next_expected_number(&s).unwrap(), 1);
        inbox::commit_post(&mut s, "d7", 1, &hash_hex(&e)).unwrap();
    }
    let mut s = Store::open(&path, &KEY).unwrap();
    let decisions = inbox::pending_decisions(&s).unwrap();
    assert_eq!(decisions.len(), 1);
    assert_eq!(decisions[0].decision, "POSTED");
    assert_eq!(decisions[0].official_number, Some(1));
    s.remove_decision(decisions[0].id).unwrap();
    assert!(inbox::pending_decisions(&s).unwrap().is_empty());
}

#[test]
fn edit_after_posting_is_rejected() {
    let mut s = Store::open(&temp_db("posted-edit"), &KEY).unwrap();
    let (e, sig) = msg("VOUCHER", "d8", 100);
    inbox::receive(&mut s, &HashVerifier, &e, &sig).unwrap();
    inbox::review(&mut s, "d8", 1).unwrap();
    inbox::begin_post(&mut s, "d8", 2).unwrap();
    inbox::commit_post(&mut s, "d8", 1, &hash_hex(&e)).unwrap();
    let (edit, esig) = msg("EDIT", "d8", 5);
    let r = inbox::receive(&mut s, &HashVerifier, &edit, &esig).unwrap();
    assert_eq!(r.outcome, Outcome::Rejected("POSTED"));
}

#[test]
fn edit_for_an_unknown_voucher_is_refused_and_leaves_no_trace() {
    let mut s = Store::open(&temp_db("unknown"), &KEY).unwrap();
    let (edit, esig) = msg("EDIT", "nope", 5);
    assert!(matches!(inbox::receive(&mut s, &HashVerifier, &edit, &esig), Err(InboxError::UnknownDraft)));
    // The seen record was written inside the rolled-back transaction, so the same message can be tried again.
    assert!(matches!(inbox::receive(&mut s, &HashVerifier, &edit, &esig), Err(InboxError::UnknownDraft)));
}

#[test]
fn the_sequence_number_is_kept_and_never_goes_down() {
    let mut s = Store::open(&temp_db("seq"), &KEY).unwrap();
    let (e1, sig1) = msg("VOUCHER", "d9", 1);
    let (e2, sig2) = msg("VOUCHER", "d10", 2);
    inbox::receive(&mut s, &HashVerifier, &e2, &sig2).unwrap();
    let r = inbox::receive(&mut s, &HashVerifier, &e1, &sig1).unwrap();
    assert!(r.receipt.receiver_last_contiguous >= e2.to_seq);
}
