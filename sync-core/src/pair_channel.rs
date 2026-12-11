//! The pairing connection (design §2). Before any trust exists, the phone and the
//! PC exchange their one-time keys and identities over a direct QUIC connection.
//!
//! This connection is NOT authenticated: neither side checks the other's
//! certificate. Pairing is safe because the six words are compared by the two
//! owners. A man in the middle gets different words on each side and the owners
//! refuse. The confirmation tags then bind both devices' identities to the shared
//! secret, so a swapped identity fails.
//!
//! Flow, one bidirectional stream, frames are length-prefixed CBOR:
//!   phone -> pc   hello {device_id, sign_pub, eph}
//!   pc -> phone   hello {device_id, sign_pub, eph}
//!   (both show the six words; each owner decides)
//!   phone -> pc   confirm {tag}   or   abort
//!   pc -> phone   confirm {tag}   or   abort
//!   pc -> phone   token {token}   (only after both confirmations are valid)

use crate::cbor::{self, Value};
use crate::identity::Identity;
use crate::pairing::{self, PairingIdentity, PairingSession, Role, Status};
use iroh::endpoint::{presets, Endpoint, RecvStream, SendStream};
use iroh::{EndpointAddr, SecretKey};
use std::net::SocketAddr;
use std::time::Duration;

pub const PAIR_ALPN: &[u8] = b"acct-pair/2";
/// UDP port the PC listens on for pairing. The PC firewall rule opens this port.
pub const PAIR_PORT: u16 = 47471;
pub const PAIR_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_FRAME: usize = 64 * 1024;

#[derive(Debug)]
pub enum PairError {
    Setup(String),
    Connect(String),
    /// The other side sent something unexpected, or a confirmation did not verify.
    Protocol(&'static str),
    Session(pairing::PairingError),
    /// An owner pressed "They don't match", or the other side aborted.
    Rejected,
    Timeout,
}

/// The paired device and the token the PC issued.
#[derive(Debug, Clone)]
pub struct PairedPeer {
    pub identity: PairingIdentity,
    pub token: [u8; 32],
}

fn own_identity(id: &Identity) -> PairingIdentity {
    PairingIdentity { device_id: id.device_id.clone(), sign_public_key: id.public_key.clone() }
}

fn map(entries: Vec<(&str, Value)>) -> Value {
    Value::Map(entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
}

async fn write_frame(send: &mut SendStream, v: &Value) -> Result<(), PairError> {
    let body = cbor::encode(v).map_err(|_| PairError::Protocol("ENCODE"))?;
    send.write_all(&(body.len() as u32).to_be_bytes()).await.map_err(|e| PairError::Connect(e.to_string()))?;
    send.write_all(&body).await.map_err(|e| PairError::Connect(e.to_string()))
}

async fn read_frame(recv: &mut RecvStream) -> Result<Value, PairError> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await.map_err(|e| PairError::Connect(e.to_string()))?;
    let n = u32::from_be_bytes(len) as usize;
    if n > MAX_FRAME {
        return Err(PairError::Protocol("FRAME_TOO_LARGE"));
    }
    let mut body = vec![0u8; n];
    recv.read_exact(&mut body).await.map_err(|e| PairError::Connect(e.to_string()))?;
    cbor::decode(&body).map_err(|_| PairError::Protocol("NON_CANONICAL"))
}

fn fields(v: &Value) -> Result<&[(String, Value)], PairError> {
    match v {
        Value::Map(m) => Ok(m),
        _ => Err(PairError::Protocol("NOT_A_MAP")),
    }
}

fn kind_of(m: &[(String, Value)]) -> Result<&str, PairError> {
    match crate::protocol::field(m, "kind") {
        Some(Value::Text(t)) => Ok(t.as_str()),
        _ => Err(PairError::Protocol("NO_KIND")),
    }
}

fn hello_value(own: &PairingIdentity, eph: &[u8]) -> Value {
    map(vec![
        ("kind", Value::Text("hello".into())),
        ("device_id", Value::Text(own.device_id.clone())),
        ("sign_pub", Value::Bytes(own.sign_public_key.clone())),
        ("eph", Value::Bytes(eph.to_vec())),
    ])
}

/// Read a hello. Returns the peer's identity and its ephemeral public key.
async fn read_hello(recv: &mut RecvStream) -> Result<(PairingIdentity, Vec<u8>), PairError> {
    let v = read_frame(recv).await?;
    let m = fields(&v)?;
    if kind_of(m)? == "abort" {
        return Err(PairError::Rejected);
    }
    if kind_of(m)? != "hello" {
        return Err(PairError::Protocol("EXPECTED_HELLO"));
    }
    let device_id = match crate::protocol::field(m, "device_id") {
        Some(Value::Text(t)) if !t.is_empty() => t.clone(),
        _ => return Err(PairError::Protocol("HELLO_FIELDS")),
    };
    let sign_public_key = crate::protocol::bytes_field(m, "sign_pub").map_err(|_| PairError::Protocol("HELLO_FIELDS"))?;
    let eph = crate::protocol::bytes_field(m, "eph").map_err(|_| PairError::Protocol("HELLO_FIELDS"))?;
    if eph.len() != 32 || sign_public_key.len() != 32 {
        return Err(PairError::Protocol("HELLO_KEY_LENGTH"));
    }
    Ok((PairingIdentity { device_id, sign_public_key }, eph))
}

/// Read a confirmation tag. An abort from the other side is a rejection.
async fn read_confirm(recv: &mut RecvStream) -> Result<Vec<u8>, PairError> {
    let v = read_frame(recv).await?;
    let m = fields(&v)?;
    match kind_of(m)? {
        "abort" => Err(PairError::Rejected),
        "confirm" => crate::protocol::bytes_field(m, "tag").map_err(|_| PairError::Protocol("CONFIRM_FIELDS")),
        _ => Err(PairError::Protocol("EXPECTED_CONFIRM")),
    }
}

fn confirm_value(tag: Vec<u8>) -> Value {
    map(vec![("kind", Value::Text("confirm".into())), ("tag", Value::Bytes(tag))])
}

fn abort_value() -> Value {
    map(vec![("kind", Value::Text("abort".into()))])
}

/// The PC side. Listens for one phone at a time on its own pairing endpoint.
///
/// The pairing endpoint has its own temporary key, not the device key. The phone
/// learns the device keys from the signed hello, and the six words and the
/// confirmations bind them, so the connection itself needs no trusted identity.
pub struct PairingListener {
    endpoint: Endpoint,
    identity: Identity,
}

impl PairingListener {
    pub async fn bind(identity: Identity, addr: SocketAddr) -> Result<PairingListener, PairError> {
        Self::bind_with_key(identity, SecretKey::generate(), addr).await
    }

