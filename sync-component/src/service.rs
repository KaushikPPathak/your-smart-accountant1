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
pub const SYNC_PORT: u16 = 47470;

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

/// Pairing state as the app sees it.
#[derive(Default)]
enum PairState {
    #[default]
    Idle,
    Waiting { port: u16, task: Option<tokio::task::AbortHandle> },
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
        PcService { dir, identity, peers, store, pair: Arc::new(Mutex::new(PairState::Idle)), pair_addr }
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
            *st = PairState::Waiting { port: 0, task: None };
        }
        let listener = match PairingListener::bind(self.identity.clone(), self.pair_addr) {
            Ok(l) => l,
            Err(_) => {
                if let Ok(mut st) = self.pair.lock() {
                    *st = PairState::Failed { reason: "LISTEN_FAILED".into() };
                }
                return error_reply("LISTEN_FAILED");
            }
        };
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
        let pair = self.pair.clone();
        let dir = self.dir.clone();
        let peers = self.peers.clone();
        let task = tokio::spawn(async move {
            let result = listener
                .pair_one(|words| {
                    let owned: Vec<String> = words.iter().map(|w| w.to_string()).collect();
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    if let Ok(mut st) = pair.lock() {
                        // The abort handle is filled in by pair_start below; it is not needed here.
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
            if let PairState::Waiting { task: t, port: p } = &mut *st {
                *t = Some(task.abort_handle());
                *p = port;
            }
        }
        reply(vec![("ok", Value::Bool(true)), ("state", Value::Text("waiting".into())), ("pair_port", Value::Int(port as i64))])
    }

    fn pair_status(&self) -> Vec<u8> {
        let st = match self.pair.lock() {
            Ok(s) => s,
            Err(_) => return error_reply("STORE"),
        };
        match &*st {
            PairState::Idle => reply(vec![("ok", Value::Bool(true)), ("state", Value::Text("idle".into()))]),
            PairState::Waiting { port, .. } => reply(vec![
                ("ok", Value::Bool(true)),
                ("state", Value::Text("waiting".into())),
                ("pair_port", Value::Int(*port as i64)),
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
