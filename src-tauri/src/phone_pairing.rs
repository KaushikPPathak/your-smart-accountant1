//! Phone side of direct pairing, as Tauri commands (Android). Each command drives
//! the phone pairing service in `sync-core`, and replies in the same shape the PC
//! app uses, so one set of UI helpers serves both.

use std::sync::Mutex;
use sync_core::identity::Identity;
use sync_core::keystore::KeyProtector;
use sync_core::phone_pairing::{PhonePairing, Snapshot};
use sync_core::service_identity::{load_identity, upgrade_identity_protection};
use sync_ipc::pairing_cmd::PairReply;
use tauri::{AppHandle, Manager};
use tauri_plugin_secure_key::{unwrap_bytes, wrap_bytes};

#[derive(Default)]
pub struct PhoneState(Mutex<Option<PhonePairing>>);

/// What the last load of the phone identity found. Only our own messages go here.
#[derive(Default, Clone)]
struct IdentityState {
    protected: bool,
    note: Option<String>,
}

static IDENTITY_STATE: Mutex<IdentityState> = Mutex::new(IdentityState { protected: false, note: None });

fn set_identity_state(protected: bool, note: Option<String>) {
    if let Ok(mut st) = IDENTITY_STATE.lock() {
        *st = IdentityState { protected, note };
    }
}

#[derive(serde::Serialize)]
pub struct IdentityStatus {
    pub protected: bool,
    pub note: Option<String>,
}

/// Marks a phone key that the Android Keystore has wrapped. Keys saved before
/// this change carry no mark; they are read as plain and wrapped on the next start.
const WRAPPED_MARK: &[u8] = b"SAK1";

/// Protects the phone's private key with the Android Keystore (see secure-key plugin).
struct KeystoreKey {
    app: AppHandle,
}

impl KeyProtector for KeystoreKey {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        let wrapped = wrap_bytes(&self.app, plain)?;
        let mut out = WRAPPED_MARK.to_vec();
        out.extend_from_slice(&wrapped);
        Ok(out)
    }
    fn unprotect(&self, stored: &[u8]) -> Result<Vec<u8>, String> {
        match stored.strip_prefix(WRAPPED_MARK) {
            Some(wrapped) => unwrap_bytes(&self.app, wrapped),
            None => Ok(stored.to_vec()),
        }
    }
    fn is_protected(&self, stored: &[u8]) -> bool {
        stored.starts_with(WRAPPED_MARK)
    }
}

fn reply(state: &str) -> PairReply {
    PairReply { ok: true, state: Some(state.into()), words: None, pair_port: None, ticket: None, device_id: None, reason: None, error: None }
}

