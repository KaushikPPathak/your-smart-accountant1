//! Database key storage, Windows part: DPAPI protector and re-exports from sync-core.

pub use sync_core::keystore::{load_or_create_key, KeyProtector};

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
