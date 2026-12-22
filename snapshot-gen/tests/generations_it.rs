use snapshot_gen::{commit, current, generation_name, publish, read_generation, stage, version_of};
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

#[test]
fn repeated_edits_and_syncs_keep_the_folder_bounded() {
    let d = fresh_dir("bounded");
    let big = vec![b'a'; 1024 * 1024];
    for i in 0..300u32 {
        let mut bytes = big.clone();
        bytes[0] = (i % 251) as u8;
        bytes[1] = (i / 251) as u8;
        let _ = publish(&d, "co-b", &bytes).unwrap();
        // Syncs between edits read the pointer only; they must not add files.
        let _ = current(&d, "co-b").unwrap();
    }
    let company_files: Vec<_> = std::fs::read_dir(&d)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with("fy-snapshot-co-b."))
        .collect();
    assert_eq!(company_files.len(), 2, "one pointer and one generation, got {company_files:?}");
    let bytes_on_disk: u64 = std::fs::read_dir(&d).unwrap().flatten().map(|e| e.metadata().unwrap().len()).sum();
    assert!(bytes_on_disk < 2 * 1024 * 1024 + 1024, "about one snapshot on disk, got {bytes_on_disk} bytes");
}

#[test]
fn interrupted_stages_and_temporary_files_are_removed_at_the_next_commit() {
    let d = fresh_dir("leftovers");
    for i in 0..5u8 {
        let _ = stage(&d, "co-l", &[i; 16]).unwrap();
    }
    std::fs::write(d.join("fy-snapshot-co-l.current.tmp"), b"half").unwrap();
    std::fs::write(d.join("fy-snapshot-co-l.abc.json.tmp"), b"half").unwrap();
    let v = publish(&d, "co-l", b"final").unwrap();
    let left: Vec<_> = std::fs::read_dir(&d)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with("fy-snapshot-co-l."))
        .collect();
    let mut expected = vec![format!("fy-snapshot-co-l.{v}.json"), "fy-snapshot-co-l.current".to_string()];
    expected.sort();
    let mut got = left.clone();
    got.sort();
    assert_eq!(got, expected);
}

#[test]
fn a_reader_mid_transfer_keeps_its_file_and_the_current_generation_survives() {
    use std::io::Read;
    let d = fresh_dir("transfer");
    let old = publish(&d, "co-t", b"old books").unwrap();
    // A transfer opens the old generation and is still reading it when the next publish commits.
    let mut open = std::fs::File::open(d.join(generation_name("co-t", &old))).unwrap();
    let new = publish(&d, "co-t", b"new books").unwrap();
    let mut body = Vec::new();
    open.read_to_end(&mut body).unwrap();
    assert_eq!(body, b"old books", "the open transfer reads the bytes it started with");
    assert_eq!(current(&d, "co-t").unwrap().as_deref(), Some(new.as_str()));
    assert_eq!(read_generation(&d, "co-t", &new).unwrap(), b"new books");
}

#[test]
fn republishing_an_earlier_content_keeps_that_generation_current() {
    let d = fresh_dir("revert");
    let a = publish(&d, "co-v", b"A").unwrap();
    let b = publish(&d, "co-v", b"B").unwrap();
    let a_again = publish(&d, "co-v", b"A").unwrap();
    assert_eq!(a, a_again);
    assert_eq!(current(&d, "co-v").unwrap().as_deref(), Some(a.as_str()));
    assert_eq!(read_generation(&d, "co-v", &a).unwrap(), b"A");
    assert!(!d.join(generation_name("co-v", &b)).exists());
}

#[test]
fn a_cleanup_failure_never_blocks_a_publish() {
    let d = fresh_dir("stuck");
    let _ = publish(&d, "co-x", b"one").unwrap();
    // A directory with a generation-shaped name cannot be removed as a file; the publish still succeeds.
    let stuck_version = version_of(b"stuck");
    std::fs::create_dir_all(d.join(generation_name("co-x", &stuck_version))).unwrap();
    let v = publish(&d, "co-x", b"two").unwrap();
    assert_eq!(current(&d, "co-x").unwrap().as_deref(), Some(v.as_str()));
}
