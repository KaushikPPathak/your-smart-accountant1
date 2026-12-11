//! The PC's pairing commands, end to end on loopback: start, show the words,
//! the owner decides, the phone is saved and can then sync.
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use sync_component::cbor::{self, Value};
use sync_component::identity::{Identity, Peers};
use sync_component::pair_channel::{pair_with_pc, PairError};
use sync_component::service::{DataDir, PcService};
use sync_component::store::Store;

const LOOPBACK: &str = "127.0.0.1:0";

fn dir(name: &str) -> DataDir {
    let mut p = std::env::temp_dir();
    p.push(format!("pcpair-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    DataDir(p)
}

fn request(cmd: &str, extra: Vec<(&str, Value)>) -> Vec<u8> {
    let mut entries = vec![("cmd".to_string(), Value::Text(cmd.into()))];
    entries.extend(extra.into_iter().map(|(k, v)| (k.to_string(), v)));
    cbor::encode(&Value::Map(entries)).unwrap()
}

fn ask(svc: &PcService, cmd: &str, extra: Vec<(&str, Value)>) -> Vec<(String, Value)> {
    match cbor::decode(&svc.handle(&request(cmd, extra))).unwrap() {
        Value::Map(m) => m,
        other => panic!("reply is not a map: {other:?}"),
    }
}

fn get<'a>(m: &'a [(String, Value)], k: &str) -> Option<&'a Value> {
    m.iter().find(|(x, _)| x == k).map(|(_, v)| v)
}

fn state(m: &[(String, Value)]) -> String {
    match get(m, "state") {
        Some(Value::Text(s)) => s.clone(),
        _ => panic!("no state in {m:?}"),
    }
}

