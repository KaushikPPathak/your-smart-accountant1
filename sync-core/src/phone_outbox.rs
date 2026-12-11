//! The phone's send queue, kept on disk (design v5.2 §4). Each message is signed
//! when it is queued and keeps its sequence number, so a restart resends the same
//! messages. A message leaves the file only after the PC's verified receipt.

use crate::cbor::{self, Value};
use crate::identity::Identity;
use crate::protocol::{build_envelope, envelope_from_value, envelope_to_value, field, Envelope, EnvelopeFields};
use crate::transport::PhoneClient;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};

const EPOCH: &str = "phone-epoch-1";

pub struct PhoneOutbox {
    path: PathBuf,
    next_seq: u64,
    queue: Vec<(Envelope, Vec<u8>)>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct SyncOutcome {
    pub sent: usize,
    pub pending: usize,
    /// Why the run stopped early, if it did (for example "unreachable: ...").
    pub stopped: Option<String>,
}

fn damaged() -> String {
    "outbox file is damaged".to_string()
}

impl PhoneOutbox {
    pub fn open(path: &Path) -> Result<PhoneOutbox, String> {
        if !path.exists() {
            return Ok(PhoneOutbox { path: path.to_path_buf(), next_seq: 1, queue: Vec::new() });
        }
        let bytes = std::fs::read(path).map_err(|e| format!("read outbox: {e}"))?;
        let m = match cbor::decode(&bytes).map_err(|_| damaged())? {
            Value::Map(m) => m,
            _ => return Err(damaged()),
        };
        let next_seq = match field(&m, "next_seq") {
            Some(Value::Int(n)) if *n >= 1 => *n as u64,
            _ => return Err(damaged()),
        };
        let items = match field(&m, "items") {
            Some(Value::Array(a)) => a,
            _ => return Err(damaged()),
        };
        let mut queue = Vec::new();
        for item in items {
            let im = match item {
                Value::Map(m) => m,
                _ => return Err(damaged()),
            };
            let env = envelope_from_value(field(im, "env").ok_or_else(damaged)?).map_err(|_| damaged())?;
            let sig = crate::protocol::bytes_field(im, "sig").map_err(|_| damaged())?;
            queue.push((env, sig));
        }
        Ok(PhoneOutbox { path: path.to_path_buf(), next_seq, queue })
    }

    pub fn len(&self) -> usize {
        self.queue.len()
    }

    pub fn is_empty(&self) -> bool {
        self.queue.is_empty()
    }

    fn save(&self) -> Result<(), String> {
        let items = self
            .queue
            .iter()
            .map(|(env, sig)| Value::Map(vec![("env".into(), envelope_to_value(env)), ("sig".into(), Value::Bytes(sig.clone()))]))
            .collect();
        let bytes = cbor::encode(&Value::Map(vec![
            ("next_seq".into(), Value::Int(self.next_seq as i64)),
            ("items".into(), Value::Array(items)),
        ]))
        .map_err(|_| "outbox not encodable".to_string())?;
        crate::service_identity::write_atomic(&self.path, &bytes)
    }

    /// Sign and queue one message. The sequence number is assigned here and never reused.
    pub fn enqueue(&mut self, device: &Identity, msg_id: &str, msg_type: &str, payload: &Value) -> Result<u64, String> {
        let seq = self.next_seq;
        let (env, sig) = build_envelope(
            &EnvelopeFields { msg_id, msg_type, device_id: &device.device_id, epoch_id: EPOCH, seq: seq as i64, from_seq: seq as i64, to_seq: seq as i64 },
            payload,
            device,
        );
        self.queue.push((env, sig));
        self.next_seq += 1;
        self.save()?;
        Ok(seq)
    }

    /// Send queued messages in order. Each is removed and saved once its receipt is verified.
    pub async fn run(&mut self, client: &PhoneClient, addr: SocketAddr, pc_device_id: &str) -> Result<SyncOutcome, String> {
        let mut sent = 0;
        let mut stopped = None;
        while let Some((env, sig)) = self.queue.first() {
            match client.send(addr, pc_device_id, env, sig).await {
                Ok(_) => {
                    self.queue.remove(0);
                    self.save()?;
                    sent += 1;
                }
                Err(e) => {
                    stopped = Some(format!("{e:?}"));
                    break;
                }
            }
        }
        Ok(SyncOutcome { sent, pending: self.queue.len(), stopped })
    }
}

/// The sync address for a PC that was paired at `pairing_addr`: same host, sync port.
pub fn sync_address_for(pairing_addr: &str) -> Result<SocketAddr, String> {
    let mut addr: SocketAddr = pairing_addr.parse().map_err(|_| "BAD_ADDRESS".to_string())?;
    addr.set_port(crate::transport::SYNC_PORT);
    Ok(addr)
}
