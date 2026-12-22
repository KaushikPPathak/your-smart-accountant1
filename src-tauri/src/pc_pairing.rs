//! PC app side of direct phone pairing. Each command forwards one request to the
//! sync program over its local pipe and returns the reply. If the sync program is
//! not running, the reply says so instead of failing.

use sync_ipc::pairing_cmd::{parse_reply, PairReply};

fn error_reply(code: &str) -> PairReply {
    PairReply {
        ok: false,
        state: None,
        words: None,
        pair_port: None,
        ticket: None,
        device_id: None,
        reason: None,
        error: Some(code.to_string()),
    }
}

#[cfg(windows)]
async fn send(cmd: &str, accept: Option<bool>) -> PairReply {
    let request = sync_ipc::pairing_cmd::request(cmd, accept);
    match sync_ipc::client::call(sync_ipc::client::PIPE_NAME, &request).await {
        Ok(bytes) => parse_reply(&bytes),
        Err(_) => error_reply("SYNC_NOT_RUNNING"),
    }
}

#[cfg(not(windows))]
async fn send(_cmd: &str, _accept: Option<bool>) -> PairReply {
    error_reply("NOT_AVAILABLE")
}

#[tauri::command]
pub async fn pc_pair_start() -> PairReply {
    send("pair_start", None).await
}

#[tauri::command]
pub async fn pc_pair_status() -> PairReply {
    send("pair_status", None).await
}

#[tauri::command]
pub async fn pc_pair_decide(accept: bool) -> PairReply {
    send("pair_decide", Some(accept)).await
}

#[derive(serde::Serialize)]
pub struct VoucherRow {
    pub draft_id: String,
    pub device_id: String,
    pub state: String,
    pub summary: String,
    /// The full voucher as JSON text, or "null" when it cannot be read.
    pub payload: String,
}

#[derive(serde::Serialize)]
pub struct VouchersReply {
    pub ok: bool,
    pub vouchers: Vec<VoucherRow>,
    pub error: Option<String>,
}

fn vouchers_error(code: &str) -> VouchersReply {
    VouchersReply { ok: false, vouchers: Vec::new(), error: Some(code.to_string()) }
}

#[cfg(windows)]
fn parse_vouchers(bytes: &[u8]) -> VouchersReply {
    use sync_ipc::cbor::Value;
    let Ok(Value::Map(m)) = sync_ipc::cbor::decode(bytes) else {
        return vouchers_error("BAD_REPLY");
    };
    if let Some((_, Value::Text(e))) = m.iter().find(|(k, _)| k == "error") {
        return vouchers_error(e);
    }
    let Some((_, Value::Array(items))) = m.iter().find(|(k, _)| k == "vouchers") else {
        return vouchers_error("BAD_REPLY");
    };
    let text = |f: &[(String, Value)], key: &str| -> String {
        f.iter()
            .find(|(k, _)| k == key)
            .and_then(|(_, v)| if let Value::Text(t) = v { Some(t.clone()) } else { None })
            .unwrap_or_default()
    };
    let vouchers = items
        .iter()
            .filter_map(|item| match item {
            Value::Map(f) => Some(VoucherRow {
                draft_id: text(f, "draft_id"),
                device_id: text(f, "device_id"),
                state: text(f, "state"),
                summary: text(f, "summary"),
                payload: text(f, "payload"),
            }),
            _ => None,
        })
        .collect();
    VouchersReply { ok: true, vouchers, error: None }
}

#[cfg(windows)]
#[tauri::command]
pub async fn pc_list_vouchers() -> VouchersReply {
    let request = sync_ipc::pairing_cmd::request("list_vouchers", None);
    match sync_ipc::client::call(sync_ipc::client::PIPE_NAME, &request).await {
        Ok(bytes) => parse_vouchers(&bytes),
        Err(_) => vouchers_error("SYNC_NOT_RUNNING"),
    }
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn pc_list_vouchers() -> VouchersReply {
    vouchers_error("NOT_AVAILABLE")
}

#[derive(serde::Serialize)]
pub struct FetchRow {
    /// Milliseconds since 1970 (UTC).
    pub at: u64,
    pub device_id: String,
    pub company_id: String,
    pub device_name: String,
}

#[derive(serde::Serialize)]
pub struct FetchLogReply {
    pub ok: bool,
    pub rows: Vec<FetchRow>,
    pub error: Option<String>,
}

/// The phone fetches recorded by the sync service, newest first.
#[cfg(windows)]
#[tauri::command]
pub async fn pc_fetch_log() -> FetchLogReply {
    let read = || -> Result<Vec<FetchRow>, String> {
        let base = std::env::var("LOCALAPPDATA").map_err(|_| "NO_DATA_FOLDER".to_string())?;
        let path = std::path::PathBuf::from(base).join("AccountingSync").join("fetch-log.txt");
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(_) => return Err("READ_FAILED".into()),
        };
        let mut rows: Vec<FetchRow> = text
            .lines()
            .filter_map(|l| {
                let f: Vec<&str> = l.split('\t').collect();
                if f.len() < 4 {
                    return None;
                }
                Some(FetchRow {
                    at: f[0].parse().ok()?,
                    device_id: f[1].to_string(),
                    company_id: f[2].to_string(),
                    device_name: f[3].to_string(),
                })
            })
            .collect();
        rows.reverse();
        rows.truncate(50);
        Ok(rows)
    };
    match read() {
        Ok(rows) => FetchLogReply { ok: true, rows, error: None },
        Err(code) => FetchLogReply { ok: false, rows: Vec::new(), error: Some(code) },
    }
}