async fn wait_for(svc: &PcService, want: &str) -> Vec<(String, Value)> {
    for _ in 0..200 {
        let m = ask(svc, "pair_status", vec![]);
        if state(&m) == want {
            return m;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("never reached state {want}");
}

fn service(name: &str, peers: Arc<RwLock<Peers>>) -> (PcService, Identity, DataDir) {
    let d = dir(name);
    std::fs::create_dir_all(&d.0).unwrap();
    let pc = Identity::generate("pc.test").unwrap();
    let store = Store::open(&d.0.join("books.db"), &[3u8; 32]).unwrap();
    let addr = free_loopback();
    let svc = PcService::new(d.clone(), pc.clone(), peers, Arc::new(Mutex::new(store)), addr);
    (svc, pc, d)
}

#[tokio::test(flavor = "multi_thread")]
async fn owner_accepts_and_the_phone_is_saved_and_recognised() {
    let peers = Arc::new(RwLock::new(Peers::default()));
    let (svc, pc, d) = service("accept", peers.clone());
    let phone = Identity::generate("phone.test").unwrap();

    let started = ask(&svc, "pair_start", vec![]);
    assert_eq!(state(&started), "waiting");
    let ticket = ticket_from(&started);

    let phone_side = tokio::spawn({
        let phone = phone.clone();
        async move { pair_with_pc(&phone, ticket.clone(), |_| async { true }).await }
    });

    let shown = wait_for(&svc, "show_code").await;
    match get(&shown, "words") {
        Some(Value::Array(w)) => assert_eq!(w.len(), 6),
        _ => panic!("no words"),
    }
    let decided = ask(&svc, "pair_decide", vec![("accept", Value::Bool(true))]);
    assert_eq!(state(&decided), "deciding");
    let done = wait_for(&svc, "paired").await;
    assert_eq!(get(&done, "device_id"), Some(&Value::Text(phone.device_id.clone())));

    let phone_result = phone_side.await.unwrap();
    assert!(phone_result.is_ok(), "phone side: {phone_result:?}");

    // Saved to the file and to the live list.
    let saved = sync_component::service::load_peers(&d.peers()).unwrap();
    assert!(saved.contains(&phone.device_id));
    assert!(peers.read().unwrap().contains(&phone.device_id));
    assert_eq!(pc.device_id.len(), 64);
}

#[tokio::test(flavor = "multi_thread")]
async fn owner_rejecting_leaves_no_phone_paired() {
    let peers = Arc::new(RwLock::new(Peers::default()));
    let (svc, _pc, d) = service("reject", peers.clone());
    let phone = Identity::generate("phone.test").unwrap();
    let started = ask(&svc, "pair_start", vec![]);
    let ticket = ticket_from(&started);
    let phone_side = tokio::spawn({
        let phone = phone.clone();
        async move { pair_with_pc(&phone, ticket.clone(), |_| async { true }).await }
    });
    wait_for(&svc, "show_code").await;
    ask(&svc, "pair_decide", vec![("accept", Value::Bool(false))]);
    let failed = wait_for(&svc, "failed").await;
    assert_eq!(get(&failed, "reason"), Some(&Value::Text("REJECTED".into())));
    assert!(matches!(phone_side.await.unwrap(), Err(PairError::Rejected)));
    assert!(sync_component::service::load_peers(&d.peers()).unwrap().is_empty());
    assert!(!peers.read().unwrap().contains(&phone.device_id));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_start_while_pairing_is_refused_and_decide_needs_words() {
    let peers = Arc::new(RwLock::new(Peers::default()));
    let (svc, _pc, _d) = service("second", peers);
    let first = ask(&svc, "pair_start", vec![]);
    assert_eq!(state(&first), "waiting");
    let second = ask(&svc, "pair_start", vec![]);
    assert!(matches!(get(&second, "error"), Some(Value::Text(t)) if t == "ALREADY_PAIRING"));
    let early = ask(&svc, "pair_decide", vec![("accept", Value::Bool(true))]);
    assert!(matches!(get(&early, "error"), Some(Value::Text(t)) if t == "NOT_SHOWING_CODE"));
    let cancelled = ask(&svc, "pair_cancel", vec![]);
    assert_eq!(state(&cancelled), "idle");
}

#[tokio::test(flavor = "multi_thread")]
async fn status_still_works_through_the_service() {
    let peers = Arc::new(RwLock::new(Peers::default()));
    let (svc, pc, _d) = service("status", peers);
    let m = ask(&svc, "status", vec![]);
    assert_eq!(get(&m, "device_id"), Some(&Value::Text(pc.device_id.clone())));
    assert_eq!(get(&m, "paired"), Some(&Value::Int(0)));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_phone_paired_now_can_sync_without_a_restart() {
    use sync_component::protocol::{build_envelope, EnvelopeFields};
    use sync_component::transport::{PcNode, PhoneClient};

    let d = dir("syncafter");
    std::fs::create_dir_all(&d.0).unwrap();
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let store = Store::open(&d.0.join("books.db"), &[3u8; 32]).unwrap();
    let node = PcNode::bind(pc.clone(), Peers::default(), store, LOOPBACK.parse().unwrap()).await.unwrap();
    let sync_addr = node.local_addr().unwrap();
    let shared_store = node.shared_store();
    let live_peers = node.peers_handle();
    tokio::spawn(node.run());

    let pair_addr = free_loopback();
    let svc = PcService::new(d.clone(), pc.clone(), live_peers, shared_store, pair_addr);

    let started = ask(&svc, "pair_start", vec![]);
    let ticket = ticket_from(&started);
    let phone_side = tokio::spawn({
        let phone = phone.clone();
        async move { pair_with_pc(&phone, ticket.clone(), |_| async { true }).await }
    });
    wait_for(&svc, "show_code").await;
    ask(&svc, "pair_decide", vec![("accept", Value::Bool(true))]);
    wait_for(&svc, "paired").await;
    let pc_identity = phone_side.await.unwrap().expect("paired");

    // The phone now trusts the PC; the PC trusts the phone through the live list.
    let mut phone_peers = Peers::default();
    phone_peers.pair(&pc_identity.identity.device_id, &pc_identity.identity.sign_public_key);
    let client = PhoneClient::bind(phone.clone(), phone_peers).await.unwrap();
    let payload = Value::Map(vec![("draft_id".into(), Value::Text("d-new".into()))]);
    let (env, sig) = build_envelope(
        &EnvelopeFields { msg_id: "m-new", msg_type: "VOUCHER", device_id: &phone.device_id, epoch_id: "epoch-1", seq: 1, from_seq: 1, to_seq: 1 },
        &payload,
        &phone,
    );
    let receipt = client.send(sync_addr, &pc.device_id, &env, &sig).await.expect("synced right after pairing");
    assert_eq!(receipt.acked_msg_id, "m-new");
}

/// The pairing ticket in the PC's reply, decoded as the phone would decode it.
fn ticket_from(reply: &[(String, Value)]) -> iroh::EndpointAddr {
    match get(reply, "ticket") {
        Some(Value::Text(t)) => sync_core::ticket::decode(t).expect("ticket decodes"),
        _ => panic!("reply has no ticket"),
    }
}

/// A loopback address with a port that is free right now, so the ticket can name it.
fn free_loopback() -> SocketAddr {
    let s = std::net::UdpSocket::bind("127.0.0.1:0").expect("bind");
    s.local_addr().expect("addr")
}
