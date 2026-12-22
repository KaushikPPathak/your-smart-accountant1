//! The PC side of the sync transport: the listener that accepts phones and
//! answers their messages with signed receipts. The client side is in `sync-core`.

use crate::cbor::{self, Value};
use crate::identity::{Identity, Peers};
use crate::inbox::{self, InboxError};
use crate::protocol::{self, Envelope};
use crate::store::Store;
use iroh::endpoint::{Connection, Endpoint};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use sync_core::transport::{map, open_listener, peer_device_of, MAX_MESSAGE_BYTES};

pub use sync_core::transport::{PhoneClient, TransportError};

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn error_reply(reason: &str) -> Vec<u8> {
    cbor::encode(&map(vec![("error", Value::Text(reason.into()))])).expect("error reply encodable")
}

fn reason_of(e: &InboxError) -> String {
    match e {
        InboxError::Protocol(p) => p.reason.to_string(),
        InboxError::BufferFull => "BUFFER_FULL".into(),
        InboxError::Store(_) => "STORE".into(),
        _ => "INBOX".into(),
    }
}

/// The PC side: owns the store and answers phones.
pub struct PcNode {
    endpoint: Endpoint,
    ctx: Arc<PcContext>,
}

struct PcContext {
    identity: Identity,
    peers: Arc<RwLock<Peers>>,
    store: Arc<Mutex<Store>>,
    /// The folder with one snapshot file per company; phones pull them.
    snapshot: Option<PathBuf>,
}

impl PcNode {
    pub async fn bind(identity: Identity, peers: Peers, store: Store, addr: SocketAddr) -> Result<PcNode, TransportError> {
        let peers = Arc::new(RwLock::new(peers));
        let endpoint = open_listener(&identity, addr).await?;
        Ok(PcNode { endpoint, ctx: Arc::new(PcContext { identity, peers, store: Arc::new(Mutex::new(store)), snapshot: None }) })
    }

    /// Serve the per-company snapshot files in `dir` to paired phones that pull them.
    /// Call before `run`.
    pub fn with_snapshot(mut self, dir: PathBuf) -> PcNode {
        if let Some(ctx) = Arc::get_mut(&mut self.ctx) {
            ctx.snapshot = Some(dir);
        }
        self
    }

    /// The store, shared with the local command channel.
    pub fn shared_store(&self) -> Arc<Mutex<Store>> {
        self.ctx.store.clone()
    }

    /// The live paired-device list. Phones added here can connect at once.
    pub fn peers_handle(&self) -> Arc<RwLock<Peers>> {
        self.ctx.peers.clone()
    }

    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.endpoint.bound_sockets().into_iter().next().ok_or_else(|| std::io::Error::other("not bound"))
    }

    /// Accept connections until the endpoint closes.
    pub async fn run(self) {
        while let Some(incoming) = self.endpoint.accept().await {
            let ctx = self.ctx.clone();
            tokio::spawn(async move {
                if let Ok(conn) = incoming.await {
                    serve_connection(conn, ctx).await;
                }
            });
        }
    }
}

async fn serve_connection(conn: Connection, ctx: Arc<PcContext>) {
    // Only paired phones may connect. Anyone else is closed before any message is read.
    let peer = {
        let peers = match ctx.peers.read() {
            Ok(p) => p,
            Err(_) => return,
        };
        match peer_device_of(&conn, &peers) {
            Some(p) => p,
            None => {
                conn.close(0u32.into(), b"not paired");
                return;
            }
        }
    };
    while let Ok((mut send, mut recv)) = conn.accept_bi().await {
        let ctx = ctx.clone();
        let peer = peer.clone();
        tokio::spawn(async move {
            let reply = match recv.read_to_end(MAX_MESSAGE_BYTES).await {
                Ok(bytes) => handle_request(&ctx, &peer, &bytes).await,
                Err(_) => error_reply("READ"),
            };
            let _ = send.write_all(&reply).await;
            let _ = send.finish();
        });
    }
}

