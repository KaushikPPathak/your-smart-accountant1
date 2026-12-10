//! The phone's send queue against a loopback PC node.
use std::net::SocketAddr;
use std::path::PathBuf;
use sync_component::cbor::Value;
use sync_component::identity::{Identity, Peers};
use sync_component::outbox::{Outbox, RunEnd};
use sync_component::protocol::{build_envelope, EnvelopeFields};
use sync_component::store::Store;
use sync_component::transport::{PcNode, PhoneClient};

const KEY: [u8; 32] = [5u8; 32];

fn temp_db(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("outbox-{}-{}.db", name, std::process::id()));
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{}", p.display(), ext));
    }
    p
}

fn msg(phone: &Identity, seq: i64) -> (sync_component::protocol::Envelope, Vec<u8>) {
    let id = format!("m-{seq}");
    let draft = format!("d{seq}");
    let payload = Value::Map(vec![("draft_id".into(), Value::Text(draft))]);
    build_envelope(
        &EnvelopeFields { msg_id: &id, msg_type: "VOUCHER", device_id: &phone.device_id, epoch_id: "epoch-1", seq, from_seq: seq, to_seq: seq },
        &payload,
        phone,
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn queue_empties_in_order_when_pc_is_up() {
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut pc_peers = Peers::default();
    pc_peers.pair_identity(&phone);
    let mut phone_peers = Peers::default();
    phone_peers.pair_identity(&pc);
    let node = PcNode::bind(pc.clone(), pc_peers, Store::open(&temp_db("up"), &KEY).unwrap(), "127.0.0.1:0".parse().unwrap()).unwrap();
    let addr: SocketAddr = node.local_addr().unwrap();
    tokio::spawn(node.run());
    let client = PhoneClient::bind(phone.clone(), phone_peers, "127.0.0.1:0".parse().unwrap()).unwrap();

    let mut q = Outbox::default();
    // Pushed out of order on purpose; the queue sends by sequence.
    for seq in [3, 1, 2] {
        let (e, s) = msg(&phone, seq);
        q.push(e, s);
    }
    let (receipts, end) = q.run(&client, addr, &pc.device_id).await;
    assert_eq!(end, RunEnd::Empty);
    assert!(q.is_empty());
    let acked: Vec<&str> = receipts.iter().map(|r| r.acked_msg_id.as_str()).collect();
    assert_eq!(acked, ["m-1", "m-2", "m-3"]);
    assert_eq!(receipts.last().unwrap().receiver_last_contiguous, 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn unreachable_pc_keeps_everything_queued() {
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut phone_peers = Peers::default();
    phone_peers.pair_identity(&pc);
    let client = PhoneClient::bind(phone.clone(), phone_peers, "127.0.0.1:0".parse().unwrap()).unwrap();
    // Nothing listens on this port.
    let dead: SocketAddr = "127.0.0.1:9".parse().unwrap();

    let mut q = Outbox::default();
    for seq in [1, 2] {
        let (e, s) = msg(&phone, seq);
        q.push(e, s);
    }
    let (receipts, end) = q.run(&client, dead, &pc.device_id).await;
    assert!(receipts.is_empty());
    assert!(matches!(end, RunEnd::Stopped(_)));
    assert_eq!(q.len(), 2);
}
