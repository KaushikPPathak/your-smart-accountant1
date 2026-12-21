//! A device's identity on disk: created once, with its private key protected by
//! the platform's `KeyProtector`. Used by the PC program and the phone app.

use crate::cbor::{self, Value};
use crate::identity::Identity;
use crate::keystore::KeyProtector;
use crate::protocol::bytes_field;
use std::fs;
use std::path::Path;

fn damaged() -> String {
    "identity file is damaged".to_string()
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("create folder: {e}"))?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes).map_err(|e| format!("write: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("save: {e}"))
}

/// Protects the private key of an identity file saved before protection existed
/// (a plain PKCS#8 key). Returns true when the file was rewritten. The new copy is
/// checked to open to the same key before the old file is replaced.
pub fn upgrade_identity_protection(path: &Path, protector: &dyn KeyProtector) -> Result<bool, String> {
    if !path.exists() {
        return Ok(false);
    }
    let bytes = fs::read(path).map_err(|e| format!("read identity: {e}"))?;
    let m = match cbor::decode(&bytes).map_err(|_| damaged())? {
        Value::Map(m) => m,
        _ => return Err(damaged()),
    };
    let cert = bytes_field(&m, "cert").map_err(|_| damaged())?;
    let stored = bytes_field(&m, "pkcs8").map_err(|_| damaged())?;
    if protector.is_protected(&stored) {
        return Ok(false);
    }
    let pkcs8 = stored;
    let wrapped = protector.protect(&pkcs8)?;
    if protector.unprotect(&wrapped)? != pkcs8 {
        return Err("protected identity key does not open to the same key".into());
    }
    let out = cbor::encode(&Value::Map(vec![
        ("cert".into(), Value::Bytes(cert)),
        ("pkcs8".into(), Value::Bytes(wrapped)),
    ]))
    .map_err(|_| "identity not encodable".to_string())?;
    write_atomic(path, &out)?;
    Ok(true)
}

/// Load the identity stored at `path`, or create one and store it there.
pub fn load_identity(path: &Path, protector: &dyn KeyProtector, name: &str) -> Result<Identity, String> {
    if path.exists() {
        let bytes = fs::read(path).map_err(|e| format!("read identity: {e}"))?;
        let m = match cbor::decode(&bytes).map_err(|_| damaged())? {
            Value::Map(m) => m,
            _ => return Err(damaged()),
        };
        let cert = bytes_field(&m, "cert").map_err(|_| damaged())?;
        let wrapped = bytes_field(&m, "pkcs8").map_err(|_| damaged())?;
        let pkcs8 = protector.unprotect(&wrapped)?;
        return Identity::from_parts(cert, pkcs8);
    }
    let id = Identity::generate(name).map_err(|e| format!("make identity: {e}"))?;
    let wrapped = protector.protect(id.pkcs8())?;
    let bytes = cbor::encode(&Value::Map(vec![
        ("cert".into(), Value::Bytes(id.cert_der.clone())),
        ("pkcs8".into(), Value::Bytes(wrapped)),
    ]))
    .map_err(|_| "identity not encodable".to_string())?;
    write_atomic(path, &bytes)?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Test protector: "K1" marker plus reversed bytes. Like the phone protector, it
    /// accepts a stored value without the marker as a plain legacy key.
    struct Marked;
    impl KeyProtector for Marked {
        fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
            let mut out = b"K1".to_vec();
            out.extend(plain.iter().rev());
            Ok(out)
        }
        fn unprotect(&self, stored: &[u8]) -> Result<Vec<u8>, String> {
            match stored.strip_prefix(b"K1") {
                Some(rest) => Ok(rest.iter().rev().copied().collect()),
                None => Ok(stored.to_vec()),
            }
        }
        fn is_protected(&self, stored: &[u8]) -> bool {
            stored.starts_with(b"K1")
        }
    }

    fn temp_file(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("sa-identity-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir.join("identity.cbor")
    }

    fn write_legacy(path: &Path, id: &Identity) {
        let bytes = cbor::encode(&Value::Map(vec![
            ("cert".into(), Value::Bytes(id.cert_der.clone())),
            ("pkcs8".into(), Value::Bytes(id.pkcs8().to_vec())),
        ]))
        .unwrap();
        write_atomic(path, &bytes).unwrap();
    }

    #[test]
    fn legacy_plain_key_is_rewrapped_and_still_loads_the_same_identity() {
        let path = temp_file("legacy");
        let id = Identity::generate("phone").unwrap();
        write_legacy(&path, &id);

        assert!(upgrade_identity_protection(&path, &Marked).unwrap());

        let m = match cbor::decode(&fs::read(&path).unwrap()).unwrap() {
            Value::Map(m) => m,
            _ => panic!("not a map"),
        };
        let stored = bytes_field(&m, "pkcs8").unwrap();
        assert!(Marked.is_protected(&stored));
        assert_ne!(stored, id.pkcs8());

        let loaded = load_identity(&path, &Marked, "phone").unwrap();
        assert_eq!(loaded.pkcs8(), id.pkcs8());
        assert_eq!(loaded.cert_der, id.cert_der);
    }

    #[test]
    fn upgrade_does_nothing_once_protected_or_when_missing() {
        let path = temp_file("twice");
        assert!(!upgrade_identity_protection(&path, &Marked).unwrap());
        let id = Identity::generate("phone").unwrap();
        write_legacy(&path, &id);
        assert!(upgrade_identity_protection(&path, &Marked).unwrap());
        assert!(!upgrade_identity_protection(&path, &Marked).unwrap());
    }

    #[test]
    fn new_identity_is_created_protected() {
        let path = temp_file("fresh");
        load_identity(&path, &Marked, "phone").unwrap();
        let m = match cbor::decode(&fs::read(&path).unwrap()).unwrap() {
            Value::Map(m) => m,
            _ => panic!("not a map"),
        };
        assert!(Marked.is_protected(&bytes_field(&m, "pkcs8").unwrap()));
    }
}