async fn handle_request(ctx: &Arc<PcContext>, peer: &str, bytes: &[u8]) -> Vec<u8> {
    if let Ok(Value::Map(m)) = cbor::decode(bytes) {
        if let Some(Value::Text(req)) = protocol::field(&m, "req") {
            return match req.as_str() {
                "voucher_status" => {
                    let ids: Vec<String> = match protocol::field(&m, "ids") {
                        Some(Value::Array(items)) => items
                            .iter()
                            .filter_map(|v| match v {
                                Value::Text(t) => Some(t.clone()),
                                _ => None,
                            })
                            .take(500)
                            .collect(),
                        _ => return error_reply("WIRE"),
                    };
                    status_reply(ctx, &ids).await
                }
                "companies" => companies_reply(ctx).await,
                "fy_pull" => {
                    let company = match protocol::field(&m, "company") {
                        Some(Value::Text(c)) => c.clone(),
                        _ => return error_reply("WIRE"),
                    };
                    let label = match protocol::field(&m, "device") {
                        Some(Value::Text(d)) => d.clone(),
                        _ => String::new(),
                    };
                    let have = match protocol::field(&m, "have") {
                        Some(Value::Text(h)) => Some(h.clone()),
                        _ => None,
                    };
                    pull_reply(ctx, &company, peer, &label, have.as_deref()).await
                }
                _ => error_reply("WIRE"),
            };
        }
    }
    let (env, sig) = match parse_request(bytes) {
        Ok(x) => x,
        Err(reason) => return error_reply(reason),
    };
    // A paired phone may only send envelopes that name itself as the device.
    if env.device_id != peer {
        return error_reply("PEER_MISMATCH");
    }
    let ctx2 = ctx.clone();
    let result = tokio::task::spawn_blocking(move || {
        let mut store = ctx2.store.lock().map_err(|_| "STORE".to_string())?;
        let peers = ctx2.peers.read().map_err(|_| "STORE".to_string())?;
        let r = inbox::receive(&mut store, &*peers, &env, &sig, now_ms());
        r.map(|r| r.receipt).map_err(|e| reason_of(&e))
    })
    .await;
    match result {
        Ok(Ok(receipt)) => {
            let sig = protocol::sign_receipt(&receipt, &ctx.identity);
            cbor::encode(&map(vec![("receipt", protocol::receipt_body(&receipt)), ("sig", Value::Bytes(sig))])).expect("reply encodable")
        }
        Ok(Err(reason)) => error_reply(&reason),
        Err(_) => error_reply("INTERNAL"),
    }
}

/// The PC's status for each asked-for voucher, from the status file the desktop app writes.
/// A voucher not in the file is `unknown`: the PC has not seen it yet.
async fn status_reply(ctx: &Arc<PcContext>, ids: &[String]) -> Vec<u8> {
    let Some(dir) = ctx.snapshot.clone() else {
        return error_reply("NO_SNAPSHOT");
    };
    let text = tokio::task::spawn_blocking(move || std::fs::read_to_string(dir.join(VOUCHER_STATUS)))
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();
    let mut known = std::collections::HashMap::new();
    for line in text.lines() {
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() >= 2 {
            known.insert(f[0].to_string(), line.to_string());
        }
    }
    let lines: Vec<String> = ids
        .iter()
        .map(|id| match known.get(id) {
            Some(line) => line.clone(),
            None => format!("{id}\tunknown\t"),
        })
        .collect();
    cbor::encode(&map(vec![("statuses", Value::Text(lines.join("\n")))])).expect("status reply encodable")
}

/// The companies the PC can share, from the index the desktop app writes next to the
/// snapshots. Refused if the PC has not written an index yet.
async fn companies_reply(ctx: &Arc<PcContext>) -> Vec<u8> {
    let Some(dir) = ctx.snapshot.clone() else {
        return error_reply("NO_SNAPSHOT");
    };
    match tokio::task::spawn_blocking(move || std::fs::read_to_string(dir.join(COMPANY_INDEX))).await {
        Ok(Ok(text)) if text.len() + 1024 <= MAX_MESSAGE_BYTES => {
            cbor::encode(&map(vec![("companies", Value::Text(text))])).expect("company reply encodable")
        }
        _ => error_reply("NO_SNAPSHOT"),
    }
}

/// The index of companies the PC shares: one line per company, `id<TAB>name`.
pub const COMPANY_INDEX: &str = "companies.txt";

/// The file the desktop app writes with the status of each direct voucher.
pub const VOUCHER_STATUS: &str = "voucher-status.txt";

