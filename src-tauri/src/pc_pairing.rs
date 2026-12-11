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
        pair_addr: None,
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

#[tauri::command]
pub async fn pc_pair_cancel() -> PairReply {
    send("pair_cancel", None).await
}
