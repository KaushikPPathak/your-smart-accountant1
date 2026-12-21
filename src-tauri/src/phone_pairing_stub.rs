//! Desktop build of the phone commands. The phone side only runs on Android, so
//! these keep the same names and answer "not available". The PC app does not
//! link the sync library, which keeps the Windows build free of the phone code.

use sync_ipc::pairing_cmd::PairReply;
use tauri::AppHandle;

#[derive(Default)]
pub struct PhoneState;

#[derive(serde::Serialize)]
pub struct SyncStatus {
    pub ok: bool,
    pub sent: usize,
    pub pending: usize,
    pub stopped: Option<String>,
    pub error: Option<String>,
}

fn not_available() -> PairReply {
    PairReply { ok: false, state: None, words: None, pair_port: None, ticket: None, device_id: None, reason: None, error: Some("NOT_AVAILABLE".into()) }
}

fn sync_not_available() -> SyncStatus {
    SyncStatus { ok: false, sent: 0, pending: 0, stopped: None, error: Some("NOT_AVAILABLE".into()) }
}

#[derive(serde::Serialize)]
pub struct IdentityStatus {
    pub protected: bool,
    pub note: Option<String>,
}

pub fn warm_identity(_app: &AppHandle) {}

#[tauri::command]
pub async fn phone_identity_status(_app: AppHandle) -> IdentityStatus {
    IdentityStatus { protected: false, note: Some("NOT_AVAILABLE".into()) }
}

#[tauri::command]
pub async fn phone_pair_start(_app: AppHandle, _pc_address: String) -> PairReply {
    not_available()
}

#[tauri::command]
pub async fn phone_pair_status(_app: AppHandle) -> PairReply {
    not_available()
}

#[tauri::command]
pub async fn phone_pair_decide(_app: AppHandle, _accept: bool) -> PairReply {
    not_available()
}

#[tauri::command]
pub async fn phone_pair_cancel(_app: AppHandle) -> PairReply {
    not_available()
}

#[tauri::command]
pub async fn phone_queue_voucher(_app: AppHandle, _msg_id: String, _payload: serde_json::Map<String, serde_json::Value>) -> SyncStatus {
    sync_not_available()
}

#[tauri::command]
pub async fn phone_sync_now(_app: AppHandle) -> SyncStatus {
    sync_not_available()
}

#[derive(serde::Serialize)]
pub struct PullStatus {
    pub ok: bool,
    pub bytes: usize,
    pub unchanged: bool,
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(serde::Serialize)]
pub struct FySnapshotReply {
    pub ok: bool,
    pub json: Option<String>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn phone_fy_snapshot(_app: AppHandle, _company_id: String) -> FySnapshotReply {
    FySnapshotReply { ok: false, json: None, error: Some("NOT_AVAILABLE".into()) }
}

#[derive(serde::Serialize)]
pub struct VoucherStatusRow {
    pub draft_id: String,
    pub state: String,
    pub detail: String,
}

#[derive(serde::Serialize)]
pub struct VoucherStatusReply {
    pub ok: bool,
    pub statuses: Vec<VoucherStatusRow>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn phone_voucher_status(_app: AppHandle, _draft_ids: Vec<String>) -> VoucherStatusReply {
    VoucherStatusReply { ok: false, statuses: Vec::new(), error: Some("NOT_AVAILABLE".into()) }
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

#[tauri::command]
pub async fn phone_list_pc_companies(_app: AppHandle) -> PcCompaniesReply {
    PcCompaniesReply { ok: false, companies: Vec::new(), error: Some("NOT_AVAILABLE".into()) }
}

#[tauri::command]
pub async fn phone_pull_fy(_app: AppHandle, _company_id: String, _device_label: String, _have: Option<String>) -> PullStatus {
    PullStatus { ok: false, bytes: 0, unchanged: false, version: None, error: Some("NOT_AVAILABLE".into()) }
}
