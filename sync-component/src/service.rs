//! The PC sync service's data folder, saved identity and paired devices, and the
//! commands the app can send over the local pipe. Platform-neutral, so it is
//! tested here; the Windows program that runs it is in `src/bin/accounting-sync.rs`.

use crate::cbor::{self, Value};
use crate::identity::{Identity, Peers};
use crate::inbox;
use crate::keystore::KeyProtector;
use crate::pair_channel::{PairError, PairingListener};
use crate::pairing::PairingIdentity;
use crate::protocol::{bytes_field, field};
use crate::store::Store;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

/// UDP port the PC listens on. The firewall rule in `firewall.rs` must use the same port.
pub use sync_core::transport::SYNC_PORT;

#[derive(Clone)]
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
    crate::service_identity::load_identity(&dir.identity(), protector, "accounting-sync")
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
        Some(Value::Text(c)) if c == "list_vouchers" => list_vouchers(store),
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
pub use sync_core::pair_channel::PAIR_PORT;

/// Record a phone that has just completed pairing. Replaces any earlier entry for the same device.
pub fn add_paired_phone(dir: &DataDir, phone: &crate::pairing::PairingIdentity) -> Result<(), String> {
    let path = dir.peers();
    let mut peers = load_peers(&path)?;
    peers.pair(&phone.device_id, &phone.sign_public_key);
    save_peers(&path, &peers)
}

/// Pairing state as the app sees it.
#[derive(Default)]
enum PairState {
    #[default]
    Idle,
    Waiting { port: u16, ticket: String, task: Option<tokio::task::AbortHandle> },
    /// Six words are on screen; the owner's decision goes through `decide`.
    ShowCode { words: Vec<String>, decide: Option<tokio::sync::oneshot::Sender<bool>>, task: Option<tokio::task::AbortHandle> },
    Paired { device_id: String },
    Failed { reason: String },
}

/// The PC program's command handler: sync status and pairing over the local pipe.
pub struct PcService {
    dir: DataDir,
    identity: Identity,
    peers: Arc<RwLock<Peers>>,
    store: Arc<Mutex<Store>>,
    pair: Arc<Mutex<PairState>>,
    pair_addr: SocketAddr,
    pair_port: u16,
}

fn reply(entries: Vec<(&str, Value)>) -> Vec<u8> {
    cbor::encode(&Value::Map(entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect())).expect("reply encodable")
}

fn record_phone(dir: &DataDir, peers: &RwLock<Peers>, phone: &PairingIdentity) -> Result<(), String> {
    add_paired_phone(dir, phone)?;
    peers
        .write()
        .map_err(|_| "peer list unavailable".to_string())?
        .pair(&phone.device_id, &phone.sign_public_key);
    Ok(())
}

impl PcService {
    pub fn new(dir: DataDir, identity: Identity, peers: Arc<RwLock<Peers>>, store: Arc<Mutex<Store>>, pair_addr: SocketAddr) -> PcService {
        PcService { dir, identity, peers, store, pair: Arc::new(Mutex::new(PairState::Idle)), pair_port: pair_addr.port(), pair_addr }
    }

    /// Answer one request from the app.
    pub fn handle(&self, request: &[u8]) -> Vec<u8> {
        let m = match cbor::decode(request) {
            Ok(Value::Map(m)) => m,
            _ => return error_reply("BAD_REQUEST"),
        };
        let cmd = match field(&m, "cmd") {
            Some(Value::Text(c)) => c.clone(),
            _ => return error_reply("BAD_REQUEST"),
        };
        match cmd.as_str() {
            "pair_start" => self.pair_start(),
            "pair_status" => self.pair_status(),
            "pair_decide" => {
                let accept = matches!(field(&m, "accept"), Some(Value::Bool(true)));
                self.decide(accept)
            }
            "pair_cancel" => self.cancel(),
            _ => {
                let mut store = match self.store.lock() {
                    Ok(s) => s,
                    Err(_) => return error_reply("STORE"),
                };
                let peers = match self.peers.read() {
                    Ok(p) => p,
                    Err(_) => return error_reply("STORE"),
                };
                handle_command(&mut store, &peers, &self.identity, request)
            }
        }
    }

