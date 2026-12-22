//! Direct device-to-device sync transport on iroh.
//!
//! Each device's iroh endpoint id is its Ed25519 public key (the same key the
//! identity already holds), so a connection proves which device is on the other
//! end. The PC accepts only paired devices. iroh tries a direct route first and
//! falls back to a relay only when no direct route works.
//!
//! Exchange: the phone opens one bidirectional stream, writes one CBOR request
//! `{env, sig}` and finishes the stream. The PC replies on the same stream with
//! `{receipt, sig}` (signed by the PC) or `{error}`, and finishes. The request is
//! bounded by MAX_MESSAGE_BYTES, and the end of the stream marks the frame.

use crate::cbor::{self, Value};
use crate::identity::{Identity, Peers};
use crate::protocol::{self, Envelope, Receipt, Signer};
use iroh::endpoint::{presets, Connection, Endpoint};
use iroh::{EndpointAddr, EndpointId, TransportAddr};
use std::net::SocketAddr;

pub const ALPN: &[u8] = b"acct-sync/2";
pub const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

/// What the phone got back from a pull: the new file, or "nothing changed since `have`".
#[derive(Debug)]
pub enum PullReply {
    Snapshot { bytes: Vec<u8>, version: String },
    Unchanged,
}

/// Check a downloaded snapshot against the version the PC advertised. Nothing is saved or
/// applied unless the bytes hash to that version.
pub fn verify_advertised_version(bytes: &[u8], advertised: &str) -> Result<(), TransportError> {
    if snapshot_version(bytes) == advertised {
        Ok(())
    } else {
        Err(TransportError::Refused("VERSION_MISMATCH".into()))
    }
}

/// The version of a snapshot file: its SHA-256 in lower-case hex. The PC and the phone
/// both compute it from the same bytes, so the phone can ask "anything new since this?".
pub fn snapshot_version(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    data_encoding::HEXLOWER.encode(&Sha256::digest(bytes))
}
/// UDP port the PC listens on for synced messages.
pub const SYNC_PORT: u16 = 47470;

