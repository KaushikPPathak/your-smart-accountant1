use std::path::PathBuf;
use sync_component::store::{Store, StoredVoucher};
use sync_component::voucher_state::{self as vs, new_voucher};

fn temp_db(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("sync-store-{}-{}.db", name, std::process::id()));
    let _ = std::fs::remove_file(&p);
    let _ = std::fs::remove_file(p.with_extension("db-wal"));
    let _ = std::fs::remove_file(p.with_extension("db-shm"));
    p
}

const KEY: [u8; 32] = [42u8; 32];

fn voucher(draft: &str) -> StoredVoucher {
    StoredVoucher {
        draft_id: draft.into(),
        device_id: "phone-1".into(),
        epoch_id: "epoch-1".into(),
        seq: 1,
        payload: vec![0xa0],
        voucher: new_voucher("hash-1"),
    }
}

#[test]
fn a_voucher_survives_reopen_with_the_right_key() {
    let path = temp_db("reopen");
    {
        let s = Store::open(&path, &KEY).unwrap();
        s.insert_voucher(&voucher("d1")).unwrap();
    }
    let s = Store::open(&path, &KEY).unwrap();
    assert_eq!(s.voucher("d1").unwrap().unwrap().voucher.payload_hash, "hash-1");
}

#[test]
fn a_wrong_key_is_refused() {
    let path = temp_db("wrongkey");
    Store::open(&path, &KEY).unwrap().insert_voucher(&voucher("d1")).unwrap();
    assert!(Store::open(&path, &[7u8; 32]).is_err());
}

#[test]
fn the_file_is_not_readable_as_plain_sqlite() {
    let path = temp_db("encrypted");
    Store::open(&path, &KEY).unwrap().insert_voucher(&voucher("d1")).unwrap();
    let head = std::fs::read(&path).unwrap();
    assert!(!head.starts_with(b"SQLite format 3"));
}

#[test]
fn posting_writes_voucher_number_and_decision_together() {
    let path = temp_db("post");
    let mut s = Store::open(&path, &KEY).unwrap();
    s.insert_voucher(&voucher("d1")).unwrap();
    s.transition("d1", |v, _| vs::start_review(v, 1)).unwrap();
    s.transition("d1", |v, _| vs::begin_post(v, 2)).unwrap();
    let hash = "hash-1".to_string();
    let done = s.transition("d1", |v, p| vs::commit_post(v, p, 1, &hash)).unwrap();
    assert_eq!(done.voucher.official_number, Some(1));
    assert_eq!(s.posted_numbers().unwrap().max(), Some(1));
    let decisions = s.pending_decisions().unwrap();
    assert_eq!(decisions.len(), 1);
    assert_eq!(decisions[0].decision, "POSTED");
    assert_eq!(decisions[0].official_number, Some(1));
}

#[test]
fn a_refused_step_writes_nothing() {
    let path = temp_db("refused");
    let mut s = Store::open(&path, &KEY).unwrap();
    s.insert_voucher(&voucher("d1")).unwrap();
    s.transition("d1", |v, _| vs::start_review(v, 1)).unwrap();
    s.transition("d1", |v, _| vs::begin_post(v, 2)).unwrap();
    // Number 2 is a gap on an empty register: refused, so nothing may be written.
    let hash = "hash-1".to_string();
    assert!(s.transition("d1", |v, p| vs::commit_post(v, p, 2, &hash)).is_err());
    assert_eq!(s.voucher("d1").unwrap().unwrap().voucher.state, vs::State::Posting);
    assert!(s.posted_numbers().unwrap().max().is_none());
    assert!(s.pending_decisions().unwrap().is_empty());
}

#[test]
fn a_decision_is_removed_once_acknowledged() {
    let path = temp_db("ack");
    let mut s = Store::open(&path, &KEY).unwrap();
    s.insert_voucher(&voucher("d1")).unwrap();
    s.transition("d1", |v, _| vs::discard(v)).unwrap();
    let d = s.pending_decisions().unwrap();
    assert_eq!(d[0].decision, "DISCARDED");
    s.remove_decision(d[0].id).unwrap();
    assert!(s.pending_decisions().unwrap().is_empty());
}
