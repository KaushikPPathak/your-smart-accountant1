use std::path::PathBuf;
use sync_component::cbor::Value;
use sync_component::inbox::{self, InboxError, Outcome, PhoneAnswer, GAP_ALERT_AFTER_MS};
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
const T0: u64 = 1_000_000;

fn temp_db(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("inbox-{}-{}.db", name, std::process::id()));
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{}", p.display(), ext));
    }
    p
}

/// A signed message at a given sequence number (seq = from_seq = to_seq).
fn at(seq: i64, msg_type: &str, draft: &str, total: i64) -> (Envelope, Vec<u8>) {
    let id = format!("msg-{seq}-{draft}-{total}");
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

fn recv(s: &mut Store, e: &Envelope, sig: &[u8], now: u64) -> inbox::ReceiveResult {
    inbox::receive(s, &HashVerifier, e, sig, now).unwrap()
}

#[test]
fn in_order_message_is_applied_at_once() {
    let mut s = Store::open(&temp_db("inorder"), &KEY).unwrap();
    let (e, sig) = at(1, "VOUCHER", "d1", 100);
    let r = recv(&mut s, &e, &sig, T0);
    assert_eq!(r.outcome, Outcome::New);
    assert_eq!(r.receipt.receiver_last_contiguous, 1);
    assert_eq!(r.receipt.acked_msg_id, e.msg_id);
}

#[test]
fn message_ahead_of_a_gap_is_buffered_then_drains_in_order() {
    let mut s = Store::open(&temp_db("drain"), &KEY).unwrap();
    let (e2, sig2) = at(2, "VOUCHER", "d2", 200);
    let r2 = recv(&mut s, &e2, &sig2, T0);
    assert_eq!(r2.outcome, Outcome::Buffered);
    assert_eq!(r2.receipt.receiver_last_contiguous, 0);
    assert!(s.voucher("d2").unwrap().is_none(), "buffered message is not applied yet");
    assert_eq!(s.buffered_count().unwrap(), 1);

    let (e1, sig1) = at(1, "VOUCHER", "d1", 100);
    let r1 = recv(&mut s, &e1, &sig1, T0 + 1);
    assert_eq!(r1.outcome, Outcome::New);
    assert_eq!(r1.receipt.receiver_last_contiguous, 2, "the buffered message was applied too");
    assert!(s.voucher("d2").unwrap().is_some());
    assert_eq!(s.buffered_count().unwrap(), 0);
}

#[test]
fn edit_that_arrives_before_its_original_waits_then_applies() {
    let mut s = Store::open(&temp_db("edit-first"), &KEY).unwrap();
    let (edit, esig) = at(2, "EDIT", "d3", 999);
    assert_eq!(recv(&mut s, &edit, &esig, T0).outcome, Outcome::Buffered);
    let (orig, osig) = at(1, "VOUCHER", "d3", 100);
    recv(&mut s, &orig, &osig, T0 + 1);
    assert_eq!(s.voucher("d3").unwrap().unwrap().voucher.payload_hash, hash_hex(&edit));
}

#[test]
fn edit_during_review_is_rejected_and_voucher_is_unchanged() {
    let mut s = Store::open(&temp_db("review"), &KEY).unwrap();
    let (e, sig) = at(1, "VOUCHER", "d4", 100);
    recv(&mut s, &e, &sig, T0);
    let before = s.voucher("d4").unwrap().unwrap().voucher.payload_hash;
    inbox::review(&mut s, "d4", T0).unwrap();
    let (edit, esig) = at(2, "EDIT", "d4", 999);
    let r = recv(&mut s, &edit, &esig, T0 + 1);
    assert_eq!(r.outcome, Outcome::Rejected("REVIEW_IN_PROGRESS"));
    assert_eq!(s.voucher("d4").unwrap().unwrap().voucher.payload_hash, before);
}

#[test]
fn repeat_is_reacknowledged_for_the_original_and_stored_once() {
    let mut s = Store::open(&temp_db("dup"), &KEY).unwrap();
    let (e, sig) = at(1, "VOUCHER", "d5", 100);
    recv(&mut s, &e, &sig, T0);
    let again = recv(&mut s, &e, &sig, T0 + 1);
    assert_eq!(again.outcome, Outcome::Duplicate);
    assert_eq!(again.receipt.acked_msg_id, e.msg_id);
    assert!(inbox::pending_decisions(&s).unwrap().is_empty());
}

#[test]
fn duplicate_is_still_recognised_after_a_restart() {
    let path = temp_db("restart");
    let (e, sig) = at(1, "VOUCHER", "d6", 100);
    {
        let mut s = Store::open(&path, &KEY).unwrap();
        recv(&mut s, &e, &sig, T0);
    }
    let mut s = Store::open(&path, &KEY).unwrap();
    assert_eq!(recv(&mut s, &e, &sig, T0 + 1).outcome, Outcome::Duplicate);
}

#[test]
fn unverified_message_stores_nothing() {
    let mut s = Store::open(&temp_db("tamper"), &KEY).unwrap();
    let (mut e, sig) = at(1, "VOUCHER", "d7", 100);
    e.payload[0] ^= 0x01;
    assert!(matches!(inbox::receive(&mut s, &HashVerifier, &e, &sig, T0), Err(InboxError::Protocol(_))));
    assert!(s.voucher("d7").unwrap().is_none());
}

#[test]
fn posting_queues_a_decision_that_survives_restart_until_removed() {
    let path = temp_db("decision");
    let (e, sig) = at(1, "VOUCHER", "d8", 100);
    {
        let mut s = Store::open(&path, &KEY).unwrap();
        recv(&mut s, &e, &sig, T0);
        inbox::review(&mut s, "d8", T0).unwrap();
        inbox::begin_post(&mut s, "d8", T0).unwrap();
        assert_eq!(inbox::next_expected_number(&s).unwrap(), 1);
        inbox::commit_post(&mut s, "d8", 1, &hash_hex(&e)).unwrap();
    }
    let s = Store::open(&path, &KEY).unwrap();
    let decisions = inbox::pending_decisions(&s).unwrap();
    assert_eq!(decisions.len(), 1);
    assert_eq!(decisions[0].decision, "POSTED");
    s.remove_decision(decisions[0].id).unwrap();
    assert!(inbox::pending_decisions(&s).unwrap().is_empty());
}

#[test]
fn gap_is_reported_only_after_ten_minutes() {
    let mut s = Store::open(&temp_db("gap-alert"), &KEY).unwrap();
    let (e3, sig3) = at(3, "VOUCHER", "d9", 1);
    recv(&mut s, &e3, &sig3, T0);
    assert!(inbox::open_gaps(&mut s, T0 + 1).unwrap().is_empty());
    let gaps = inbox::open_gaps(&mut s, T0 + GAP_ALERT_AFTER_MS).unwrap();
    assert_eq!(gaps.len(), 1);
    assert_eq!(gaps[0].missing_from, 1);
}

#[test]
fn gap_cannot_be_written_off_while_the_phone_holds_the_message() {
    let mut s = Store::open(&temp_db("held"), &KEY).unwrap();
    let (e2, sig2) = at(2, "VOUCHER", "d10", 1);
    recv(&mut s, &e2, &sig2, T0);
    assert!(matches!(inbox::close_gap(&mut s, "phone-1", "epoch-1", PhoneAnswer::Holds, T0 + 1), Err(InboxError::GapHeldByPhone)));
    assert_eq!(s.buffered_count().unwrap(), 1, "nothing changed");
}

#[test]
fn gap_is_written_off_when_the_phone_does_not_hold_it_and_later_messages_apply() {
    let mut s = Store::open(&temp_db("writeoff"), &KEY).unwrap();
    let (e2, sig2) = at(2, "VOUCHER", "d11", 1);
    recv(&mut s, &e2, &sig2, T0);
    inbox::close_gap(&mut s, "phone-1", "epoch-1", PhoneAnswer::DoesNotHold, T0 + 1).unwrap();
    assert!(s.voucher("d11").unwrap().is_some(), "the buffered message applied after the write-off");
    assert!(s.audit_actions().unwrap().contains(&"GAP_WRITTEN_OFF".to_string()));
}

#[test]
fn unreachable_phone_needs_the_word_confirm() {
    let mut s = Store::open(&temp_db("confirm"), &KEY).unwrap();
    let (e2, sig2) = at(2, "VOUCHER", "d12", 1);
    recv(&mut s, &e2, &sig2, T0);
    assert!(matches!(
        inbox::close_gap(&mut s, "phone-1", "epoch-1", PhoneAnswer::Unreachable { typed: "yes".into() }, T0 + 1),
        Err(InboxError::ConfirmRequired)
    ));
    inbox::close_gap(&mut s, "phone-1", "epoch-1", PhoneAnswer::Unreachable { typed: "CONFIRM".into() }, T0 + 2).unwrap();
    let audit = s.audit_actions().unwrap();
    assert!(audit.contains(&"GAP_WRITTEN_OFF".to_string()));
}

#[test]
fn message_for_a_written_off_range_is_a_late_arrival_and_is_flagged() {
    let mut s = Store::open(&temp_db("late"), &KEY).unwrap();
    let (e2, sig2) = at(2, "VOUCHER", "d13", 1);
    recv(&mut s, &e2, &sig2, T0);
    inbox::close_gap(&mut s, "phone-1", "epoch-1", PhoneAnswer::DoesNotHold, T0 + 1).unwrap();
    let (late, lsig) = at(1, "VOUCHER", "late", 5);
    let r = recv(&mut s, &late, &lsig, T0 + 2);
    assert_eq!(r.outcome, Outcome::LateArrival);
    assert!(s.audit_actions().unwrap().contains(&"LATE_ARRIVAL".to_string()));
}

#[test]
fn full_buffer_refuses_without_acknowledgement_and_raises_an_alert() {
    let mut s = Store::open(&temp_db("full"), &KEY).unwrap();
    // Fill the buffer with messages ahead of seq 1. Each is acknowledged while there is room.
    for i in 0..inbox::BUFFER_MAX_MESSAGES {
        let seq = i + 2;
        let (e, sig) = at(seq, "VOUCHER", &format!("f{seq}"), 1);
        assert_eq!(recv(&mut s, &e, &sig, T0).outcome, Outcome::Buffered);
    }
    let (extra, esig) = at(inbox::BUFFER_MAX_MESSAGES + 2, "VOUCHER", "overflow", 1);
    assert!(matches!(inbox::receive(&mut s, &HashVerifier, &extra, &esig, T0), Err(InboxError::BufferFull)));
    assert_eq!(s.buffered_count().unwrap(), inbox::BUFFER_MAX_MESSAGES);
    assert!(s.alerts().unwrap().iter().any(|(k, _)| k == "BUFFER_FULL"));
}

/// A message as older phones queued it: the draft ID is only inside draft_json.
fn old_format(seq: i64, draft: &str, total: i64) -> (Envelope, Vec<u8>) {
    let id = format!("old-{seq}-{draft}");
    let json = format!(r#"{{"id":"{draft}","kind":"entry","snap":{{"companyId":"co-1","total":{total}}}}}"#);
    let payload = Value::Map(vec![("draft_json".into(), Value::Text(json))]);
    build_envelope(
        &EnvelopeFields { msg_id: &id, msg_type: "VOUCHER", device_id: "phone-1", epoch_id: "epoch-1", seq, from_seq: seq, to_seq: seq },
        &payload,
        &HashSigner,
    )
}

#[test]
fn old_format_queued_draft_is_accepted_using_its_draft_json_id() {
    let mut s = Store::open(&temp_db("oldfmt"), &KEY).unwrap();
    let (e, sig) = old_format(1, "draft-old-1", 500);
    let r = recv(&mut s, &e, &sig, T0);
    assert_eq!(r.outcome, Outcome::New);
    assert_eq!(r.receipt.acked_msg_id, e.msg_id);
    assert_eq!(r.receipt.receiver_last_contiguous, 1);
}

#[test]
fn old_format_message_does_not_block_later_messages() {
    let mut s = Store::open(&temp_db("oldfmt-seq"), &KEY).unwrap();
    let (e1, s1) = old_format(1, "draft-old-1", 500);
    let (e2, s2) = at(2, "VOUCHER", "draft-new-2", 700);
    assert_eq!(recv(&mut s, &e1, &s1, T0).outcome, Outcome::New);
    let r2 = recv(&mut s, &e2, &s2, T0);
    assert_eq!(r2.outcome, Outcome::New);
    assert_eq!(r2.receipt.receiver_last_contiguous, 2);
}

#[test]
fn resend_after_restart_is_a_duplicate_with_a_fresh_ack_and_no_second_voucher() {
    let path = temp_db("restart-dup");
    let (e, sig) = old_format(1, "draft-old-1", 500);
    {
        let mut s = Store::open(&path, &KEY).unwrap();
        assert_eq!(recv(&mut s, &e, &sig, T0).outcome, Outcome::New);
    }
    // Restart: the PC has the voucher, but the phone never saw the ack and resends.
    let mut s = Store::open(&path, &KEY).unwrap();
    let r = recv(&mut s, &e, &sig, T0 + 1);
    assert_eq!(r.outcome, Outcome::Duplicate);
    assert_eq!(r.receipt.acked_msg_id, e.msg_id);
    assert_eq!(r.receipt.receiver_last_contiguous, 1);
}

#[test]
fn message_with_neither_draft_id_nor_draft_json_id_is_still_refused() {
    let mut s = Store::open(&temp_db("nofield"), &KEY).unwrap();
    let payload = Value::Map(vec![("draft_json".into(), Value::Text("{\"kind\":\"entry\"}".into()))]);
    let (e, sig) = build_envelope(
        &EnvelopeFields { msg_id: "bad-1", msg_type: "VOUCHER", device_id: "phone-1", epoch_id: "epoch-1", seq: 1, from_seq: 1, to_seq: 1 },
        &payload,
        &HashSigner,
    );
    assert!(matches!(inbox::receive(&mut s, &HashVerifier, &e, &sig, T0), Err(InboxError::Protocol(_))));
}