fn error(code: &str) -> PairReply {
    PairReply { ok: false, state: None, words: None, pair_port: None, ticket: None, device_id: None, reason: None, error: Some(code.into()) }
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

/// Read the ticket the PC shows. Spaces and dashes are allowed.
fn parse_ticket(text: &str) -> Result<iroh::EndpointAddr, String> {
    sync_core::ticket::decode(text).map_err(|_| "BAD_TICKET".to_string())
}

fn with_pairing<T>(app: &AppHandle, f: impl FnOnce(&PhonePairing) -> T) -> Result<T, String> {
    let state = app.state::<PhoneState>();
    let mut guard = state.0.lock().map_err(|_| "STORE".to_string())?;
    if guard.is_none() {
        let dir = app.path().app_data_dir().map_err(|_| "NO_DATA_FOLDER".to_string())?.join("phone-sync");
        let path = dir.join("identity.cbor");
        let protector = KeystoreKey { app: app.clone() };
        let identity: Identity = match load_identity(&path, &protector, "phone") {
            Ok(id) => id,
            Err(e) => {
                set_identity_state(false, Some(format!("Phone identity could not be opened: {e}")));
                return Err(e);
            }
        };
        // A plain key from an older install is protected now. If that fails, the app
        // still runs and the upgrade is tried again on the next start.
        match upgrade_identity_protection(&path, &protector) {
            Ok(_) => set_identity_state(true, None),
            Err(e) => set_identity_state(false, Some(format!("Phone key not yet protected by the Android Keystore: {e}"))),
        }
        *guard = Some(PhonePairing::new(identity, dir.join("pc.cbor")));
    }
    match guard.as_ref() {
        Some(p) => Ok(f(p)),
        None => Err("STORE".into()),
    }
}

/// Loads the phone identity now, so an older plain key is protected at launch and
/// any problem is recorded. Call from a blocking thread, never the UI thread.
pub fn warm_identity(app: &AppHandle) {
    let _ = with_pairing(app, |_| ());
}

/// Reports whether the phone key is protected, running the load (and any migration) first.
#[tauri::command]
pub async fn phone_identity_status(app: AppHandle) -> IdentityStatus {
    let _ = with_pairing(&app, |_| ());
    let st = IDENTITY_STATE.lock().map(|s| s.clone()).unwrap_or_default();
    IdentityStatus { protected: st.protected, note: st.note }
}

#[tauri::command]
pub async fn phone_pair_start(app: AppHandle, pc_address: String) -> PairReply {
    let ticket = match parse_ticket(&pc_address) {
        Ok(t) => t,
        Err(code) => return error(&code),
    };
    match with_pairing(&app, |p| p.start(ticket)) {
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

/// The PC's status for one voucher the phone sent.
#[derive(serde::Serialize)]
pub struct VoucherStatusRow {
    pub draft_id: String,
    /// ready, posted, no_form or unknown
    pub state: String,
    /// The voucher number when posted.
    pub detail: String,
}

#[derive(serde::Serialize)]
pub struct VoucherStatusReply {
    pub ok: bool,
    pub statuses: Vec<VoucherStatusRow>,
    pub error: Option<String>,
}

/// Ask the paired PC what it has done with these vouchers.
#[tauri::command]
pub async fn phone_voucher_status(app: AppHandle, draft_ids: Vec<String>) -> VoucherStatusReply {
    use sync_core::identity::Peers;
    use sync_core::phone_outbox::sync_address_for;
    use sync_core::transport::PhoneClient;

    let fail = |code: &str| VoucherStatusReply { ok: false, statuses: Vec::new(), error: Some(code.into()) };
    if draft_ids.is_empty() {
        return VoucherStatusReply { ok: true, statuses: Vec::new(), error: None };
    }
    let state = with_pairing(&app, |p| (p.identity().clone(), p.paired_pc()));
    let (identity, pc) = match state {
        Ok((id, Ok(Some(pc)))) => (id, pc),
        Ok((_, Ok(None))) => return fail("NOT_PAIRED"),
        Ok((_, Err(code))) | Err(code) => return fail(&code),
    };
    let addr = match sync_address_for(&pc.address) {
        Ok(a) => a,
        Err(code) => return fail(&code),
    };
    let mut peers = Peers::default();
    peers.pair(&pc.device_id, &pc.sign_public_key);
    let client = match PhoneClient::bind(identity, peers).await {
        Ok(c) => c,
        Err(_) => return fail("NETWORK_UNAVAILABLE"),
    };
    let text = match client.voucher_status(addr, &pc.device_id, &draft_ids).await {
        Ok(t) => t,
        Err(sync_core::transport::TransportError::Refused(code)) => return fail(&code),
        Err(_) => return fail("NETWORK_UNAVAILABLE"),
    };
    let statuses = text
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            (f.len() >= 2).then(|| VoucherStatusRow {
                draft_id: f[0].to_string(),
                state: f[1].to_string(),
                detail: f.get(2).unwrap_or(&"").to_string(),
            })
        })
        .collect();
    VoucherStatusReply { ok: true, statuses, error: None }
}

#[derive(serde::Serialize)]
pub struct PcCompany {
    pub id: String,
    pub name: String,
}

#[derive(serde::Serialize)]
pub struct PcCompaniesReply {
    pub ok: bool,
    pub companies: Vec<PcCompany>,
    pub error: Option<String>,
}

/// The companies the paired PC shares, for adding them to this phone.
#[tauri::command]
pub async fn phone_list_pc_companies(app: AppHandle) -> PcCompaniesReply {
    use sync_core::identity::Peers;
    use sync_core::phone_outbox::sync_address_for;
    use sync_core::transport::PhoneClient;

    let fail = |code: &str| PcCompaniesReply { ok: false, companies: Vec::new(), error: Some(code.into()) };
    let state = with_pairing(&app, |p| (p.identity().clone(), p.paired_pc()));
    let (identity, pc) = match state {
        Ok((id, Ok(Some(pc)))) => (id, pc),
        Ok((_, Ok(None))) => return fail("NOT_PAIRED"),
        Ok((_, Err(code))) | Err(code) => return fail(&code),
    };
    let addr = match sync_address_for(&pc.address) {
        Ok(a) => a,
        Err(code) => return fail(&code),
    };
    let mut peers = Peers::default();
    peers.pair(&pc.device_id, &pc.sign_public_key);
    let client = match PhoneClient::bind(identity, peers).await {
        Ok(c) => c,
        Err(_) => return fail("NETWORK_UNAVAILABLE"),
    };
    let text = match client.list_companies(addr, &pc.device_id).await {
        Ok(t) => t,
        Err(sync_core::transport::TransportError::Refused(code)) => return fail(&code),
        Err(_) => return fail("NETWORK_UNAVAILABLE"),
    };
    let companies = text
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            (f.len() >= 2 && !f[0].is_empty()).then(|| PcCompany { id: f[0].to_string(), name: f[1].to_string() })
        })
        .collect();
    PcCompaniesReply { ok: true, companies, error: None }
}

