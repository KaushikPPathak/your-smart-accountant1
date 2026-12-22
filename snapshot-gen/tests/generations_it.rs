use snapshot_gen::{commit, current, publish, read_generation, stage, version_of};
use std::path::PathBuf;

fn fresh_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("gen-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn publish_makes_the_pointer_and_its_file_match() {
    let d = fresh_dir("match");
    let v = publish(&d, "co-a", b"{\"n\":1}").unwrap();
    assert_eq!(current(&d, "co-a").unwrap().as_deref(), Some(v.as_str()));
    assert_eq!(read_generation(&d, "co-a", &v).unwrap(), b"{\"n\":1}");
    assert_eq!(version_of(b"{\"n\":1}"), v);
}

#[test]
fn a_staged_but_uncommitted_generation_is_invisible() {
    let d = fresh_dir("staged");
    let v1 = publish(&d, "co-a", b"v1").unwrap();
    let _v2 = stage(&d, "co-a", b"v2").unwrap();
    // Interrupted before the commit: the pointer still names v1, and v1 reads back as v1.
    assert_eq!(current(&d, "co-a").unwrap().as_deref(), Some(v1.as_str()));
    assert_eq!(read_generation(&d, "co-a", &v1).unwrap(), b"v1");
}

#[test]
fn a_restart_after_interruption_sees_the_last_commit() {
    let d = fresh_dir("restart");
    let v1 = publish(&d, "co-a", b"v1").unwrap();
    let _ = stage(&d, "co-a", b"v2").unwrap();
    // A half-written pointer temp file from the crashed run must not be read.
    std::fs::write(d.join("fy-snapshot-co-a.current.tmp"), b"garbage").unwrap();
    // "Restart": nothing held in memory; only the folder is read.
    assert_eq!(current(&d, "co-a").unwrap().as_deref(), Some(v1.as_str()));
}

#[test]
fn commit_refuses_a_version_that_was_never_staged() {
    let d = fresh_dir("unstaged");
    let v1 = publish(&d, "co-a", b"v1").unwrap();
    let missing = version_of(b"never written");
    assert!(commit(&d, "co-a", &missing).is_err());
    assert_eq!(current(&d, "co-a").unwrap().as_deref(), Some(v1.as_str()));
}

#[test]
fn a_commit_replaces_the_pointer_and_removes_older_generations() {
    let d = fresh_dir("gc");
    let v1 = publish(&d, "co-a", b"v1").unwrap();
    let v2 = publish(&d, "co-a", b"v2").unwrap();
    assert_ne!(v1, v2);
    assert_eq!(current(&d, "co-a").unwrap().as_deref(), Some(v2.as_str()));
    assert!(!d.join(format!("fy-snapshot-co-a.{v1}.json")).exists());
    assert!(d.join(format!("fy-snapshot-co-a.{v2}.json")).exists());
}

#[test]
fn other_companies_and_the_legacy_file_are_left_alone() {
    let d = fresh_dir("others");
    std::fs::write(d.join("fy-snapshot-co-a.json"), b"legacy").unwrap();
    let _ = publish(&d, "co-b", b"b1").unwrap();
    let _ = publish(&d, "co-b", b"b2").unwrap();
    let _ = publish(&d, "co-a", b"a1").unwrap();
    assert_eq!(std::fs::read(d.join("fy-snapshot-co-a.json")).unwrap(), b"legacy");
    assert!(current(&d, "co-b").unwrap().is_some());
}

#[test]
fn a_bad_company_id_is_refused() {
    let d = fresh_dir("bad");
    assert!(stage(&d, "../x", b"x").is_err());
}

/// Timing only, run on demand: `cargo test --release --test generations_it -- --ignored --nocapture bench`.
/// "Before" is what an unchanged poll cost when the PC read and hashed the whole snapshot;
/// "after" is the pointer read the committed-generation layout uses.
#[test]
#[ignore]
fn bench_unchanged_poll() {
    use std::time::Instant;
    let d = fresh_dir("bench");
    let big = vec![b'x'; 20 * 1024 * 1024];
    let v = publish(&d, "co-b", &big).unwrap();
    let n = 50;
    let t = Instant::now();
    for _ in 0..n {
        let bytes = read_generation(&d, "co-b", &v).unwrap();
        assert_eq!(version_of(&bytes), v);
    }
    let before = t.elapsed() / n;
    let t = Instant::now();
    for _ in 0..n {
        assert_eq!(current(&d, "co-b").unwrap().as_deref(), Some(v.as_str()));
    }
    let after = t.elapsed() / n;
    println!("unchanged poll, 20 MB snapshot: before (read + hash) {before:?}, after (pointer read) {after:?}");
}