    fn pair_start(&self) -> Vec<u8> {
        {
            let mut st = match self.pair.lock() {
                Ok(s) => s,
                Err(_) => return error_reply("STORE"),
            };
            if matches!(*st, PairState::Waiting { .. } | PairState::ShowCode { .. }) {
                return error_reply("ALREADY_PAIRING");
            }
            // Set Waiting before the task starts, so its first state change cannot be overwritten.
            *st = PairState::Waiting { port: self.pair_port, ticket: String::new(), task: None };
        }
        // The key and ticket are made here, so the reply can carry the ticket before the listener is bound.
        let key = iroh::SecretKey::generate();
        let id = *key.public().as_bytes();
        // Advertise the bound IP when it is a real address; otherwise the PC's LAN address.
        let lan = if self.pair_addr.ip().is_unspecified() {
            lan_address(self.pair_port).parse::<SocketAddr>().ok()
        } else {
            Some(SocketAddr::new(self.pair_addr.ip(), self.pair_port))
        };
        let ticket = sync_core::ticket::encode(&id, lan);
        if let Ok(mut st) = self.pair.lock() {
            if let PairState::Waiting { ticket: t, .. } = &mut *st {
                *t = ticket.clone();
            }
        }
        let identity = self.identity.clone();
        let bind = self.pair_addr;
        let pair = self.pair.clone();
        let dir = self.dir.clone();
        let peers = self.peers.clone();
        let task = tokio::spawn(async move {
            let listener = match PairingListener::bind_with_key(identity, key, bind).await {
                Ok(l) => l,
                Err(_) => {
                    if let Ok(mut st) = pair.lock() {
                        *st = PairState::Failed { reason: "LISTEN_FAILED".into() };
                    }
                    return;
                }
            };
            let result = listener
                .pair_one(|words| {
                    let owned: Vec<String> = words.iter().map(|w| w.to_string()).collect();
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    if let Ok(mut st) = pair.lock() {
                        *st = PairState::ShowCode { words: owned, decide: Some(tx), task: None };
                    }
                    async move { rx.await.unwrap_or(false) }
                })
                .await;
            drop(listener);
            let next = match result {
                Ok(peer) => match record_phone(&dir, &peers, &peer.identity) {
                    Ok(()) => PairState::Paired { device_id: peer.identity.device_id },
                    Err(reason) => PairState::Failed { reason },
                },
                Err(PairError::Rejected) => PairState::Failed { reason: "REJECTED".into() },
                Err(PairError::Timeout) => PairState::Failed { reason: "TIMEOUT".into() },
                Err(_) => PairState::Failed { reason: "PAIRING_FAILED".into() },
            };
            if let Ok(mut st) = pair.lock() {
                *st = next;
            }
        });
        if let Ok(mut st) = self.pair.lock() {
            if let PairState::Waiting { task: t, .. } = &mut *st {
                *t = Some(task.abort_handle());
            }
        }
        reply(vec![
            ("ok", Value::Bool(true)),
            ("state", Value::Text("waiting".into())),
            ("pair_port", Value::Int(self.pair_port as i64)),
            ("ticket", Value::Text(ticket)),
        ])
    }

    fn pair_status(&self) -> Vec<u8> {
        let st = match self.pair.lock() {
            Ok(s) => s,
            Err(_) => return error_reply("STORE"),
        };
        match &*st {
            PairState::Idle => reply(vec![("ok", Value::Bool(true)), ("state", Value::Text("idle".into()))]),
            PairState::Waiting { port, ticket, .. } => reply(vec![
                ("ok", Value::Bool(true)),
                ("state", Value::Text("waiting".into())),
                ("pair_port", Value::Int(*port as i64)),
                ("ticket", Value::Text(ticket.clone())),
            ]),
            PairState::ShowCode { words, .. } => reply(vec![
                ("ok", Value::Bool(true)),
                ("state", Value::Text("show_code".into())),
                ("words", Value::Array(words.iter().map(|w| Value::Text(w.clone())).collect())),
            ]),
            PairState::Paired { device_id } => reply(vec![
                ("ok", Value::Bool(true)),
                ("state", Value::Text("paired".into())),
                ("device_id", Value::Text(device_id.clone())),
            ]),
            PairState::Failed { reason } => reply(vec![
                ("ok", Value::Bool(true)),
                ("state", Value::Text("failed".into())),
                ("reason", Value::Text(reason.clone())),
            ]),
        }
    }

