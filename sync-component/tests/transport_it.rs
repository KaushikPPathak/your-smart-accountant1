//! Loopback tests for the QUIC transport: a PC node and phone clients on 127.0.0.1.
use std::net::SocketAddr;
use std::path::PathBuf;
use sync_component::cbor::Value;
use sync_component::identity::{Identity, Peers};
use sync_component::protocol::{build_envelope, Envelope, EnvelopeFields};
use sync_component::store::Store;
use sync_component::transport::{PcNode, PhoneClient, TransportError};

const KEY: [u8; 32] = [7u8; 32];
const LOOPBACK: &str = "127.0.0.1:0";

fn temp_db(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("transport-{}-{}.db", name, std::process::id()));
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{}", p.display(), ext));
    }
    p
}

fn voucher(signer: &Identity, device_id: &str, msg_id: &str, seq: i64, draft: &str) -> (Envelope, Vec<u8>) {
    let payload = Value::Map(vec![
        ("draft_id".into(), Value::Text(draft.into())),
        ("total_paise".into(), Value::Int(2_950_000)),
    ]);
    build_envelope(
        &EnvelopeFields { msg_id, msg_type: "VOUCHER", device_id, epoch_id: "epoch-1", seq, from_seq: seq, to_seq: seq },
        &payload,
        signer,
    )
}

struct Pair {
    pc: Identity,
    phone: Identity,
    addr: SocketAddr,
    phone_client: PhoneClient,
}

/// Start a PC node with the phone paired on both sides. Returns the PC address.
async fn start(name: &str) -> Pair {
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut pc_peers = Peers::default();
    pc_peers.pair_identity(&phone);
    let mut phone_peers = Peers::default();
    phone_peers.pair_identity(&pc);

    let store = Store::open(&temp_db(name), &KEY).unwrap();
    let node = PcNode::bind(pc.clone(), pc_peers, store, LOOPBACK.parse().unwrap()).await.unwrap();
    let addr = node.local_addr().unwrap();
    tokio::spawn(node.run());

    let phone_client = PhoneClient::bind(phone.clone(), phone_peers).await.unwrap();
    Pair { pc, phone, addr, phone_client }
}

