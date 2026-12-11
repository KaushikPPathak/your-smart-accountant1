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
use crate::transport::{algs, provider};
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{ClientConfig, Endpoint, RecvStream, SendStream, ServerConfig};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

pub const PAIR_ALPN: &[u8] = b"acct-pair/1";
/// UDP port the PC listens on for pairing. The PC firewall rule opens this port.
pub const PAIR_PORT: u16 = 47471;
pub const PAIR_SERVER_NAME: &str = "accounting-pair";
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

/// The PC side. Listens for one phone at a time.
pub struct PairingListener {
    endpoint: Endpoint,
    identity: Identity,
}

impl PairingListener {
    pub fn bind(identity: Identity, addr: SocketAddr) -> Result<PairingListener, PairError> {
        let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(provider()))
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| PairError::Setup(e.to_string()))?
            .with_no_client_auth()
            .with_single_cert(vec![identity.cert()], identity.key())
            .map_err(|e| PairError::Setup(e.to_string()))?;
        tls.alpn_protocols = vec![PAIR_ALPN.to_vec()];
        let cfg = ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(tls).map_err(|e| PairError::Setup(e.to_string()))?));
        let endpoint = Endpoint::server(cfg, addr).map_err(|e| PairError::Setup(e.to_string()))?;
        Ok(PairingListener { endpoint, identity })
    }

    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.endpoint.local_addr()
    }

    /// Wait for one phone and pair with it. `confirm` gets the six words and returns
    /// true only if the owner pressed "The codes match".
    pub async fn pair_one<F, Fut>(&self, confirm: F) -> Result<PairedPeer, PairError>
    where
        F: FnOnce(&[&str; 6]) -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        tokio::time::timeout(PAIR_TIMEOUT, async {
            let incoming = self.endpoint.accept().await.ok_or(PairError::Connect("listener closed".into()))?;
            let conn = incoming.await.map_err(|e| PairError::Connect(e.to_string()))?;
            let (mut send, mut recv) = conn.accept_bi().await.map_err(|e| PairError::Connect(e.to_string()))?;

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
            let phone_tag = read_confirm(&mut recv).await?;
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
        .map_err(|_| PairError::Timeout)?
    }
}

/// Accepts any server certificate. Only used for the unauthenticated pairing
/// connection; the handshake signature is still checked, and the owners' words
/// are what authenticate the connection.
#[derive(Debug)]
struct AnyPairingServer;

impl ServerCertVerifier for AnyPairingServer {
    fn verify_server_cert(&self, _e: &CertificateDer<'_>, _i: &[CertificateDer<'_>], _n: &ServerName<'_>, _o: &[u8], _now: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(m, c, d, &algs())
    }
    fn verify_tls13_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(m, c, d, &algs())
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        algs().supported_schemes()
    }
}

/// The phone side. Connects to the PC's pairing address and pairs.
pub async fn pair_with_pc<F, Fut>(identity: &Identity, addr: SocketAddr, confirm: F) -> Result<PairedPeer, PairError>
where
    F: FnOnce(&[&str; 6]) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    tokio::time::timeout(PAIR_TIMEOUT, async {
        let mut tls = rustls::ClientConfig::builder_with_provider(Arc::new(provider()))
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| PairError::Setup(e.to_string()))?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AnyPairingServer))
            .with_no_client_auth();
        tls.alpn_protocols = vec![PAIR_ALPN.to_vec()];
        let mut endpoint = Endpoint::client("0.0.0.0:0".parse().expect("valid address")).map_err(|e| PairError::Setup(e.to_string()))?;
        endpoint.set_default_client_config(ClientConfig::new(Arc::new(QuicClientConfig::try_from(tls).map_err(|e| PairError::Setup(e.to_string()))?)));

        let conn = endpoint
            .connect(addr, PAIR_SERVER_NAME)
            .map_err(|e| PairError::Connect(e.to_string()))?
            .await
            .map_err(|e| PairError::Connect(e.to_string()))?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| PairError::Connect(e.to_string()))?;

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
        conn.close(0u32.into(), b"paired");
        Ok(PairedPeer { identity: pc, token })
    })
    .await
    .map_err(|_| PairError::Timeout)?
}
