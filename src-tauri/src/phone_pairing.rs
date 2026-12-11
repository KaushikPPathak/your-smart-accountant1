//! Phone side of direct pairing, as Tauri commands (Android). Each command drives
//! the phone pairing service in `sync-core`, and replies in the same shape the PC
//! app uses, so one set of UI helpers serves both.

use std::net::SocketAddr;
use std::sync::Mutex;
use sync_core::identity::Identity;
use sync_core::keystore::KeyProtector;
use sync_core::pair_channel::PAIR_PORT;
use sync_core::phone_pairing::{PhonePairing, Snapshot};
use sync_ipc::pairing_cmd::PairReply;
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct PhoneState(Mutex<Option<PhonePairing>>);

/// Stores the phone's key unwrapped, in the app's private storage. This is a known
/// gap: it should move to the Android Keystore before release.
struct AppPrivateKey;

impl KeyProtector for AppPrivateKey {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        Ok(plain.to_vec())
    }
    fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String> {
        Ok(wrapped.to_vec())
    }
}

fn reply(state: &str) -> PairReply {
    PairReply { ok: true, state: Some(state.into()), words: None, pair_port: None, pair_addr: None, device_id: None, reason: None, error: None }
}

fn error(code: &str) -> PairReply {
    PairReply { ok: false, state: None, words: None, pair_port: None, pair_addr: None, device_id: None, reason: None, error: Some(code.into()) }
}

fn to_reply(s: Snapshot) -> PairReply {
    match s {
        Snapshot::Idle => reply("idle"),
        Snapshot::Connecting => reply("waiting"),
        Snapshot::ShowCode { words } => PairReply { words: Some(words), ..reply("show_code") },
        Snapshot::Paired { device_id } => PairReply { device_id: Some(device_id), ..reply("paired") },
        Snapshot::Failed { reason } => PairReply { reason: Some(reason), ..reply("failed") },
    }
}

/// "192.168.1.20" means port 47471; "192.168.1.20:47471" is taken as given.
fn parse_address(text: &str) -> Result<SocketAddr, String> {
    let t = text.trim();
    let with_port = if t.contains(':') { t.to_string() } else { format!("{t}:{PAIR_PORT}") };
    with_port.parse().map_err(|_| "BAD_ADDRESS".to_string())
}

fn with_pairing<T>(app: &AppHandle, f: impl FnOnce(&PhonePairing) -> T) -> Result<T, String> {
    let state = app.state::<PhoneState>();
    let mut guard = state.0.lock().map_err(|_| "STORE".to_string())?;
    if guard.is_none() {
        let dir = app.path().app_data_dir().map_err(|_| "NO_DATA_FOLDER".to_string())?.join("phone-sync");
        let identity: Identity = sync_core::service_identity::load_identity(&dir.join("identity.cbor"), &AppPrivateKey, "phone")?;
        *guard = Some(PhonePairing::new(identity, dir.join("pc.cbor")));
    }
    match guard.as_ref() {
        Some(p) => Ok(f(p)),
        None => Err("STORE".into()),
    }
}

#[tauri::command]
pub async fn phone_pair_start(app: AppHandle, pc_address: String) -> PairReply {
    let addr = match parse_address(&pc_address) {
        Ok(a) => a,
        Err(code) => return error(&code),
    };
    match with_pairing(&app, |p| p.start(addr)) {
        Ok(Ok(())) => reply("waiting"),
        Ok(Err(code)) | Err(code) => error(&code),
    }
}

#[tauri::command]
pub async fn phone_pair_status(app: AppHandle) -> PairReply {
    match with_pairing(&app, |p| p.snapshot()) {
        Ok(s) => to_reply(s),
        Err(code) => error(&code),
    }
}

#[tauri::command]
pub async fn phone_pair_decide(app: AppHandle, accept: bool) -> PairReply {
    match with_pairing(&app, |p| p.decide(accept)) {
        Ok(Ok(())) => reply("deciding"),
        Ok(Err(code)) | Err(code) => error(&code),
    }
}

#[tauri::command]
pub async fn phone_pair_cancel(app: AppHandle) -> PairReply {
    match with_pairing(&app, |p| p.cancel()) {
        Ok(()) => reply("idle"),
        Err(code) => error(&code),
    }
}
