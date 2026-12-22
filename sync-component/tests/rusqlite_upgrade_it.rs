//! Upgrade check for the sync store: a database written by rusqlite 0.32 must
//! open under rusqlite 0.41 with pending work intact, no duplicate sends on
//! retry, and acknowledgements that persist across a restart.
//!
//! Step 1 (old lockfile): `SYNC_FIXTURE_OUT=/path/fixture.db cargo test --test rusqlite_upgrade_it -- --ignored make_fixture`
//! Step 2 (new lockfile): `SYNC_FIXTURE_IN=/path/fixture.db cargo test --test rusqlite_upgrade_it`
//!
//! The fixture is never committed. Each test works on a fresh copy.

use std::path::PathBuf;
use sync_component::cbor::Value;
use sync_component::decisions::{self, PcIdentity};
use sync_component::inbox;
use sync_component::protocol::{self, build_envelope, sha256, EnvelopeFields, Receipt, Signer, Verifier};
use sync_component::store::Store;

const KEY: [u8; 32] = [9u8; 32];
const PC: &str = "pc-1";
const PHONE: &str = "phone-1";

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

fn pc() -> PcIdentity {
    PcIdentity { device_id: PC.into(), epoch_id: "pc-epoch".into() }
}

/// Receives and posts one voucher, which queues a POSTED decision.
fn post_voucher(s: &mut Store, draft: &str, seq: i64) {
    let payload = Value::Map(vec![("draft_id".into(), Value::Text(draft.into()))]);
    let (e, sig) = build_envelope(
        &EnvelopeFields { msg_id: &format!("m-{draft}"), msg_type: "VOUCHER", device_id: PHONE, epoch_id: "e", seq, from_seq: seq, to_seq: seq },
        &payload,
        &Hash,
    );
    inbox::receive(s, &Hash, &e, &sig, 1).unwrap();
    inbox::review(s, draft, 1).unwrap();
    inbox::begin_post(s, draft, 1).unwrap();
    let hash: String = e.payload_hash.iter().map(|x| format!("{x:02x}")).collect();
    inbox::commit_post(s, draft, seq as u64, &hash).unwrap();
}

fn copy_fixture(name: &str) -> PathBuf {
    let src = PathBuf::from(std::env::var("SYNC_FIXTURE_IN").expect("set SYNC_FIXTURE_IN"));
    let mut dst = std::env::temp_dir();
    dst.push(format!("upgrade-{}-{}.db", name, std::process::id()));
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{}", dst.display(), ext));
    }
    std::fs::copy(&src, &dst).unwrap();
    dst
}

/// Writes the fixture with the current (old) lockfile. Ignored by default.
#[test]
#[ignore]
fn make_fixture() {
    let out = PathBuf::from(std::env::var("SYNC_FIXTURE_OUT").expect("set SYNC_FIXTURE_OUT"));
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{}", out.display(), ext));
    }
    let mut s = Store::open(&out, &KEY).unwrap();
    post_voucher(&mut s, "d1", 1); // posted, decision still pending
    post_voucher(&mut s, "d2", 2); // posted, decision sent and acknowledged
    let sent = s.pending_decisions().unwrap();
    let d2 = sent.iter().find(|d| d.draft_id == "d2").unwrap().id;
    s.mark_decision_sent(d2, "msg-d2", 1, &[1u8; 32]).unwrap();
    let r = Receipt {
        receipt_id: "r-d2".into(),
        acked_msg_id: "msg-d2".into(),
        acked_hash: [1u8; 32],
        acked_from_seq: 1,
        acked_to_seq: 1,
        receiver_last_contiguous: 1,
    };
    let sig = protocol::sign_receipt(&r, &Hash);
    assert!(decisions::accept_receipt(&mut s, &r, &sig, &Hash, PHONE).unwrap(), "fixture ack must be accepted");
    s.next_out_seq("decisions").unwrap();
    drop(s);
}

#[test]
fn fixture_state_survives_the_upgrade_and_restart() {
    let path = copy_fixture("state");
    {
        let s = Store::open(&path, &KEY).unwrap();
        assert!(s.voucher("d1").unwrap().is_some(), "posted voucher d1 must exist");
        assert!(s.voucher("d2").unwrap().is_some(), "posted voucher d2 must exist");
        let pending: Vec<String> = s.pending_decisions().unwrap().into_iter().map(|d| d.draft_id).collect();
        assert_eq!(pending, vec!["d1".to_string()], "only d1 should still be pending");
    }
    let s = Store::open(&path, &KEY).unwrap();
    let pending: Vec<String> = s.pending_decisions().unwrap().into_iter().map(|d| d.draft_id).collect();
    assert_eq!(pending, vec!["d1".to_string()], "pending decision must survive a restart");
}

#[test]
fn retries_reuse_the_same_message_and_do_not_duplicate() {
    let path = copy_fixture("retry");
    let mut s = Store::open(&path, &KEY).unwrap();
    let first = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap();
    assert_eq!(first.len(), 1, "one pending decision, one message");
    let first_id = s.pending_decisions().unwrap()[0].msg_id.clone();
    drop(s);

    // Restart, then retry: same msg_id, no second decision row.
    let mut s = Store::open(&path, &KEY).unwrap();
    let second = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap();
    assert_eq!(second.len(), 1, "retry resends the same single message");
    let rows = s.pending_decisions().unwrap();
    assert_eq!(rows.len(), 1, "retry must not create a duplicate decision");
    assert_eq!(rows[0].msg_id, first_id, "retry must reuse the msg_id");
}

#[test]
fn acknowledgement_reaches_the_store_and_persists() {
    let path = copy_fixture("ack");
    let mut s = Store::open(&path, &KEY).unwrap();
    let msgs = decisions::outbound_messages(&mut s, &pc(), &Hash).unwrap();
    let (env, _sig) = &msgs[0];
    let r = Receipt {
        receipt_id: "r1".into(),
        acked_msg_id: env.msg_id.clone(),
        acked_hash: env.payload_hash,
        acked_from_seq: env.from_seq,
        acked_to_seq: env.to_seq,
        receiver_last_contiguous: env.to_seq,
    };
    let sig = protocol::sign_receipt(&r, &Hash);
    assert!(decisions::accept_receipt(&mut s, &r, &sig, &Hash, PHONE).unwrap(), "receipt must be accepted");
    assert!(s.pending_decisions().unwrap().is_empty(), "acked decision leaves the queue");
    drop(s);

    let s = Store::open(&path, &KEY).unwrap();
    assert!(s.pending_decisions().unwrap().is_empty(), "acknowledgement must survive a restart");
}
