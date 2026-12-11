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