    /// The owner's decision on the words. Ignored unless the words are on screen.
    fn decide(&self, accept: bool) -> Vec<u8> {
        {
            let mut st = match self.pair.lock() {
                Ok(s) => s,
                Err(_) => return error_reply("STORE"),
            };
            match &mut *st {
                PairState::ShowCode { decide, .. } => match decide.take() {
                    Some(tx) => {
                        let _ = tx.send(accept);
                    }
                    None => return error_reply("ALREADY_DECIDED"),
                },
                _ => return error_reply("NOT_SHOWING_CODE"),
            }
        }
        reply(vec![("ok", Value::Bool(true)), ("state", Value::Text("deciding".into()))])
    }

    fn cancel(&self) -> Vec<u8> {
        if let Ok(mut st) = self.pair.lock() {
            match &mut *st {
                PairState::ShowCode { decide, task, .. } => {
                    if let Some(tx) = decide.take() {
                        let _ = tx.send(false);
                    }
                    if let Some(t) = task.take() {
                        t.abort();
                    }
                    *st = PairState::Idle;
                }
                PairState::Waiting { task, .. } => {
                    if let Some(t) = task.take() {
                        t.abort();
                    }
                    *st = PairState::Idle;
                }
                _ => {}
            }
        }
        self.pair_status()
    }
}

/// This PC's address on the local network, as the phone should type it. Uses the
/// route the OS would take to a local address; sends no packets.
pub fn lan_address(port: u16) -> String {
    let ip = std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| {
            s.connect("10.255.255.255:1")?;
            s.local_addr()
        })
        .map(|a| a.ip().to_string())
        .unwrap_or_else(|_| "unknown".into());
    format!("{ip}:{port}")
}

/// The PC app's voucher list: the latest 50 vouchers received from phones.
fn list_vouchers(store: &mut Store) -> Vec<u8> {
    let rows = match store.received_vouchers(50) {
        Ok(r) => r,
        Err(_) => return error_reply("STORE"),
    };
    let items: Vec<Value> = rows
        .into_iter()
        .map(|(draft_id, device_id, state, payload)| {
            Value::Map(vec![
                ("draft_id".into(), Value::Text(draft_id)),
                ("device_id".into(), Value::Text(device_id)),
                ("state".into(), Value::Text(state)),
                ("summary".into(), Value::Text(voucher_summary(&payload))),
                ("payload".into(), Value::Text(payload_json(&payload))),
            ])
        })
        .collect();
    cbor::encode(&Value::Map(vec![("ok".into(), Value::Bool(true)), ("vouchers".into(), Value::Array(items))]))
        .unwrap_or_else(|_| error_reply("ENCODE"))
}

/// The stored voucher as JSON text, so the desktop app can read the full voucher form.
/// Byte strings and anything else JSON cannot hold become null.
fn payload_json(payload: &[u8]) -> String {
    match cbor::decode(payload) {
        Ok(v) => {
            let mut out = String::new();
            json_value(&v, &mut out);
            out
        }
        Err(_) => "null".into(),
    }
}

fn json_value(v: &Value, out: &mut String) {
    match v {
        Value::Null | Value::Bytes(_) => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Int(i) => out.push_str(&i.to_string()),
        Value::Text(t) => json_string(t, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                json_value(item, out);
            }
            out.push(']');
        }
        Value::Map(entries) => {
            out.push('{');
            for (i, (k, val)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                json_string(k, out);
                out.push(':');
                json_value(val, out);
            }
            out.push('}');
        }
    }
}

fn json_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// A short line for the list: type, date, reference and total. Missing fields are left out.
fn voucher_summary(payload: &[u8]) -> String {
    let Ok(Value::Map(m)) = cbor::decode(payload) else {
        return String::new();
    };
    let get = |key: &str| -> String {
        m.iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| match v {
                Value::Text(t) => t.clone(),
                Value::Int(i) => i.to_string(),
                _ => String::new(),
            })
            .unwrap_or_default()
    };
    [get("voucherType"), get("voucherDate"), get("refNo"), get("total")]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

#[cfg(test)]
mod payload_json_tests {
    use super::*;

    #[test]
    fn payload_becomes_json_text() {
        let v = Value::Map(vec![
            ("kind".into(), Value::Text("entry".into())),
            ("total".into(), Value::Int(1180)),
            ("refNo".into(), Value::Text("a \"b\"\n".into())),
            ("lines".into(), Value::Array(vec![Value::Bool(true), Value::Null])),
        ]);
        let bytes = cbor::encode(&v).unwrap();
        let json = payload_json(&bytes);
        assert_eq!(json, r#"{"kind":"entry","lines":[true,null],"refNo":"a \"b\"\n","total":1180}"#);
        assert_eq!(payload_json(b"not cbor"), "null");
    }
}
