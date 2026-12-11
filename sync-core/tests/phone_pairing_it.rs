//! The phone's pairing service against the PC's pairing listener on loopback.
use std::path::PathBuf;
use std::time::Duration;
use sync_core::identity::Identity;
use sync_core::pair_channel::PairingListener;
use sync_core::phone_pairing::{load_paired_pc, PhonePairing, Snapshot};

fn dir(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("phonepair-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

/// The ticket the PC would show for this listener, decoded as the phone would.
fn ticket_of(listener: &PairingListener, addr: std::net::SocketAddr) -> iroh::EndpointAddr {
    sync_core::ticket::decode(&listener.ticket(addr)).expect("ticket decodes")
}

async fn wait_for(phone: &PhonePairing, want: impl Fn(&Snapshot) -> bool) -> Snapshot {
    for _ in 0..400 {
        let s = phone.snapshot();
        if want(&s) {
            return s;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("state never reached: {:?}", phone.snapshot());
}

#[tokio::test(flavor = "multi_thread")]
async fn accepted_pairing_keeps_the_pc_on_the_phone() {
    let d = dir("accept");
    let pc = Identity::generate("pc.test").unwrap();
    let phone_id = Identity::generate("phone.test").unwrap();
    let listener = PairingListener::bind(pc.clone(), "127.0.0.1:0".parse().unwrap()).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ticket = ticket_of(&listener, addr);
    let phone = PhonePairing::new(phone_id.clone(), d.join("pc.cbor"));

    let pc_side = tokio::spawn(async move { listener.pair_one(|_| async { true }).await });
    phone.start(ticket.clone()).unwrap();
    let shown = wait_for(&phone, |s| matches!(s, Snapshot::ShowCode { .. })).await;
    assert!(matches!(shown, Snapshot::ShowCode { ref words } if words.len() == 6));
    phone.decide(true).unwrap();
    let done = wait_for(&phone, |s| matches!(s, Snapshot::Paired { .. } | Snapshot::Failed { .. })).await;
    assert_eq!(done, Snapshot::Paired { device_id: pc.device_id.clone() });

    let pc_result = pc_side.await.unwrap().expect("pc paired");
    let kept = load_paired_pc(&d.join("pc.cbor")).unwrap().expect("record saved");
    assert_eq!(kept.device_id, pc.device_id);
    assert_eq!(kept.sign_public_key, pc.public_key);
    assert_eq!(kept.token, pc_result.token, "phone and PC hold the same token");
    assert_eq!(pc_result.identity.device_id, phone_id.device_id);
}

#[tokio::test(flavor = "multi_thread")]
async fn rejected_pairing_keeps_nothing() {
    let d = dir("reject");
    let pc = Identity::generate("pc.test").unwrap();
    let listener = PairingListener::bind(pc.clone(), "127.0.0.1:0".parse().unwrap()).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ticket = ticket_of(&listener, addr);
    let phone = PhonePairing::new(Identity::generate("phone.test").unwrap(), d.join("pc.cbor"));

    let pc_side = tokio::spawn(async move { listener.pair_one(|_| async { true }).await });
    phone.start(ticket.clone()).unwrap();
    wait_for(&phone, |s| matches!(s, Snapshot::ShowCode { .. })).await;
    phone.decide(false).unwrap();
    let failed = wait_for(&phone, |s| matches!(s, Snapshot::Failed { .. })).await;
    assert_eq!(failed, Snapshot::Failed { reason: "REJECTED".into() });
    let _ = pc_side.await;
    assert!(load_paired_pc(&d.join("pc.cbor")).unwrap().is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn second_start_and_early_decide_are_refused() {
    let d = dir("guards");
    let phone = PhonePairing::new(Identity::generate("phone.test").unwrap(), d.join("pc.cbor"));
    assert_eq!(phone.decide(true), Err("NOT_SHOWING_CODE".into()));
    let pc = Identity::generate("pc.test").unwrap();
    let listener = PairingListener::bind(pc, "127.0.0.1:0".parse().unwrap()).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ticket = ticket_of(&listener, addr);
    phone.start(ticket.clone()).unwrap();
    assert_eq!(phone.start(ticket.clone()), Err("ALREADY_PAIRING".into()));
    phone.cancel();
    assert_eq!(phone.snapshot(), Snapshot::Idle);
}
