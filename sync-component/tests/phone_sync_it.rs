//! The phone's queue sending to a real PC node on loopback.
use std::net::SocketAddr;
use std::path::PathBuf;
use sync_component::cbor::Value;
use sync_component::identity::{Identity, Peers};
use sync_component::store::Store;
use sync_component::transport::{PcNode, PhoneClient};
use sync_core::phone_outbox::PhoneOutbox;

fn dir(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("phonesync-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn payload(draft: &str) -> Value {
    Value::Map(vec![("draft_id".into(), Value::Text(draft.into())), ("total_paise".into(), Value::Int(100_00))])
}

#[tokio::test(flavor = "multi_thread")]
async fn queued_messages_reach_the_pc_and_leave_the_queue() {
    let d = dir("sends");
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut pc_peers = Peers::default();
    pc_peers.pair_identity(&phone);
    let mut phone_peers = Peers::default();
    phone_peers.pair_identity(&pc);
    let store = Store::open(&d.join("books.db"), &[9u8; 32]).unwrap();
    let node = PcNode::bind(pc.clone(), pc_peers, store, "127.0.0.1:0".parse().unwrap()).unwrap();
    let addr: SocketAddr = node.local_addr().unwrap();
    tokio::spawn(node.run());

    let client = PhoneClient::bind(phone.clone(), phone_peers, "127.0.0.1:0".parse().unwrap()).unwrap();
    let path = d.join("outbox.cbor");
    let mut outbox = PhoneOutbox::open(&path).unwrap();
    outbox.enqueue(&phone, "m-1", "VOUCHER", &payload("d1")).unwrap();
    outbox.enqueue(&phone, "m-2", "VOUCHER", &payload("d2")).unwrap();

    let out = outbox.run(&client, addr, &pc.device_id).await.unwrap();
    assert_eq!(out.sent, 2);
    assert_eq!(out.pending, 0);
    assert!(out.stopped.is_none());

    // Nothing is left on disk after the PC has acknowledged.
    assert!(PhoneOutbox::open(&path).unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_wait_on_disk_when_the_pc_is_away_and_go_after_restart() {
    let d = dir("waits");
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut phone_peers = Peers::default();
    phone_peers.pair_identity(&pc);
    let client = PhoneClient::bind(phone.clone(), phone_peers, "127.0.0.1:0".parse().unwrap()).unwrap();
    let path = d.join("outbox.cbor");

    let mut outbox = PhoneOutbox::open(&path).unwrap();
    outbox.enqueue(&phone, "m-1", "VOUCHER", &payload("d1")).unwrap();
    // Nothing listens on this port: the PC is away.
    let away: SocketAddr = "127.0.0.1:9".parse().unwrap();
    let out = outbox.run(&client, away, &pc.device_id).await.unwrap();
    assert_eq!(out.sent, 0);
    assert_eq!(out.pending, 1);
    assert!(out.stopped.is_some());
    drop(outbox);

    // The app restarts and the PC is back: the same message goes, with its sequence intact.
    let mut reopened = PhoneOutbox::open(&path).unwrap();
    assert_eq!(reopened.len(), 1);
    let mut pc_peers = Peers::default();
    pc_peers.pair_identity(&phone);
    let store = Store::open(&d.join("books.db"), &[9u8; 32]).unwrap();
    let node = PcNode::bind(pc.clone(), pc_peers, store, "127.0.0.1:0".parse().unwrap()).unwrap();
    let live: SocketAddr = node.local_addr().unwrap();
    tokio::spawn(node.run());
    let out = reopened.run(&client, live, &pc.device_id).await.unwrap();
    assert_eq!(out.sent, 1);
    assert_eq!(out.pending, 0);
    // A new message after the restart continues the sequence, it does not restart at 1.
    let next = reopened.enqueue(&phone, "m-2", "VOUCHER", &payload("d2")).unwrap();
    assert_eq!(next, 2);
}
