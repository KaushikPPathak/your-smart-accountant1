//! The phone's side of pairing, as the app drives it: start pairing with a PC
//! address, show the six words, take the owner's decision, and keep the PC once
//! paired. Platform neutral; the Android app calls it through Tauri commands.

use crate::cbor::{self, Value};
use crate::identity::Identity;
use crate::pair_channel::{pair_with_pc, PairError, PairedPeer};
use iroh::EndpointAddr;
use crate::pairing::PairingIdentity;
use crate::protocol::{bytes_field, field};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// A PC this phone has paired with. Kept on the phone; the token is for later proofs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairedPc {
    pub device_id: String,
    pub sign_public_key: Vec<u8>,
    pub token: [u8; 32],
    /// Where the PC was reached when pairing (for example 192.168.1.20:47470 is the sync port; see `sync_address`).
    pub address: String,
}

pub fn load_paired_pc(path: &Path) -> Result<Option<PairedPc>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let bytes = std::fs::read(path).map_err(|e| format!("read pc record: {e}"))?;
    let m = match cbor::decode(&bytes).map_err(|_| "pc record is damaged".to_string())? {
        Value::Map(m) => m,
        _ => return Err("pc record is damaged".into()),
    };
    let device_id = match field(&m, "device_id") {
        Some(Value::Text(t)) => t.clone(),
        _ => return Err("pc record is damaged".into()),
    };
    let sign_public_key = bytes_field(&m, "sign_pub").map_err(|_| "pc record is damaged".to_string())?;
    let token: [u8; 32] = bytes_field(&m, "token")
        .map_err(|_| "pc record is damaged".to_string())?
        .try_into()
        .map_err(|_| "pc record is damaged".to_string())?;
    let address = match field(&m, "address") {
        Some(Value::Text(t)) => t.clone(),
        _ => return Err("pc record is damaged".into()),
    };
    Ok(Some(PairedPc { device_id, sign_public_key, token, address }))
}

fn save_paired_pc(path: &Path, pc: &PairedPc) -> Result<(), String> {
    let bytes = cbor::encode(&Value::Map(vec![
        ("device_id".into(), Value::Text(pc.device_id.clone())),
        ("sign_pub".into(), Value::Bytes(pc.sign_public_key.clone())),
        ("token".into(), Value::Bytes(pc.token.to_vec())),
        ("address".into(), Value::Text(pc.address.clone())),
    ]))
    .map_err(|_| "pc record not encodable".to_string())?;
    crate::service_identity::write_atomic(path, &bytes)
}

#[derive(Default)]
enum State {
    #[default]
    Idle,
    Connecting { task: Option<tokio::task::AbortHandle> },
    ShowCode { words: Vec<String>, decide: Option<tokio::sync::oneshot::Sender<bool>>, task: Option<tokio::task::AbortHandle> },
    Paired { device_id: String },
    Failed { reason: String },
}

/// What the app shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Snapshot {
    Idle,
    Connecting,
    ShowCode { words: Vec<String> },
    Paired { device_id: String },
    Failed { reason: String },
}

pub struct PhonePairing {
    identity: Identity,
    record: PathBuf,
    state: Arc<Mutex<State>>,
}

impl PhonePairing {
    /// `record` is where the paired PC is kept.
    pub fn new(identity: Identity, record: PathBuf) -> PhonePairing {
        PhonePairing { identity, record, state: Arc::new(Mutex::new(State::Idle)) }
    }

    /// The PC this phone is already paired with, if any.
    pub fn identity(&self) -> &Identity {
        &self.identity
    }

    pub fn record_path(&self) -> &Path {
        &self.record
    }

    pub fn paired_pc(&self) -> Result<Option<PairedPc>, String> {
        load_paired_pc(&self.record)
    }