    /// Bind with a key made by the caller, so the ticket can be shown before binding finishes.
    pub async fn bind_with_key(identity: Identity, key: SecretKey, addr: SocketAddr) -> Result<PairingListener, PairError> {
        let endpoint = Endpoint::builder(presets::N0)
            .secret_key(key)
            .alpns(vec![PAIR_ALPN.to_vec()])
            .bind_addr(addr)
            .map_err(|e| PairError::Setup(format!("{e:?}")))?
            .bind()
            .await
            .map_err(|e| PairError::Setup(format!("{e:?}")))?;
        Ok(PairingListener { endpoint, identity })
    }

    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.endpoint.bound_sockets().into_iter().next().ok_or_else(|| std::io::Error::other("not bound"))
    }

    /// The pairing ticket to show the owner: this pairing endpoint's id and the PC's LAN address.
    pub fn ticket(&self, lan: SocketAddr) -> String {
        let id = *self.endpoint.id().as_bytes();
        crate::ticket::encode(&id, Some(lan))
    }

    /// Wait for one phone and pair with it. `confirm` gets the six words and returns
    /// true only if the owner pressed "The codes match".
    pub async fn pair_one<F, Fut>(&self, confirm: F) -> Result<PairedPeer, PairError>
    where
        F: FnOnce(&[&str; 6]) -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        let result = tokio::time::timeout(PAIR_TIMEOUT, async {
            let incoming = self.endpoint.accept().await.ok_or(PairError::Connect("listener closed".into()))?;
            let conn = incoming.await.map_err(|e| PairError::Connect(format!("{e:?}")))?;
            let (mut send, mut recv) = conn.accept_bi().await.map_err(|e| PairError::Connect(format!("{e:?}")))?;

            let own = own_identity(&self.identity);
            let mut session = PairingSession::new(Role::Pc, own.clone()).map_err(PairError::Session)?;
            let (phone, phone_eph) = read_hello(&mut recv).await?;
            write_frame(&mut send, &hello_value(&own, session.public_key())).await?;
            let words = session.set_peer(&phone_eph, phone.clone()).map_err(PairError::Session)?;

            if !confirm(&words).await {
                let _ = write_frame(&mut send, &abort_value()).await;
                send.finish().ok();
                conn.closed().await;
                return Err(PairError::Rejected);
            }
            let phone_tag = match read_confirm(&mut recv).await {
                Ok(tag) => tag,
                Err(e) => {
                    // The phone aborted. Close now so it does not wait for an idle timeout.
                    conn.close(0u32.into(), b"aborted");
                    return Err(e);
                }
            };
            if !session.receive_peer_confirm(&phone_tag) {
                let _ = write_frame(&mut send, &abort_value()).await;
                send.finish().ok();
                conn.closed().await;
                return Err(PairError::Protocol("PHONE_CONFIRM_INVALID"));
            }
            let pc_tag = session.confirm_local().map_err(PairError::Session)?;
            write_frame(&mut send, &confirm_value(pc_tag)).await?;
            if session.status() != Status::Paired {
                return Err(PairError::Protocol("NOT_PAIRED"));
            }
            let token = pairing::issue_pairing_token().map_err(PairError::Session)?;
            write_frame(&mut send, &map(vec![("kind", Value::Text("token".into())), ("token", Value::Bytes(token.to_vec()))])).await?;
            send.finish().ok();
            // Keep the connection open until the phone has read the token and closed it.
            conn.closed().await;
            Ok(PairedPeer { identity: phone, token })
        })
        .await
        .map_err(|_| PairError::Timeout)
        .and_then(|r| r);
        // Closing the endpoint sends any queued close frame before the process moves on.
        self.endpoint.close().await;
        result
    }
}

