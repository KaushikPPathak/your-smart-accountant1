//! Direct device-to-device transport (design v5.2 §5): QUIC with TLS 1.3 and
//! mutual authentication. Each side accepts only certificates whose device id is
//! paired. There is no relay: the phone connects to the PC's address.
//!
//! Exchange: the phone opens one bidirectional stream, writes one CBOR request
//! `{env, sig}` and finishes the stream. The PC replies on the same stream with
//! `{receipt, sig}` (signed by the PC) or `{error}`, and finishes. The request is
//! bounded by MAX_MESSAGE_BYTES, and the end of the stream marks the frame.

use crate::cbor::{self, Value};
use crate::identity::{device_id_of, Identity, Peers};
use crate::inbox::{self, InboxError, Outcome};
use crate::protocol::{self, Envelope, Receipt, Signer};
use crate::store::Store;
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{ClientConfig, Connection, Endpoint, ServerConfig};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{DigitallySignedStruct, DistinguishedName, SignatureScheme};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const ALPN: &[u8] = b"acct-sync/1";
pub const SERVER_NAME: &str = "accounting-sync";
pub const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug)]
pub enum TransportError {
    Setup(String),
    Connect(String),
    /// The PC answered with an error reason (for example BUFFER_FULL). The phone keeps the message and retries.
    Refused(String),
    /// The reply is not a valid receipt for this message from the expected device.
    BadReceipt(&'static str),
}

fn setup<E: std::fmt::Display>(e: E) -> TransportError {
    TransportError::Setup(e.to_string())
}

/// The ring provider. The deprecation note is about post-quantum key exchange, which this
/// protocol does not use; ring is the only backend built here.
#[allow(deprecated)]
pub(crate) fn provider() -> rustls::crypto::CryptoProvider {
    rustls::crypto::ring::default_provider()
}

pub(crate) fn algs() -> rustls::crypto::WebPkiSupportedAlgorithms {
    provider().signature_verification_algorithms
}

fn pin(peers: &RwLock<Peers>, der: &[u8]) -> Result<(), rustls::Error> {
    let peers = peers.read().map_err(|_| rustls::Error::General("peer list unavailable".into()))?;
    if peers.contains(&device_id_of(der)) {
        Ok(())
    } else {
        Err(rustls::Error::General("certificate is not a paired device".into()))
    }
}

#[derive(Debug)]
struct PinnedServer(Arc<RwLock<Peers>>);

impl ServerCertVerifier for PinnedServer {
    fn verify_server_cert(&self, end_entity: &CertificateDer<'_>, _i: &[CertificateDer<'_>], _n: &ServerName<'_>, _o: &[u8], _now: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
        pin(&self.0, end_entity)?;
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

#[derive(Debug)]
struct PinnedClient(Arc<RwLock<Peers>>);

impl ClientCertVerifier for PinnedClient {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }
    fn verify_client_cert(&self, end_entity: &CertificateDer<'_>, _i: &[CertificateDer<'_>], _now: UnixTime) -> Result<ClientCertVerified, rustls::Error> {
        pin(&self.0, end_entity)?;
        Ok(ClientCertVerified::assertion())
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

fn server_config(id: &Identity, peers: Arc<RwLock<Peers>>) -> Result<ServerConfig, TransportError> {
    let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(provider()))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(setup)?
        .with_client_cert_verifier(Arc::new(PinnedClient(peers)))
        .with_single_cert(vec![id.cert()], id.key())
        .map_err(setup)?;
    tls.alpn_protocols = vec![ALPN.to_vec()];
    Ok(ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(tls).map_err(setup)?)))
}

fn client_config(id: &Identity, peers: Arc<RwLock<Peers>>) -> Result<ClientConfig, TransportError> {
    let mut tls = rustls::ClientConfig::builder_with_provider(Arc::new(provider()))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(setup)?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedServer(peers)))
        .with_client_auth_cert(vec![id.cert()], id.key())
        .map_err(setup)?;
    tls.alpn_protocols = vec![ALPN.to_vec()];
    Ok(ClientConfig::new(Arc::new(QuicClientConfig::try_from(tls).map_err(setup)?)))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn map(entries: Vec<(&str, Value)>) -> Value {
    Value::Map(entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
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
}

impl PcNode {
    pub fn bind(identity: Identity, peers: Peers, store: Store, addr: SocketAddr) -> Result<PcNode, TransportError> {
        let peers = Arc::new(RwLock::new(peers));
        let endpoint = Endpoint::server(server_config(&identity, peers.clone())?, addr).map_err(setup)?;
        Ok(PcNode { endpoint, ctx: Arc::new(PcContext { identity, peers, store: Arc::new(Mutex::new(store)) }) })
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
        self.endpoint.local_addr()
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
    let peer = match peer_device(&conn) {
        Some(p) => p,
        None => return,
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

fn peer_device(conn: &Connection) -> Option<String> {
    let certs = conn.peer_identity()?.downcast::<Vec<CertificateDer<'static>>>().ok()?;
    certs.first().map(|c| device_id_of(c))
}

async fn handle_request(ctx: &Arc<PcContext>, peer: &str, bytes: &[u8]) -> Vec<u8> {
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

/// The phone side: sends messages to a paired PC and checks its receipts.
pub struct PhoneClient {
    endpoint: Endpoint,
    identity: Identity,
    peers: Peers,
}

impl PhoneClient {
    pub fn bind(identity: Identity, peers: Peers, addr: SocketAddr) -> Result<PhoneClient, TransportError> {
        let mut endpoint = Endpoint::client(addr).map_err(setup)?;
        endpoint.set_default_client_config(client_config(&identity, Arc::new(RwLock::new(peers.clone())))?);
        Ok(PhoneClient { endpoint, identity, peers })
    }

    /// Send one signed message and return the PC's verified receipt.
    pub async fn send(&self, addr: SocketAddr, pc_device_id: &str, env: &Envelope, sig: &[u8]) -> Result<Receipt, TransportError> {
        let conn = self
            .endpoint
            .connect(addr, SERVER_NAME)
            .map_err(|e| TransportError::Connect(e.to_string()))?
            .await
            .map_err(|e| TransportError::Connect(e.to_string()))?;
        if peer_device(&conn).as_deref() != Some(pc_device_id) {
            return Err(TransportError::BadReceipt("PEER"));
        }
        let request = cbor::encode(&map(vec![("env", protocol::envelope_to_value(env)), ("sig", Value::Bytes(sig.to_vec()))])).map_err(|_| TransportError::BadReceipt("ENCODE"))?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| TransportError::Connect(e.to_string()))?;
        send.write_all(&request).await.map_err(|e| TransportError::Connect(e.to_string()))?;
        send.finish().map_err(|e| TransportError::Connect(e.to_string()))?;
        let reply = recv.read_to_end(MAX_MESSAGE_BYTES).await.map_err(|e| TransportError::Connect(e.to_string()))?;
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

/// Outcome of a received message, for callers that only need to know what happened.
pub fn is_applied(o: &Outcome) -> bool {
    matches!(o, Outcome::New | Outcome::Edited | Outcome::LateArrival)
}