#[tokio::test(flavor = "multi_thread")]
async fn voucher_is_received_and_receipt_is_verified() {
    let p = start("happy").await;
    let (env, sig) = voucher(&p.phone, &p.phone.device_id, "m-1", 1, "d1");
    let r = p.phone_client.send(p.addr, &p.pc.device_id, &env, &sig).await.unwrap();
    assert_eq!(r.acked_msg_id, "m-1");
    assert_eq!(r.acked_hash, env.payload_hash);
    assert_eq!(r.receiver_last_contiguous, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn resending_the_same_message_gets_a_fresh_receipt() {
    let p = start("resend").await;
    let (env, sig) = voucher(&p.phone, &p.phone.device_id, "m-1", 1, "d1");
    p.phone_client.send(p.addr, &p.pc.device_id, &env, &sig).await.unwrap();
    let again = p.phone_client.send(p.addr, &p.pc.device_id, &env, &sig).await.unwrap();
    assert_eq!(again.acked_msg_id, "m-1");
    assert_eq!(again.receiver_last_contiguous, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn unpaired_device_is_refused_at_the_handshake() {
    let p = start("unpaired").await;
    let stranger = Identity::generate("stranger.test").unwrap();
    let mut peers = Peers::default();
    peers.pair_identity(&p.pc);
    let client = PhoneClient::bind(stranger.clone(), peers).await.unwrap();
    let (env, sig) = voucher(&stranger, &stranger.device_id, "m-x", 1, "dx");
    let err = client.send(p.addr, &p.pc.device_id, &env, &sig).await.unwrap_err();
    assert!(matches!(err, TransportError::Connect(_)), "got {err:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn tampered_signature_is_refused() {
    let p = start("tamper").await;
    let (env, mut sig) = voucher(&p.phone, &p.phone.device_id, "m-1", 1, "d1");
    sig[0] ^= 0xff;
    let err = p.phone_client.send(p.addr, &p.pc.device_id, &env, &sig).await.unwrap_err();
    match err {
        TransportError::Refused(reason) => assert_eq!(reason, "SIGNATURE"),
        other => panic!("expected refusal, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn paired_phone_cannot_send_as_another_device() {
    // Phone 1 is paired. Its certificate is the one the PC sees, so an envelope
    // that names phone 1 as device_id must come from phone 1's connection.
    let pc = Identity::generate("pc.test").unwrap();
    let phone1 = Identity::generate("phone1.test").unwrap();
    let phone2 = Identity::generate("phone2.test").unwrap();
    let mut pc_peers = Peers::default();
    pc_peers.pair_identity(&phone1);
    pc_peers.pair_identity(&phone2);
    let mut phone2_peers = Peers::default();
    phone2_peers.pair_identity(&pc);
    let store = Store::open(&temp_db("impersonate"), &KEY).unwrap();
    let node = PcNode::bind(pc.clone(), pc_peers, store, LOOPBACK.parse().unwrap()).await.unwrap();
    let addr = node.local_addr().unwrap();
    tokio::spawn(node.run());

    let client = PhoneClient::bind(phone2.clone(), phone2_peers).await.unwrap();
    // Signed by phone 2's key but claiming phone 1's device id.
    let (env, sig) = voucher(&phone2, &phone1.device_id, "m-evil", 1, "dev");
    let err = client.send(addr, &pc.device_id, &env, &sig).await.unwrap_err();
    match err {
        TransportError::Refused(reason) => assert_eq!(reason, "PEER_MISMATCH"),
        other => panic!("expected PEER_MISMATCH, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn receipt_from_an_unexpected_pc_is_rejected() {
    let p = start("wrongpc").await;
    let (env, sig) = voucher(&p.phone, &p.phone.device_id, "m-1", 1, "d1");
    let other = Identity::generate("other.test").unwrap();
    let err = p.phone_client.send(p.addr, &other.device_id, &env, &sig).await.unwrap_err();
    assert!(matches!(err, TransportError::BadReceipt("PEER")), "got {err:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn phone_reports_its_device_id() {
    let p = start("devid").await;
    assert_eq!(p.phone_client.device_id(), p.phone.device_id);
    let _ = p.phone_client.sign(b"x");
}

#[tokio::test(flavor = "multi_thread")]
async fn paired_phone_asks_for_voucher_status() {
    let dir = std::env::temp_dir().join(format!("status-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join(sync_component::transport::VOUCHER_STATUS),
        "t-1\tready\t\nt-2\tposted\tS/1\nt-3\tno_form\t\n",
    )
    .unwrap();

    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut pc_peers = Peers::default();
    pc_peers.pair_identity(&phone);
    let mut phone_peers = Peers::default();
    phone_peers.pair_identity(&pc);
    let store = Store::open(&temp_db("status"), &KEY).unwrap();
    let node = PcNode::bind(pc.clone(), pc_peers, store, LOOPBACK.parse().unwrap()).await.unwrap().with_snapshot(dir.clone());
    let addr = node.local_addr().unwrap();
    tokio::spawn(node.run());
    let client = PhoneClient::bind(phone.clone(), phone_peers).await.unwrap();

    let ids = vec!["t-1".to_string(), "t-2".to_string(), "t-3".to_string(), "t-9".to_string()];
    let text = client.voucher_status(addr, &pc.device_id, &ids).await.unwrap();
    assert_eq!(
        text,
        "t-1\tready\t\nt-2\tposted\tS/1\nt-3\tno_form\t\nt-9\tunknown\t"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn paired_phone_pulls_one_companys_snapshot() {
    let dir = std::env::temp_dir().join(format!("snapshot-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let _ = std::fs::remove_file(dir.join("fy-snapshot-co-a.json"));
    let _ = std::fs::remove_file(dir.join("fy-snapshot-co-b.json"));

    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut pc_peers = Peers::default();
    pc_peers.pair_identity(&phone);
    let mut phone_peers = Peers::default();
    phone_peers.pair_identity(&pc);
    let store = Store::open(&temp_db("pull"), &KEY).unwrap();
    let node = PcNode::bind(pc.clone(), pc_peers, store, LOOPBACK.parse().unwrap()).await.unwrap().with_snapshot(dir.clone());
    let addr = node.local_addr().unwrap();
    tokio::spawn(node.run());
    let client = PhoneClient::bind(phone.clone(), phone_peers).await.unwrap();

    // No snapshot for this company yet: the PC refuses, and the phone sees the reason.
    match client.pull_snapshot(addr, &pc.device_id, "co-a", "Test phone", None).await {
        Err(TransportError::Refused(r)) => assert_eq!(r, "NO_SNAPSHOT"),
        other => panic!("expected NO_SNAPSHOT, got {other:?}"),
    }
    // A company id that is not a safe file name is refused.
    match client.pull_snapshot(addr, &pc.device_id, "../secret", "Test phone", None).await {
        Err(TransportError::Refused(r)) => assert_eq!(r, "BAD_COMPANY"),
        other => panic!("expected BAD_COMPANY, got {other:?}"),
    }

    std::fs::write(dir.join("fy-snapshot-co-a.json"), b"{\"company\":\"A\"}").unwrap();
    std::fs::write(dir.join("fy-snapshot-co-b.json"), b"{\"company\":\"B\"}").unwrap();
    let first = client.pull_snapshot(addr, &pc.device_id, "co-a", "LG-K41S", None).await.unwrap();
    let (bytes, version) = match first {
        sync_core::transport::PullReply::Snapshot { bytes, version } => (bytes, version),
        other => panic!("expected the file, got {other:?}"),
    };
    assert_eq!(bytes, b"{\"company\":\"A\"}");
    assert_eq!(version, sync_core::transport::snapshot_version(&bytes));
    // Asking again with that version: the PC says nothing has changed.
    match client.pull_snapshot(addr, &pc.device_id, "co-a", "LG-K41S", Some(&version)).await.unwrap() {
        sync_core::transport::PullReply::Unchanged => {}
        other => panic!("expected Unchanged, got {other:?}"),
    }
    // Once the PC's file changes, the same version is no longer current.
    std::fs::write(dir.join("fy-snapshot-co-a.json"), b"{\"company\":\"A2\"}").unwrap();
    match client.pull_snapshot(addr, &pc.device_id, "co-a", "LG-K41S", Some(&version)).await.unwrap() {
        sync_core::transport::PullReply::Snapshot { bytes, .. } => assert_eq!(bytes, b"{\"company\":\"A2\"}"),
        other => panic!("expected the new file, got {other:?}"),
    }
    let second = client.pull_snapshot(addr, &pc.device_id, "co-b", "LG-K41S", None).await.unwrap();
    match second {
        sync_core::transport::PullReply::Snapshot { bytes, .. } => assert_eq!(bytes, b"{\"company\":\"B\"}"),
        other => panic!("expected the file, got {other:?}"),
    }
    // Both fetches are in the log with the phone's name.
    let log = std::fs::read_to_string(dir.join(sync_component::transport::FETCH_LOG)).unwrap();
    assert!(log.contains("co-a") && log.contains("co-b") && log.contains("LG-K41S"));
}

#[tokio::test(flavor = "multi_thread")]
async fn paired_phone_lists_the_companies_the_pc_shares() {
    let dir = std::env::temp_dir().join(format!("companies-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let _ = std::fs::remove_file(dir.join(sync_component::transport::COMPANY_INDEX));

    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut pc_peers = Peers::default();
    pc_peers.pair_identity(&phone);
    let mut phone_peers = Peers::default();
    phone_peers.pair_identity(&pc);
    let store = Store::open(&temp_db("companies"), &KEY).unwrap();
    let node = PcNode::bind(pc.clone(), pc_peers, store, LOOPBACK.parse().unwrap()).await.unwrap().with_snapshot(dir.clone());
    let addr = node.local_addr().unwrap();
    tokio::spawn(node.run());
    let client = PhoneClient::bind(phone.clone(), phone_peers).await.unwrap();

    // No index written yet: the PC refuses.
    match client.list_companies(addr, &pc.device_id).await {
        Err(TransportError::Refused(r)) => assert_eq!(r, "NO_SNAPSHOT"),
        other => panic!("expected NO_SNAPSHOT, got {other:?}"),
    }
    std::fs::write(dir.join(sync_component::transport::COMPANY_INDEX), "co-a\tMontu Traders\nco-b\tAvni Exports\n").unwrap();
    let text = client.list_companies(addr, &pc.device_id).await.unwrap();
    assert_eq!(text, "co-a\tMontu Traders\nco-b\tAvni Exports\n");
}

/// A PC node serving `dir`, and a paired phone client for it.
async fn serve_generations(name: &str, dir: PathBuf) -> (std::net::SocketAddr, String, PhoneClient) {
    std::fs::create_dir_all(&dir).unwrap();
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut pc_peers = Peers::default();
    pc_peers.pair_identity(&phone);
    let mut phone_peers = Peers::default();
    phone_peers.pair_identity(&pc);
    let store = Store::open(&temp_db(name), &KEY).unwrap();
    let node = PcNode::bind(pc.clone(), pc_peers, store, LOOPBACK.parse().unwrap()).await.unwrap().with_snapshot(dir);
    let addr = node.local_addr().unwrap();
    tokio::spawn(node.run());
    let client = PhoneClient::bind(phone.clone(), phone_peers).await.unwrap();
    (addr, pc.device_id.clone(), client)
}

fn fresh(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("gen-serve-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[tokio::test(flavor = "multi_thread")]
async fn unchanged_poll_reads_no_snapshot_bytes() {
    let dir = fresh("unchanged");
    let v1 = snapshot_gen::publish(&dir, "co-g", b"{\"books\":\"v1\"}").unwrap();
    let (addr, pc_id, client) = serve_generations("unchanged", dir.clone()).await;

    let first = client.pull_snapshot(addr, &pc_id, "co-g", "LG-K41S", None).await.unwrap();
    assert!(matches!(first, sync_core::transport::PullReply::Snapshot { .. }));

    // Overwrite the generation file with same-length bytes that hash differently. A PC that
    // read and hashed the file for this poll would notice; the presence check alone must
    // answer "unchanged".
    let path = dir.join(snapshot_gen::generation_name("co-g", &v1));
    std::fs::write(&path, b"{\"books\":\"XX\"}").unwrap();
    match client.pull_snapshot(addr, &pc_id, "co-g", "LG-K41S", Some(&v1)).await.unwrap() {
        sync_core::transport::PullReply::Unchanged => {}
        other => panic!("expected Unchanged with no snapshot bytes read, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn up_to_date_phone_gets_a_recoverable_error_when_the_generation_file_is_missing() {
    let dir = fresh("missing-uptodate");
    let v1 = snapshot_gen::publish(&dir, "co-m", b"{\"books\":\"v1\"}").unwrap();
    let (addr, pc_id, client) = serve_generations("missing-uptodate", dir.clone()).await;
    std::fs::remove_file(dir.join(snapshot_gen::generation_name("co-m", &v1))).unwrap();

    match client.pull_snapshot(addr, &pc_id, "co-m", "LG-K41S", Some(&v1)).await {
        Err(TransportError::Refused(r)) => assert_eq!(r, "SNAPSHOT_MISSING"),
        other => panic!("expected SNAPSHOT_MISSING, got {other:?}"),
    }
    assert!(snapshot_gen::take_republish_request(&dir, "co-m").unwrap(), "the desktop must be asked to republish");
}

#[tokio::test(flavor = "multi_thread")]
async fn first_time_phone_gets_a_recoverable_error_when_the_generation_file_is_missing() {
    let dir = fresh("missing-first");
    let v1 = snapshot_gen::publish(&dir, "co-f", b"{\"books\":\"v1\"}").unwrap();
    let (addr, pc_id, client) = serve_generations("missing-first", dir.clone()).await;
    std::fs::remove_file(dir.join(snapshot_gen::generation_name("co-f", &v1))).unwrap();

    match client.pull_snapshot(addr, &pc_id, "co-f", "LG-K41S", None).await {
        Err(TransportError::Refused(r)) => assert_eq!(r, "SNAPSHOT_MISSING"),
        other => panic!("expected SNAPSHOT_MISSING, got {other:?}"),
    }
    assert!(snapshot_gen::take_republish_request(&dir, "co-f").unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn after_the_desktop_republishes_both_phone_kinds_get_the_books() {
    let dir = fresh("missing-recover");
    let v1 = snapshot_gen::publish(&dir, "co-k", b"{\"books\":\"v1\"}").unwrap();
    let (addr, pc_id, client) = serve_generations("missing-recover", dir.clone()).await;
    std::fs::remove_file(dir.join(snapshot_gen::generation_name("co-k", &v1))).unwrap();
    assert!(client.pull_snapshot(addr, &pc_id, "co-k", "LG-K41S", Some(&v1)).await.is_err());

    // The desktop publishes the same books again: a new generation (or the same one, rewritten).
    let v2 = snapshot_gen::publish(&dir, "co-k", b"{\"books\":\"v1\"}").unwrap();
    assert_eq!(v1, v2, "the same bytes give the same generation");
    match client.pull_snapshot(addr, &pc_id, "co-k", "LG-K41S", Some(&v1)).await.unwrap() {
        sync_core::transport::PullReply::Unchanged => {}
        other => panic!("an up-to-date phone should be unchanged after recovery, got {other:?}"),
    }
    match client.pull_snapshot(addr, &pc_id, "co-k", "LG-K41S", None).await.unwrap() {
        sync_core::transport::PullReply::Snapshot { bytes, version } => {
            assert_eq!(bytes, b"{\"books\":\"v1\"}");
            assert_eq!(version, v2);
        }
        other => panic!("a first-time phone should get the books, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn staged_generation_is_not_served_until_committed() {
    let dir = fresh("staged");
    let v1 = snapshot_gen::publish(&dir, "co-s", b"{\"books\":\"v1\"}").unwrap();
    let (addr, pc_id, client) = serve_generations("staged", dir.clone()).await;

    // The PC has written v2 but not committed it, then was interrupted.
    let _v2 = snapshot_gen::stage(&dir, "co-s", b"{\"books\":\"v2\"}").unwrap();

    // A phone on v1 is still told "unchanged": v1 is the committed version.
    match client.pull_snapshot(addr, &pc_id, "co-s", "LG-K41S", Some(&v1)).await.unwrap() {
        sync_core::transport::PullReply::Unchanged => {}
        other => panic!("expected Unchanged for the committed v1, got {other:?}"),
    }
    // A phone with no version gets v1 bytes with v1's version: the pair always matches.
    match client.pull_snapshot(addr, &pc_id, "co-s", "LG-K41S", None).await.unwrap() {
        sync_core::transport::PullReply::Snapshot { bytes, version } => {
            assert_eq!(bytes, b"{\"books\":\"v1\"}");
            assert_eq!(version, v1);
        }
        other => panic!("expected the committed file, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn phone_on_an_older_version_gets_the_new_books_once_committed() {
    let dir = fresh("commit");
    let v1 = snapshot_gen::publish(&dir, "co-c", b"{\"books\":\"v1\"}").unwrap();
    let (addr, pc_id, client) = serve_generations("commit", dir.clone()).await;
    assert!(matches!(
        client.pull_snapshot(addr, &pc_id, "co-c", "LG-K41S", Some(&v1)).await.unwrap(),
        sync_core::transport::PullReply::Unchanged
    ));

    let v2 = snapshot_gen::publish(&dir, "co-c", b"{\"books\":\"v2\"}").unwrap();
    match client.pull_snapshot(addr, &pc_id, "co-c", "LG-K41S", Some(&v1)).await.unwrap() {
        sync_core::transport::PullReply::Snapshot { bytes, version } => {
            assert_eq!(bytes, b"{\"books\":\"v2\"}");
            assert_eq!(version, v2);
        }
        other => panic!("expected the v2 books, got {other:?}"),
    }
    assert!(matches!(
        client.pull_snapshot(addr, &pc_id, "co-c", "LG-K41S", Some(&v2)).await.unwrap(),
        sync_core::transport::PullReply::Unchanged
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn restart_after_interrupted_publish_serves_the_last_commit() {
    let dir = fresh("restart");
    let v1 = snapshot_gen::publish(&dir, "co-r", b"{\"books\":\"v1\"}").unwrap();
    let _ = snapshot_gen::stage(&dir, "co-r", b"{\"books\":\"v2\"}").unwrap();
    std::fs::write(dir.join("fy-snapshot-co-r.current.tmp"), b"half").unwrap();

    // A new PC service process on the same folder: nothing carried over in memory.
    let (addr, pc_id, client) = serve_generations("restart", dir.clone()).await;
    match client.pull_snapshot(addr, &pc_id, "co-r", "LG-K41S", None).await.unwrap() {
        sync_core::transport::PullReply::Snapshot { bytes, version } => {
            assert_eq!(bytes, b"{\"books\":\"v1\"}");
            assert_eq!(version, v1);
        }
        other => panic!("expected v1 after restart, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_generation_file_altered_on_disk_is_not_sent() {
    let dir = fresh("altered");
    let v1 = snapshot_gen::publish(&dir, "co-z", b"{\"books\":\"v1\"}").unwrap();
    let (addr, pc_id, client) = serve_generations("altered", dir.clone()).await;
    // Same name, same length, different bytes: the PC must not send them under v1's version.
    std::fs::write(dir.join(snapshot_gen::generation_name("co-z", &v1)), b"{\"books\":\"X1\"}").unwrap();
    match client.pull_snapshot(addr, &pc_id, "co-z", "LG-K41S", None).await {
        Err(TransportError::Refused(r)) => assert_eq!(r, "NO_SNAPSHOT"),
        other => panic!("expected the PC to refuse altered bytes, got {other:?}"),
    }
}
