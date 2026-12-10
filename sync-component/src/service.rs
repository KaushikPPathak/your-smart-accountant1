//! The PC sync service's data folder, saved identity and paired devices, and the
//! commands the app can send over the local pipe. Platform-neutral, so it is
//! tested here; the Windows program that runs it is in `src/bin/accounting-sync.rs`.

use crate::cbor::{self, Value};
use crate::identity::{Identity, Peers};
use crate::inbox;
use crate::keystore::KeyProtector;
use crate::protocol::{bytes_field, field};
use crate::store::Store;
use std::fs;
use std::path::{Path, PathBuf};

/// UDP port the PC listens on. The firewall rule in `firewall.rs` must use the same port.
pub const SYNC_PORT: u16 = 47470;

pub struct DataDir(pub PathBuf);

impl DataDir {
    pub fn db(&self) -> PathBuf {
        self.0.join("books-sync.db")
    }
    pub fn key(&self) -> PathBuf {
        self.0.join("db.key")
    }
    pub fn identity(&self) -> PathBuf {
        self.0.join("identity.cbor")
    }
    pub fn peers(&self) -> PathBuf {
        self.0.join("peers.cbor")
    }
}

fn io_err(what: &str, e: std::io::Error) -> String {
    format!("{what}: {e}")
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| io_err("create folder", e))?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes).map_err(|e| io_err("write", e))?;
    fs::rename(&tmp, path).map_err(|e| io_err("save", e))
}

/// Load the PC's identity, or create it once. The private key is stored protected.
pub fn load_identity(dir: &DataDir, protector: &dyn KeyProtector) -> Result<Identity, String> {
    let path = dir.identity();
    if path.exists() {
        let bytes = fs::read(&path).map_err(|e| io_err("read identity", e))?;
        let m = match cbor::decode(&bytes).map_err(|_| "identity file is damaged".to_string())? {
            Value::Map(m) => m,
            _ => return Err("identity file is damaged".into()),
        };
        let cert = bytes_field(&m, "cert").map_err(|_| "identity file is damaged".to_string())?;
        let wrapped = bytes_field(&m, "pkcs8").map_err(|_| "identity file is damaged".to_string())?;
        let pkcs8 = protector.unprotect(&wrapped)?;
        return Identity::from_parts(cert, pkcs8);
    }
    let id = Identity::generate("accounting-sync").map_err(|e| format!("make identity: {e}"))?;
    let wrapped = protector.protect(id.pkcs8())?;
    let bytes = cbor::encode(&Value::Map(vec![
        ("cert".into(), Value::Bytes(id.cert_der.clone())),
        ("pkcs8".into(), Value::Bytes(wrapped)),
    ]))
    .map_err(|_| "identity not encodable".to_string())?;
    write_atomic(&path, &bytes)?;
    Ok(id)
}

/// Paired devices. A missing file means no phones are paired yet.
pub fn load_peers(path: &Path) -> Result<Peers, String> {
    let mut peers = Peers::default();
    if !path.exists() {
        return Ok(peers);
    }
    let bytes = fs::read(path).map_err(|e| io_err("read peers", e))?;
    let items = match cbor::decode(&bytes).map_err(|_| "peers file is damaged".to_string())? {
        Value::Array(a) => a,
        _ => return Err("peers file is damaged".into()),
    };
    for item in items {
        let m = match item {
            Value::Map(m) => m,
            _ => return Err("peers file is damaged".into()),
        };
        let id = match field(&m, "device_id") {
            Some(Value::Text(t)) => t.clone(),
            _ => return Err("peers file is damaged".into()),
        };
        let key = bytes_field(&m, "public_key").map_err(|_| "peers file is damaged".to_string())?;
        if key.len() != 32 {
            return Err("peers file is damaged".into());
        }
        peers.pair(&id, &key);
    }
    Ok(peers)
}

pub fn save_peers(path: &Path, peers: &Peers) -> Result<(), String> {
    let items = peers
        .entries()
        .into_iter()
        .map(|(id, key)| Value::Map(vec![("device_id".into(), Value::Text(id)), ("public_key".into(), Value::Bytes(key))]))
        .collect();
    let bytes = cbor::encode(&Value::Array(items)).map_err(|_| "peers not encodable".to_string())?;
    write_atomic(path, &bytes)
}

pub fn error_reply(reason: &str) -> Vec<u8> {
    cbor::encode(&Value::Map(vec![("ok".into(), Value::Bool(false)), ("error".into(), Value::Text(reason.into()))])).expect("reply encodable")
}

/// Answer one command from the app. Requests are CBOR maps with a `cmd` text field.
pub fn handle_command(store: &mut Store, peers: &Peers, identity: &Identity, request: &[u8]) -> Vec<u8> {
    let m = match cbor::decode(request) {
        Ok(Value::Map(m)) => m,
        _ => return error_reply("BAD_REQUEST"),
    };
    match field(&m, "cmd") {
        Some(Value::Text(c)) if c == "status" => status(store, peers, identity),
        _ => error_reply("UNKNOWN_COMMAND"),
    }
}

fn status(store: &mut Store, peers: &Peers, identity: &Identity) -> Vec<u8> {
    let pending = match inbox::pending_decisions(store) {
        Ok(p) => p.len() as i64,
        Err(_) => return error_reply("STORE"),
    };
    let next = match inbox::next_expected_number(store) {
        Ok(n) => n as i64,
        Err(_) => return error_reply("STORE"),
    };
    cbor::encode(&Value::Map(vec![
        ("ok".into(), Value::Bool(true)),
        ("device_id".into(), Value::Text(identity.device_id.clone())),
        ("paired".into(), Value::Int(peers.len() as i64)),
        ("pending_decisions".into(), Value::Int(pending)),
        ("next_number".into(), Value::Int(next)),
    ]))
    .expect("status encodable")
}

/// UDP port for the pairing connection (`pair_channel.rs`). Separate from the sync port.
pub const PAIR_PORT: u16 = 47471;

/// Record a phone that has just completed pairing. Replaces any earlier entry for the same device.
pub fn add_paired_phone(dir: &DataDir, phone: &crate::pairing::PairingIdentity) -> Result<(), String> {
    let path = dir.peers();
    let mut peers = load_peers(&path)?;
    peers.pair(&phone.device_id, &phone.sign_public_key);
    save_peers(&path, &peers)
}