#[derive(Debug)]
pub enum TransportError {
    Setup(String),
    Connect(String),
    /// The PC answered with an error reason (for example BUFFER_FULL). The phone keeps the message and retries.
    Refused(String),
    /// The reply is not a valid receipt for this message from the expected device.
    BadReceipt(&'static str),
}

pub fn setup<E: std::fmt::Display>(e: E) -> TransportError {
    TransportError::Setup(e.to_string())
}

fn setup_dbg<E: std::fmt::Debug>(e: E) -> TransportError {
    TransportError::Setup(format!("{e:?}"))
}

fn io_err<E: std::fmt::Debug>(e: E) -> TransportError {
    TransportError::Connect(format!("{e:?}"))
}


/// The iroh secret key for this device. Its seed is the Ed25519 seed inside the
/// identity, so the iroh endpoint id equals the device's sign public key.
pub fn secret_key_of(identity: &Identity) -> Result<iroh::SecretKey, TransportError> {
    // In PKCS#8 (RFC 8410) the Ed25519 seed is the OCTET STRING after the algorithm id:
    // 06 03 2b 65 70 (OID 1.3.101.112), 04 22 (wrapper), 04 20 (32-byte seed).
    const MARKER: [u8; 9] = [0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
    let p = identity.pkcs8();
    let at = p
        .windows(MARKER.len())
        .position(|w| w == MARKER)
        .ok_or_else(|| TransportError::Setup("device key is not an Ed25519 PKCS#8 key".into()))?;
    let start = at + MARKER.len();
    let seed: [u8; 32] = p
        .get(start..start + 32)
        .ok_or_else(|| TransportError::Setup("device key is truncated".into()))?
        .try_into()
        .map_err(setup)?;
    Ok(iroh::SecretKey::from_bytes(&seed))
}

async fn open_endpoint(identity: &Identity, bind: Option<SocketAddr>) -> Result<Endpoint, TransportError> {
    let mut builder = Endpoint::builder(presets::N0).secret_key(secret_key_of(identity)?).alpns(vec![ALPN.to_vec()]);
    if let Some(addr) = bind {
        builder = builder.bind_addr(addr).map_err(setup_dbg)?;
    }
    builder.bind().await.map_err(setup_dbg)
}

/// The PC's listening endpoint, bound to `addr` (for example 0.0.0.0:47470).
pub async fn open_listener(identity: &Identity, addr: SocketAddr) -> Result<Endpoint, TransportError> {
    open_endpoint(identity, Some(addr)).await
}

/// The paired device whose public key is `key`, if any.
pub fn device_for_key(peers: &Peers, key: &[u8]) -> Option<String> {
    peers.entries().into_iter().find(|(_, k)| k.as_slice() == key).map(|(device, _)| device)
}

pub fn map(entries: Vec<(&str, Value)>) -> Value {
    Value::Map(entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
}

pub struct PhoneClient {
    endpoint: Endpoint,
    identity: Identity,
    peers: Peers,
}

impl PhoneClient {
    /// A client endpoint on an ephemeral port.
    pub async fn bind(identity: Identity, peers: Peers) -> Result<PhoneClient, TransportError> {
        let endpoint = open_endpoint(&identity, None).await?;
        Ok(PhoneClient { endpoint, identity, peers })
    }

    /// Connect to the paired PC, trying the saved address first and then finding it by id.
    /// Refuses (and closes) the connection if the PC's key is not the paired one.
    async fn connect_pc(&self, addr: SocketAddr, pc_device_id: &str) -> Result<Connection, TransportError> {
        let pc_key = self
            .peers
            .entries()
            .into_iter()
            .find(|(device, _)| device == pc_device_id)
            .map(|(_, key)| key)
            .ok_or(TransportError::BadReceipt("PEER"))?;
        let key: [u8; 32] = pc_key.as_slice().try_into().map_err(|_| TransportError::BadReceipt("PEER"))?;
        let id = EndpointId::from_bytes(&key).map_err(|_| TransportError::BadReceipt("PEER"))?;
        // Try the saved Wi-Fi address first. If that fails (other network), find the PC by its id.
        let direct = EndpointAddr::from_parts(id, [TransportAddr::Ip(addr)]);
        let conn = match tokio::time::timeout(std::time::Duration::from_secs(5), self.endpoint.connect(direct, ALPN)).await {
            Ok(Ok(c)) => c,
            _ => self.endpoint.connect(EndpointAddr::new(id), ALPN).await.map_err(io_err)?,
        };
        if device_for_key(&self.peers, conn.remote_id().as_bytes()).as_deref() != Some(pc_device_id) {
            conn.close(0u32.into(), b"not paired");
            return Err(TransportError::BadReceipt("PEER"));
        }
        Ok(conn)
    }

    /// Ask the PC for one company's books. Returns the snapshot bytes the PC holds for it.
    pub async fn pull_snapshot(
        &self,
        addr: SocketAddr,
        pc_device_id: &str,
        company_id: &str,
        device_label: &str,
        have: Option<&str>,
    ) -> Result<PullReply, TransportError> {
        let conn = self.connect_pc(addr, pc_device_id).await?;
        let mut fields = vec![
            ("req", Value::Text("fy_pull".into())),
            ("company", Value::Text(company_id.into())),
            ("device", Value::Text(device_label.into())),
        ];
        if let Some(h) = have {
            fields.push(("have", Value::Text(h.into())));
        }
        let request = cbor::encode(&map(fields)).map_err(|_| TransportError::BadReceipt("ENCODE"))?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(io_err)?;
        send.write_all(&request).await.map_err(io_err)?;
        send.finish().map_err(io_err)?;
        let reply = recv.read_to_end(MAX_MESSAGE_BYTES).await.map_err(io_err)?;
        conn.close(0u32.into(), b"done");
        let v = cbor::decode(&reply).map_err(|_| TransportError::BadReceipt("NON_CANONICAL"))?;
        let m = match v {
            Value::Map(m) => m,
            _ => return Err(TransportError::BadReceipt("WIRE")),
        };
        if let Some(Value::Text(reason)) = protocol::field(&m, "error") {
            return Err(TransportError::Refused(reason.clone()));
        }
        if let Some(Value::Text(_)) = protocol::field(&m, "unchanged") {
            return Ok(PullReply::Unchanged);
        }
        let bytes = protocol::bytes_field(&m, "snapshot").map_err(|_| TransportError::BadReceipt("WIRE"))?;
        let version = match protocol::field(&m, "version") {
            Some(Value::Text(v)) => v.clone(),
            _ => snapshot_version(&bytes),
        };
        // The bytes must be the generation the PC advertised before anything is saved or applied.
        verify_advertised_version(&bytes, &version)?;
        Ok(PullReply::Snapshot { bytes, version })
    }

    /// Ask the PC what it has done with these vouchers. Returns one line per voucher:
    /// `draft_id<TAB>state<TAB>detail`, with state `ready`, `posted`, `no_form` or `unknown`.
    pub async fn voucher_status(&self, addr: SocketAddr, pc_device_id: &str, draft_ids: &[String]) -> Result<String, TransportError> {
        let conn = self.connect_pc(addr, pc_device_id).await?;
        let ids = Value::Array(draft_ids.iter().map(|id| Value::Text(id.clone())).collect());
        let request = cbor::encode(&map(vec![
            ("req", Value::Text("voucher_status".into())),
            ("ids", ids),
        ]))
        .map_err(|_| TransportError::BadReceipt("ENCODE"))?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(io_err)?;
        send.write_all(&request).await.map_err(io_err)?;
        send.finish().map_err(io_err)?;
        let reply = recv.read_to_end(MAX_MESSAGE_BYTES).await.map_err(io_err)?;
        conn.close(0u32.into(), b"done");
        let m = match cbor::decode(&reply).map_err(|_| TransportError::BadReceipt("NON_CANONICAL"))? {
            Value::Map(m) => m,
            _ => return Err(TransportError::BadReceipt("WIRE")),
        };
        if let Some(Value::Text(reason)) = protocol::field(&m, "error") {
            return Err(TransportError::Refused(reason.clone()));
        }
        match protocol::field(&m, "statuses") {
            Some(Value::Text(t)) => Ok(t.clone()),
            _ => Err(TransportError::BadReceipt("WIRE")),
        }
    }

    /// Ask the PC which companies it can share. Returns one line per company:
    /// `company_id<TAB>name`, as the PC wrote them in its company index.
    pub async fn list_companies(&self, addr: SocketAddr, pc_device_id: &str) -> Result<String, TransportError> {
        let conn = self.connect_pc(addr, pc_device_id).await?;
        let request = cbor::encode(&map(vec![("req", Value::Text("companies".into()))]))
            .map_err(|_| TransportError::BadReceipt("ENCODE"))?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(io_err)?;
        send.write_all(&request).await.map_err(io_err)?;
        send.finish().map_err(io_err)?;
        let reply = recv.read_to_end(MAX_MESSAGE_BYTES).await.map_err(io_err)?;
        conn.close(0u32.into(), b"done");
        let m = match cbor::decode(&reply).map_err(|_| TransportError::BadReceipt("NON_CANONICAL"))? {
            Value::Map(m) => m,
            _ => return Err(TransportError::BadReceipt("WIRE")),
        };
        if let Some(Value::Text(reason)) = protocol::field(&m, "error") {
            return Err(TransportError::Refused(reason.clone()));
        }
        match protocol::field(&m, "companies") {
            Some(Value::Text(t)) => Ok(t.clone()),
            _ => Err(TransportError::BadReceipt("WIRE")),
        }
    }

    /// Send one signed message to the PC at `addr` and return its verified receipt.
    pub async fn send(&self, addr: SocketAddr, pc_device_id: &str, env: &Envelope, sig: &[u8]) -> Result<Receipt, TransportError> {
        let conn = self.connect_pc(addr, pc_device_id).await?;
        let request = cbor::encode(&map(vec![("env", protocol::envelope_to_value(env)), ("sig", Value::Bytes(sig.to_vec()))])).map_err(|_| TransportError::BadReceipt("ENCODE"))?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(io_err)?;
        send.write_all(&request).await.map_err(io_err)?;
        send.finish().map_err(io_err)?;
        let reply = recv.read_to_end(MAX_MESSAGE_BYTES).await.map_err(io_err)?;
        conn.close(0u32.into(), b"done");

        let v = cbor::decode(&reply).map_err(|_| TransportError::BadReceipt("NON_CANONICAL"))?;
        let m = match v {
            Value::Map(m) => m,
            _ => return Err(TransportError::BadReceipt("WIRE")),
        };
        if let Some(Value::Text(reason)) = protocol::field(&m, "error") {
            return Err(TransportError::Refused(reason.clone()));
        }
        let receipt_v = protocol::field(&m, "receipt").ok_or(TransportError::BadReceipt("WIRE"))?;
        let rsig = protocol::bytes_field(&m, "sig").map_err(|_| TransportError::BadReceipt("WIRE"))?;
        let receipt = protocol::receipt_from_value(receipt_v).map_err(|_| TransportError::BadReceipt("WIRE"))?;
        if !protocol::verify_receipt(&receipt, &rsig, &self.peers, pc_device_id) {
            return Err(TransportError::BadReceipt("SIGNATURE"));
        }
        if receipt.acked_msg_id != env.msg_id || receipt.acked_hash != env.payload_hash {
            return Err(TransportError::BadReceipt("NOT_FOR_THIS_MESSAGE"));
        }
        Ok(receipt)
    }

    pub fn device_id(&self) -> &str {
        &self.identity.device_id
    }

    pub fn sign(&self, message: &[u8]) -> Vec<u8> {
        self.identity.sign(message)
    }
}

/// The snapshot file name for one company, or None when the id is not a safe file name.
pub fn snapshot_file_name(company_id: &str) -> Option<String> {
    let ok = !company_id.is_empty()
        && company_id.len() <= 64
        && company_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    ok.then(|| format!("fy-snapshot-{company_id}.json"))
}

/// The device id of a connection's peer, if that peer is paired.
pub fn peer_device_of(conn: &Connection, peers: &Peers) -> Option<String> {
    device_for_key(peers, conn.remote_id().as_bytes())
}