/// Result of pulling the PC's data, as the app shows it.
#[derive(serde::Serialize)]
pub struct PullStatus {
    pub ok: bool,
    /// Size of the snapshot saved on the phone, in bytes (0 when unchanged).
    pub bytes: usize,
    /// True when the PC has nothing newer than `have`; the phone keeps what it has.
    pub unchanged: bool,
    /// The version of the file now saved on the phone, to send as `have` next time.
    pub version: Option<String>,
    pub error: Option<String>,
}

fn pull_error(code: &str) -> PullStatus {
    PullStatus { ok: false, bytes: 0, unchanged: false, version: None, error: Some(code.into()) }
}

/// Ask the paired PC for one company's books and save them on the phone. The PC must have its app open.
#[tauri::command]
pub async fn phone_pull_fy(app: AppHandle, company_id: String, device_label: String, have: Option<String>) -> PullStatus {
    use sync_core::identity::Peers;
    use sync_core::phone_outbox::sync_address_for;
    use sync_core::transport::PhoneClient;

    let state = with_pairing(&app, |p| (p.identity().clone(), p.paired_pc()));
    let (identity, pc) = match state {
        Ok((id, Ok(Some(pc)))) => (id, pc),
        Ok((_, Ok(None))) => return pull_error("NOT_PAIRED"),
        Ok((_, Err(code))) | Err(code) => return pull_error(&code),
    };
    let addr = match sync_address_for(&pc.address) {
        Ok(a) => a,
        Err(code) => return pull_error(&code),
    };
    let mut peers = Peers::default();
    peers.pair(&pc.device_id, &pc.sign_public_key);
    let client = match PhoneClient::bind(identity, peers).await {
        Ok(c) => c,
        Err(_) => return pull_error("NETWORK_UNAVAILABLE"),
    };
    let Some(name) = sync_core::transport::snapshot_file_name(&company_id) else {
        return pull_error("BAD_COMPANY");
    };
    let (bytes, version) = match client.pull_snapshot(addr, &pc.device_id, &company_id, &device_label, have.as_deref()).await {
        Ok(sync_core::transport::PullReply::Snapshot { bytes, version }) => (bytes, version),
        Ok(sync_core::transport::PullReply::Unchanged) => {
            return PullStatus { ok: true, bytes: 0, unchanged: true, version: have, error: None };
        }
        Err(sync_core::transport::TransportError::Refused(code)) => return pull_error(&code),
        Err(_) => return pull_error("NETWORK_UNAVAILABLE"),
    };
    let dir = match app.path().app_data_dir() {
        Ok(d) => d.join("phone-sync"),
        Err(_) => return pull_error("NO_DATA_FOLDER"),
    };
    // Write to a temporary file, then rename, so an interrupted save never leaves half a snapshot.
    let tmp = dir.join(format!("{name}.tmp"));
    let saved = std::fs::create_dir_all(&dir)
        .and_then(|_| std::fs::write(&tmp, &bytes))
        .and_then(|_| std::fs::rename(&tmp, dir.join(&name)));
    match saved {
        Ok(()) => PullStatus { ok: true, bytes: bytes.len(), unchanged: false, version: Some(version), error: None },
        Err(_) => pull_error("SAVE_FAILED"),
    }
}

/// The saved PC data, as JSON text, for the phone's view.
#[derive(serde::Serialize)]
pub struct FySnapshotReply {
    pub ok: bool,
    pub json: Option<String>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn phone_fy_snapshot(app: AppHandle, company_id: String) -> FySnapshotReply {
    let Some(name) = sync_core::transport::snapshot_file_name(&company_id) else {
        return FySnapshotReply { ok: false, json: None, error: Some("BAD_COMPANY".into()) };
    };
    let path = match app.path().app_data_dir() {
        Ok(d) => d.join("phone-sync").join(name),
        Err(_) => return FySnapshotReply { ok: false, json: None, error: Some("NO_DATA_FOLDER".into()) },
    };
    match std::fs::read_to_string(&path) {
        Ok(json) => FySnapshotReply { ok: true, json: Some(json), error: None },
        // Nothing saved yet is not an error for the view.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => FySnapshotReply { ok: true, json: None, error: None },
        Err(_) => FySnapshotReply { ok: false, json: None, error: Some("SAVE_FAILED".into()) },
    }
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
    let client = match PhoneClient::bind(identity, peers).await {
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