/// Save the status of each direct voucher (tab-separated lines) for phones to read.
#[cfg(windows)]
#[tauri::command]
pub async fn pc_publish_voucher_status(text: String) -> PublishReply {
    let result = (|| -> Result<(), String> {
        let base = std::env::var("LOCALAPPDATA").map_err(|_| "NO_DATA_FOLDER".to_string())?;
        let dir = std::path::PathBuf::from(base).join("AccountingSync");
        std::fs::create_dir_all(&dir).map_err(|_| "SAVE_FAILED".to_string())?;
        let tmp = dir.join("voucher-status.txt.tmp");
        std::fs::write(&tmp, text.as_bytes()).map_err(|_| "SAVE_FAILED".to_string())?;
        std::fs::rename(&tmp, dir.join("voucher-status.txt")).map_err(|_| "SAVE_FAILED".to_string())
    })();
    match result {
        Ok(()) => PublishReply { ok: true, error: None },
        Err(code) => PublishReply { ok: false, error: Some(code) },
    }
}

/// Save the list of companies the sync service may share (one `id<TAB>name` line each).
/// Phones read it to offer the companies after pairing.
#[cfg(windows)]
#[tauri::command]
pub async fn pc_publish_company_index(text: String) -> PublishReply {
    let result = (|| -> Result<(), String> {
        let base = std::env::var("LOCALAPPDATA").map_err(|_| "NO_DATA_FOLDER".to_string())?;
        let dir = std::path::PathBuf::from(base).join("AccountingSync");
        std::fs::create_dir_all(&dir).map_err(|_| "SAVE_FAILED".to_string())?;
        let tmp = dir.join("companies.txt.tmp");
        std::fs::write(&tmp, text.as_bytes()).map_err(|_| "SAVE_FAILED".to_string())?;
        std::fs::rename(&tmp, dir.join("companies.txt")).map_err(|_| "SAVE_FAILED".to_string())
    })();
    match result {
        Ok(()) => PublishReply { ok: true, error: None },
        Err(code) => PublishReply { ok: false, error: Some(code) },
    }
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn pc_publish_company_index(_text: String) -> PublishReply {
    PublishReply { ok: false, error: Some("NOT_AVAILABLE".into()) }
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn pc_publish_voucher_status(_text: String) -> PublishReply {
    PublishReply { ok: false, error: Some("NOT_AVAILABLE".into()) }
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn pc_fetch_log() -> FetchLogReply {
    FetchLogReply { ok: false, rows: Vec::new(), error: Some("NOT_AVAILABLE".into()) }
}

#[derive(serde::Serialize)]
pub struct PublishReply {
    pub ok: bool,
    pub error: Option<String>,
}

/// Save the FY snapshot (JSON text) where the sync service serves it to phones.
/// Published as a committed generation (snapshot-gen): the generation file is written first, then
/// the pointer is replaced. The sync service only ever sees a matching snapshot and version pair.
#[cfg(windows)]
#[tauri::command]
pub async fn pc_publish_fy_snapshot(company_id: String, json: String) -> PublishReply {
    // Same rule as the sync service: only letters, digits, '-' and '_' in the file name.
    if !snapshot_gen::safe_company_id(&company_id) {
        return PublishReply { ok: false, error: Some("BAD_COMPANY".into()) };
    }
    let base = match std::env::var("LOCALAPPDATA") {
        Ok(b) => b,
        Err(_) => return PublishReply { ok: false, error: Some("NO_DATA_FOLDER".into()) },
    };
    let dir = std::path::PathBuf::from(base).join("AccountingSync");
    match snapshot_gen::publish(&dir, &company_id, json.as_bytes()) {
        Ok(_) => PublishReply { ok: true, error: None },
        Err(_) => PublishReply { ok: false, error: Some("SAVE_FAILED".into()) },
    }
}

/// True when the sync service asked for this company to be published again (its generation file
/// went missing). The request is removed as it is taken. Non-Windows builds never have one.
#[cfg(windows)]
#[tauri::command]
pub async fn pc_take_republish_request(company_id: String) -> bool {
    let Ok(base) = std::env::var("LOCALAPPDATA") else { return false };
    let dir = std::path::PathBuf::from(base).join("AccountingSync");
    snapshot_gen::take_republish_request(&dir, &company_id).unwrap_or(false)
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn pc_take_republish_request(_company_id: String) -> bool {
    false
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn pc_publish_fy_snapshot(_company_id: String, _json: String) -> PublishReply {
    PublishReply { ok: false, error: Some("NOT_AVAILABLE".into()) }
}

#[tauri::command]
pub async fn pc_pair_cancel() -> PairReply {
    send("pair_cancel", None).await
}
