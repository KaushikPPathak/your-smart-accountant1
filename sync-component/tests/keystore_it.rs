//! Key file logic, with a stand-in protector (the real DPAPI one is tested on Windows).
use std::path::PathBuf;
use sync_component::keystore::{load_or_create_key, KeyProtector};

/// Reversible but not secure: enough to check the file never holds the plain key.
struct XorProtector;
impl KeyProtector for XorProtector {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        Ok(plain.iter().map(|b| b ^ 0x5a).collect())
    }
    fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String> {
        Ok(wrapped.iter().map(|b| b ^ 0x5a).collect())
    }
}

struct BrokenProtector;
impl KeyProtector for BrokenProtector {
    fn protect(&self, _: &[u8]) -> Result<Vec<u8>, String> {
        Err("no protection available".into())
    }
    fn unprotect(&self, _: &[u8]) -> Result<Vec<u8>, String> {
        Err("cannot unprotect".into())
    }
}

fn dir(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("keystore-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    p
}

#[test]
fn key_is_created_once_and_reloaded() {
    let d = dir("reload");
    let path = d.join("db.key");
    let first = load_or_create_key(&path, &XorProtector).unwrap();
    let second = load_or_create_key(&path, &XorProtector).unwrap();
    assert_eq!(first, second);
    assert_ne!(first, [0u8; 32]);
}

#[test]
fn key_file_does_not_contain_the_plain_key() {
    let d = dir("plain");
    let path = d.join("db.key");
    let key = load_or_create_key(&path, &XorProtector).unwrap();
    let on_disk = std::fs::read(&path).unwrap();
    assert_eq!(on_disk.len(), 32);
    assert_ne!(on_disk, key.to_vec());
}

#[test]
fn protection_failure_creates_no_key_file() {
    let d = dir("fail");
    let path = d.join("db.key");
    assert!(load_or_create_key(&path, &BrokenProtector).is_err());
    assert!(!path.exists());
}

#[test]
fn wrong_length_key_is_refused() {
    let d = dir("len");
    std::fs::create_dir_all(&d).unwrap();
    let path = d.join("db.key");
    std::fs::write(&path, [1u8, 2, 3]).unwrap();
    assert!(load_or_create_key(&path, &XorProtector).is_err());
}
