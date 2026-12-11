//! Pairing over the loopback connection: a phone and a PC pair with each other.
use sync_component::identity::Identity;
use sync_component::pair_channel::{pair_with_pc, PairError, PairingListener};
use std::time::Duration;

fn loopback() -> std::net::SocketAddr {
    "127.0.0.1:0".parse().unwrap()
}

fn ticket_of(listener: &PairingListener, addr: std::net::SocketAddr) -> iroh::EndpointAddr {
    sync_core::ticket::decode(&listener.ticket(addr)).expect("ticket decodes")
}

async fn bounded<T>(f: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(20), f).await.expect("pairing did not finish")
}

#[tokio::test(flavor = "multi_thread")]
async fn both_owners_confirm_and_each_side_learns_the_other() {
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let listener = PairingListener::bind(pc.clone(), loopback()).await.unwrap();
    let addr = listener.local_addr().unwrap();

    let (pc_result, phone_result) = bounded(async {
        tokio::join!(
            listener.pair_one(|_| async { true }),
            pair_with_pc(&phone, ticket_of(&listener, addr), |_| async { true })
        )
    })
    .await;

    let pc_side = pc_result.expect("pc side paired");
    let phone_side = phone_result.expect("phone side paired");
    assert_eq!(pc_side.identity.device_id, phone.device_id);
    assert_eq!(phone_side.identity.device_id, pc.device_id);
    assert_eq!(pc_side.identity.sign_public_key, phone.public_key);
    assert_eq!(phone_side.identity.sign_public_key, pc.public_key);
    assert_eq!(pc_side.token, phone_side.token, "both sides hold the same pairing token");
}

#[tokio::test(flavor = "multi_thread")]
async fn phone_owner_rejecting_stops_both_sides() {
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let listener = PairingListener::bind(pc.clone(), loopback()).await.unwrap();
    let addr = listener.local_addr().unwrap();

    let (pc_result, phone_result) = bounded(async {
        tokio::join!(listener.pair_one(|_| async { true }), pair_with_pc(&phone, ticket_of(&listener, addr), |_| async { false }))
    })
    .await;

    assert!(matches!(phone_result, Err(PairError::Rejected)), "phone: {phone_result:?}");
    assert!(pc_result.is_err(), "pc must not pair when the phone aborts");
}

#[tokio::test(flavor = "multi_thread")]
async fn pc_owner_rejecting_stops_the_phone() {
    let pc = Identity::generate("pc.test").unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let listener = PairingListener::bind(pc.clone(), loopback()).await.unwrap();
    let addr = listener.local_addr().unwrap();

    let (pc_result, phone_result) = bounded(async {
        tokio::join!(listener.pair_one(|_| async { false }), pair_with_pc(&phone, ticket_of(&listener, addr), |_| async { true }))
    })
    .await;

    assert!(matches!(pc_result, Err(PairError::Rejected)), "pc: {pc_result:?}");
    assert!(phone_result.is_err(), "phone must not pair when the PC aborts");
}