/// The phone side. Connects to the PC's pairing ticket and pairs.
///
/// The connection is closed on every outcome. In iroh, dropping a connection does
/// not close it, and the PC waits for the phone to close after a decision.
pub async fn pair_with_pc<F, Fut>(identity: &Identity, ticket: EndpointAddr, confirm: F) -> Result<PairedPeer, PairError>
where
    F: FnOnce(&[&str; 6]) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let endpoint = Endpoint::builder(presets::N0)
        .alpns(vec![PAIR_ALPN.to_vec()])
        .bind()
        .await
        .map_err(|e| PairError::Setup(format!("{e:?}")))?;
    let conn = endpoint.connect(ticket, PAIR_ALPN).await.map_err(|e| PairError::Connect(format!("{e:?}")))?;
    let result = tokio::time::timeout(PAIR_TIMEOUT, phone_session(&conn, identity, confirm))
        .await
        .map_err(|_| PairError::Timeout)
        .and_then(|r| r);
    conn.close(0u32.into(), b"done");
    endpoint.close().await;
    result
}

async fn phone_session<F, Fut>(conn: &iroh::endpoint::Connection, identity: &Identity, confirm: F) -> Result<PairedPeer, PairError>
where
    F: FnOnce(&[&str; 6]) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let (mut send, mut recv) = conn.open_bi().await.map_err(|e| PairError::Connect(format!("{e:?}")))?;

    let own = own_identity(identity);
    let mut session = PairingSession::new(Role::Phone, own.clone()).map_err(PairError::Session)?;
    write_frame(&mut send, &hello_value(&own, session.public_key())).await?;
    let (pc, pc_eph) = read_hello(&mut recv).await?;
    let words = session.set_peer(&pc_eph, pc.clone()).map_err(PairError::Session)?;

    if !confirm(&words).await {
        let _ = write_frame(&mut send, &abort_value()).await;
        send.finish().ok();
        conn.closed().await;
        return Err(PairError::Rejected);
    }
    let phone_tag = session.confirm_local().map_err(PairError::Session)?;
    write_frame(&mut send, &confirm_value(phone_tag)).await?;
    let pc_tag = read_confirm(&mut recv).await?;
    if !session.receive_peer_confirm(&pc_tag) {
        return Err(PairError::Protocol("PC_CONFIRM_INVALID"));
    }
    if session.status() != Status::Paired {
        return Err(PairError::Protocol("NOT_PAIRED"));
    }
    let token_v = read_frame(&mut recv).await?;
    let m = fields(&token_v)?;
    if kind_of(m)? != "token" {
        return Err(PairError::Protocol("EXPECTED_TOKEN"));
    }
    let raw = crate::protocol::bytes_field(m, "token").map_err(|_| PairError::Protocol("TOKEN_FIELDS"))?;
    let token: [u8; 32] = raw.try_into().map_err(|_| PairError::Protocol("TOKEN_LENGTH"))?;
    Ok(PairedPeer { identity: pc, token })
}
