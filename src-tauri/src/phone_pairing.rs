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

/// Result of queueing or sending, as the app shows it.
#[derive(serde::Serialize)]
pub struct SyncStatus {
    pub ok: bool,
    pub sent: usize,
    pub pending: usize,
    pub stopped: Option<String>,
    pub error: Option<String>,
}

fn sync_error(code: &str) -> SyncStatus {
    SyncStatus { ok: false, sent: 0, pending: 0, stopped: None, error: Some(code.into()) }
}

fn outbox_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|_| "NO_DATA_FOLDER".to_string())?.join("phone-sync").join("outbox.cbor"))
}

/// Flat JSON object of text, whole numbers and booleans, as the app sends a voucher.
fn json_to_cbor(obj: serde_json::Map<String, serde_json::Value>) -> Result<sync_core::cbor::Value, String> {
    use sync_core::cbor::Value;
    let mut out = Vec::new();
    for (k, v) in obj {
        let value = match v {
            serde_json::Value::String(s) => Value::Text(s),
            serde_json::Value::Bool(b) => Value::Bool(b),
            serde_json::Value::Number(n) => Value::Int(n.as_i64().ok_or_else(|| "NOT_A_WHOLE_NUMBER".to_string())?),
            _ => return Err("UNSUPPORTED_VALUE".into()),
        };
        out.push((k, value));
    }
    Ok(Value::Map(out))
}

/// Queue one voucher for the PC. It is signed and saved at once, and sent by `phone_sync_now`.
#[tauri::command]
pub async fn phone_queue_voucher(app: AppHandle, msg_id: String, payload: serde_json::Map<String, serde_json::Value>) -> SyncStatus {
    let value = match json_to_cbor(payload) {
        Ok(v) => v,
        Err(code) => return sync_error(&code),
    };
    let result = with_pairing(&app, |p| -> Result<usize, String> {
        let path = outbox_path(&app)?;
        let mut outbox = sync_core::phone_outbox::PhoneOutbox::open(&path)?;
        outbox.enqueue(p.identity(), &msg_id, "VOUCHER", &value)?;
        Ok(outbox.len())
    });
    match result {
        Ok(Ok(pending)) => SyncStatus { ok: true, sent: 0, pending, stopped: None, error: None },
        Ok(Err(code)) | Err(code) => sync_error(&code),
    }
}

/// Send everything queued to the paired PC, in order.
#[tauri::command]
pub async fn phone_sync_now(app: AppHandle) -> SyncStatus {
    use sync_core::identity::Peers;
    use sync_core::phone_outbox::{sync_address_for, PhoneOutbox};
    use sync_core::transport::PhoneClient;

    let state = with_pairing(&app, |p| (p.identity().clone(), p.paired_pc()));
    let (identity, pc) = match state {
        Ok((id, Ok(Some(pc)))) => (id, pc),
        Ok((_, Ok(None))) => return sync_error("NOT_PAIRED"),
        Ok((_, Err(code))) | Err(code) => return sync_error(&code),
    };
    let addr = match sync_address_for(&pc.address) {
        Ok(a) => a,
        Err(code) => return sync_error(&code),
    };
    let mut peers = Peers::default();
    peers.pair(&pc.device_id, &pc.sign_public_key);
    let client = match PhoneClient::bind(identity, peers, "0.0.0.0:0".parse().expect("valid address")) {
        Ok(c) => c,
        Err(_) => return sync_error("NETWORK_UNAVAILABLE"),
    };
    let path = match outbox_path(&app) {
        Ok(p) => p,
        Err(code) => return sync_error(&code),
    };
    let mut outbox = match PhoneOutbox::open(&path) {
        Ok(o) => o,
        Err(_) => return sync_error("OUTBOX_DAMAGED"),
    };
    match outbox.run(&client, addr, &pc.device_id).await {
        Ok(out) => SyncStatus { ok: true, sent: out.sent, pending: out.pending, stopped: out.stopped, error: None },
        Err(_) => sync_error("OUTBOX_WRITE_FAILED"),
    }
}
