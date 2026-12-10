//! The database key, kept wrapped on disk (design v9). The key is random, made
//! once, and stored only in protected form. Protection is injected through
//! `KeyProtector`: DPAPI (current user) on Windows, and a test stand-in elsewhere.

use ring::rand::{SecureRandom, SystemRandom};
use std::path::Path;

pub trait KeyProtector {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String>;
    fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String>;
}

/// Read the wrapped key at `path`, or create a new random key and wrap it there.
pub fn load_or_create_key(path: &Path, protector: &dyn KeyProtector) -> Result<[u8; 32], String> {
    if path.exists() {
        let wrapped = std::fs::read(path).map_err(|e| format!("read key: {e}"))?;
        let plain = protector.unprotect(&wrapped)?;
        return plain.try_into().map_err(|_| "stored key has the wrong length".to_string());
    }
    let mut key = [0u8; 32];
    SystemRandom::new().fill(&mut key).map_err(|_| "no random source".to_string())?;
    let wrapped = protector.protect(&key)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("create key folder: {e}"))?;
    }
    std::fs::write(path, &wrapped).map_err(|e| format!("write key: {e}"))?;
    Ok(key)
}

#[cfg(windows)]
pub struct DpapiProtector;

#[cfg(windows)]
impl KeyProtector for DpapiProtector {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        crate::dpapi::protect(plain)
    }
    fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String> {
        crate::dpapi::unprotect(wrapped)
    }
}