/// The snapshot for one company as the reply to a pull.
///
/// The current generation comes from the pointer file. When the phone already holds that
/// version, the reply is "unchanged" and no snapshot bytes are read. Otherwise the generation
/// file the pointer names is read and checked against its version. A folder with no pointer
/// (written by an older app) is served from the legacy file, as before.
async fn pull_reply(ctx: &Arc<PcContext>, company: &str, peer: &str, label: &str, have: Option<&str>) -> Vec<u8> {
    let Some(dir) = ctx.snapshot.clone() else {
        return error_reply("NO_SNAPSHOT");
    };
    let Some(name) = sync_core::transport::snapshot_file_name(company) else {
        return error_reply("BAD_COMPANY");
    };
    // The "-current" suffix names the open-year file; the log shows the company itself.
    let company_id = company.strip_suffix("-current").unwrap_or(company).to_string();
    let (peer, label) = (peer.to_string(), label.to_string());
    let have = have.map(str::to_string);

    // Up to two tries: a generation can be collected between reading the pointer and the file.
    for _ in 0..2 {
        let (d, c) = (dir.clone(), company.to_string());
        let pointer = tokio::task::spawn_blocking(move || snapshot_gen::current(&d, &c)).await;
        let version = match pointer {
            Ok(Ok(Some(v))) => v,
            Ok(Ok(None)) => return legacy_reply(&dir, &name, &company_id, &peer, &label, have.as_deref()).await,
            _ => return error_reply("NO_SNAPSHOT"),
        };
        // The pointer names a file that is not there: ask the desktop to publish again.
        let (d, c, v) = (dir.clone(), company.to_string(), version.clone());
        let present = tokio::task::spawn_blocking(move || snapshot_gen::generation_present(&d, &c, &v)).await;
        if !matches!(present, Ok(true)) {
            return missing_reply(&dir, company).await;
        }
        if have.as_deref() == Some(version.as_str()) {
            // The phone holds this generation. Only its presence was checked; no bytes are read.
            return cbor::encode(&map(vec![("unchanged", Value::Text(version))])).expect("unchanged reply encodable");
        }
        let (d, c, v) = (dir.clone(), company.to_string(), version.clone());
        let read = tokio::task::spawn_blocking(move || snapshot_gen::read_generation(&d, &c, &v)).await;
        match read {
            Ok(Ok(bytes)) if bytes.len() + 1024 <= MAX_MESSAGE_BYTES => {
                if snapshot_gen::version_of(&bytes) != version {
                    return error_reply("NO_SNAPSHOT");
                }
                let _ = tokio::task::spawn_blocking(move || record_fetch(&dir, &peer, &company_id, &label)).await;
                return cbor::encode(&map(vec![("snapshot", Value::Bytes(bytes)), ("version", Value::Text(version))]))
                    .expect("snapshot reply encodable");
            }
            Ok(Ok(_)) => return error_reply("TOO_LARGE"),
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => continue,
            _ => return error_reply("NO_SNAPSHOT"),
        }
    }
    // Two tries and the file was never there: the pointer is stale.
    missing_reply(&dir, company).await
}

/// The pointer names a generation file that is missing. A recoverable error: the phone retries
/// later, and the desktop is asked to publish the company again.
async fn missing_reply(dir: &PathBuf, company: &str) -> Vec<u8> {
    let (d, c) = (dir.clone(), company.to_string());
    let _ = tokio::task::spawn_blocking(move || snapshot_gen::request_republish(&d, &c)).await;
    error_reply("SNAPSHOT_MISSING")
}

/// The pre-generation layout: one plain file, its version computed from its bytes.
async fn legacy_reply(
    dir: &PathBuf,
    name: &str,
    company_id: &str,
    peer: &str,
    label: &str,
    have: Option<&str>,
) -> Vec<u8> {
    let path = dir.join(name);
    let (d, peer, label, company_id) = (dir.clone(), peer.to_string(), label.to_string(), company_id.to_string());
    match tokio::task::spawn_blocking(move || std::fs::read(&path)).await {
        Ok(Ok(bytes)) if bytes.len() + 1024 <= MAX_MESSAGE_BYTES => {
            let version = sync_core::transport::snapshot_version(&bytes);
            if have == Some(version.as_str()) {
                return cbor::encode(&map(vec![("unchanged", Value::Text(version))])).expect("unchanged reply encodable");
            }
            let _ = tokio::task::spawn_blocking(move || record_fetch(&d, &peer, &company_id, &label)).await;
            cbor::encode(&map(vec![("snapshot", Value::Bytes(bytes)), ("version", Value::Text(version))]))
                .expect("snapshot reply encodable")
        }
        Ok(Ok(_)) => error_reply("TOO_LARGE"),
        _ => error_reply("NO_SNAPSHOT"),
    }
}

/// Append one line to the fetch log: time, phone id, company id, phone name.
/// Keeps the newest 50 lines once the log grows past 200.
pub fn record_fetch(dir: &std::path::Path, peer: &str, company: &str, label: &str) -> std::io::Result<()> {
    use std::io::Write;
    let path = dir.join(FETCH_LOG);
    let clean = |s: &str| s.chars().map(|c| if c == '\t' || c == '\n' || c == '\r' { ' ' } else { c }).take(40).collect::<String>();
    let now = now_ms();
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
    writeln!(f, "{}\t{}\t{}\t{}", now, clean(peer), clean(company), clean(label))?;
    drop(f);
    let text = std::fs::read_to_string(&path)?;
    let lines: Vec<&str> = text.lines().collect();
    if lines.len() > 200 {
        let keep = lines[lines.len() - 50..].join("\n") + "\n";
        std::fs::write(&path, keep)?;
    }
    Ok(())
}

/// The file name of the fetch log inside the sync data folder.
pub const FETCH_LOG: &str = "fetch-log.txt";

fn parse_request(bytes: &[u8]) -> Result<(Envelope, Vec<u8>), &'static str> {
    let v = cbor::decode(bytes).map_err(|_| "NON_CANONICAL")?;
    let m = match v {
        Value::Map(m) => m,
        _ => return Err("WIRE"),
    };
    let env_v = protocol::field(&m, "env").ok_or("WIRE")?;
    let sig = protocol::bytes_field(&m, "sig").map_err(|_| "WIRE")?;
    let env = protocol::envelope_from_value(env_v).map_err(|_| "WIRE")?;
    Ok((env, sig))
}