    /// Start pairing with the PC at `pc_addr`. Must be called inside a Tokio runtime.
    pub fn start(&self, ticket: EndpointAddr) -> Result<(), String> {
        {
            let mut st = self.state.lock().map_err(|_| "STORE".to_string())?;
            if matches!(*st, State::Connecting { .. } | State::ShowCode { .. }) {
                return Err("ALREADY_PAIRING".into());
            }
            *st = State::Connecting { task: None };
        }
        // Where the PC was reached on the LAN, with the sync port. Empty if the ticket had no address.
        let address = crate::ticket::direct_addr(&ticket)
            .map(|mut a| {
                a.set_port(crate::transport::SYNC_PORT);
                a.to_string()
            })
            .unwrap_or_default();
        let identity = self.identity.clone();
        let state = self.state.clone();
        let record = self.record.clone();
        let task = tokio::spawn(async move {
            let result = pair_with_pc(&identity, ticket, |words| {
                let owned: Vec<String> = words.iter().map(|w| w.to_string()).collect();
                let (tx, rx) = tokio::sync::oneshot::channel();
                if let Ok(mut st) = state.lock() {
                    *st = State::ShowCode { words: owned, decide: Some(tx), task: None };
                }
                async move { rx.await.unwrap_or(false) }
            })
            .await;
            let next = match result {
                Ok(peer) => finish(&record, peer, address),
                Err(PairError::Rejected) => State::Failed { reason: "REJECTED".into() },
                Err(PairError::Timeout) => State::Failed { reason: "TIMEOUT".into() },
                Err(PairError::Connect(_)) => State::Failed { reason: "UNREACHABLE".into() },
                Err(_) => State::Failed { reason: "PAIRING_FAILED".into() },
            };
            if let Ok(mut st) = state.lock() {
                *st = next;
            }
        });
        if let Ok(mut st) = self.state.lock() {
            if let State::Connecting { task: t } = &mut *st {
                *t = Some(task.abort_handle());
            }
        }
        Ok(())
    }

    /// The owner's decision on the words. Ignored unless the words are showing.
    pub fn decide(&self, accept: bool) -> Result<(), String> {
        let mut st = self.state.lock().map_err(|_| "STORE".to_string())?;
        match &mut *st {
            State::ShowCode { decide, .. } => match decide.take() {
                Some(tx) => {
                    let _ = tx.send(accept);
                    Ok(())
                }
                None => Err("ALREADY_DECIDED".into()),
            },
            _ => Err("NOT_SHOWING_CODE".into()),
        }
    }

    pub fn cancel(&self) {
        if let Ok(mut st) = self.state.lock() {
            match &mut *st {
                State::ShowCode { decide, task, .. } => {
                    if let Some(tx) = decide.take() {
                        let _ = tx.send(false);
                    }
                    if let Some(t) = task.take() {
                        t.abort();
                    }
                    *st = State::Idle;
                }
                State::Connecting { task } => {
                    if let Some(t) = task.take() {
                        t.abort();
                    }
                    *st = State::Idle;
                }
                _ => {}
            }
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        match self.state.lock() {
            Ok(st) => match &*st {
                State::Idle => Snapshot::Idle,
                State::Connecting { .. } => Snapshot::Connecting,
                State::ShowCode { words, .. } => Snapshot::ShowCode { words: words.clone() },
                State::Paired { device_id } => Snapshot::Paired { device_id: device_id.clone() },
                State::Failed { reason } => Snapshot::Failed { reason: reason.clone() },
            },
            Err(_) => Snapshot::Failed { reason: "STORE".into() },
        }
    }
}

fn finish(record: &Path, peer: PairedPeer, address: String) -> State {
    let PairingIdentity { device_id, sign_public_key } = peer.identity;
    let pc = PairedPc { device_id: device_id.clone(), sign_public_key, token: peer.token, address };
    match save_paired_pc(record, &pc) {
        Ok(()) => State::Paired { device_id },
        Err(reason) => State::Failed { reason },
    }
}
