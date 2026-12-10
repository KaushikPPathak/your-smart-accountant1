//! Pairing: parity with the TypeScript reference, and the full flow.
use sync_component::pairing::{self, PairingError, PairingSession, Role, Status};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn words_match_the_typescript_reference() {
    let w = pairing::sas_words(&[0x11; 32], &[0x22; 32], &[0x33; 32]);
    assert_eq!(w, ["dismiss", "cattle", "oak", "knee", "dragon", "common"]);
}

#[test]
fn registration_id_matches_the_typescript_reference() {
    let token = [0x44u8; 32];
    assert_eq!(
        pairing::pair_registration_id("pc-device", "phone-device", &token),
        "082bcb3ba75a9c5eb1240f56fb21af0ba45f35059d3d00e4ce2c9d5cc50d49c0"
    );
    // Order of the two device ids does not matter.
    assert_eq!(
        pairing::pair_registration_id("phone-device", "pc-device", &token),
        "082bcb3ba75a9c5eb1240f56fb21af0ba45f35059d3d00e4ce2c9d5cc50d49c0"
    );
}

#[test]
fn lookup_proof_matches_the_typescript_reference() {
    let proof = pairing::lookup_proof(&[0x44; 32], "phone-device", "pc-device", &[0x55; 16]);
    assert_eq!(hex(&proof), "24f3d0263a661865f8529b2d7f6cccc9afb6a4fdd31f2468c3e1b3e2af917cd9");
    assert!(pairing::verify_lookup_proof(&[0x44; 32], "phone-device", "pc-device", &[0x55; 16], &proof));
    assert!(!pairing::verify_lookup_proof(&[0x44; 32], "phone-device", "pc-device", &[0x56; 16], &proof));
}

fn exchange() -> (PairingSession, PairingSession) {
    let mut phone = PairingSession::new(Role::Phone).unwrap();
    let mut pc = PairingSession::new(Role::Pc).unwrap();
    let phone_pub = phone.public_key().to_vec();
    let pc_pub = pc.public_key().to_vec();
    let pw = phone.set_peer(&pc_pub).unwrap();
    let cw = pc.set_peer(&phone_pub).unwrap();
    assert_eq!(pw, cw, "both sides must show the same words");
    (phone, pc)
}

#[test]
fn both_sides_confirm_and_pair() {
    let (mut phone, mut pc) = exchange();
    assert_eq!(phone.status(), Status::ShowCode);
    let phone_tag = phone.confirm_local().unwrap();
    let pc_tag = pc.confirm_local().unwrap();
    assert!(pc.receive_peer_confirm(&phone_tag));
    assert!(phone.receive_peer_confirm(&pc_tag));
    assert_eq!(phone.status(), Status::Paired);
    assert_eq!(pc.status(), Status::Paired);
}

#[test]
fn one_sided_confirmation_does_not_pair() {
    let (mut phone, mut pc) = exchange();
    let phone_tag = phone.confirm_local().unwrap();
    // The PC receives the phone's tag but its owner has not confirmed.
    assert!(pc.receive_peer_confirm(&phone_tag));
    assert_eq!(pc.status(), Status::ShowCode);
    // The phone has not received the PC's tag, so it is not paired either.
    assert_eq!(phone.status(), Status::ShowCode);
}

#[test]
fn a_side_cannot_confirm_with_its_own_tag() {
    let (mut phone, _pc) = exchange();
    let own_tag = phone.confirm_local().unwrap();
    assert!(!phone.receive_peer_confirm(&own_tag));
}

#[test]
fn a_man_in_the_middle_gets_different_words() {
    // The attacker faces the phone with one key and the PC with another.
    let mut phone = PairingSession::new(Role::Phone).unwrap();
    let mut pc = PairingSession::new(Role::Pc).unwrap();
    let facing_phone = PairingSession::new(Role::Pc).unwrap();
    let facing_pc = PairingSession::new(Role::Phone).unwrap();
    let phone_words = phone.set_peer(facing_phone.public_key()).unwrap();
    let pc_words = pc.set_peer(facing_pc.public_key()).unwrap();
    assert_ne!(phone_words, pc_words, "substituted keys must show different words");
}

#[test]
fn abort_ends_pairing_on_this_side() {
    let (mut phone, mut pc) = exchange();
    phone.abort();
    assert_eq!(phone.status(), Status::Aborted);
    assert_eq!(phone.confirm_local(), Err(PairingError::NotReady));
    let pc_tag = pc.confirm_local().unwrap();
    assert!(!phone.receive_peer_confirm(&pc_tag));
}

#[test]
fn zero_public_key_is_refused() {
    let mut phone = PairingSession::new(Role::Phone).unwrap();
    assert_eq!(phone.set_peer(&[0u8; 32]), Err(PairingError::BadPeerKey));
}

#[test]
fn pairing_token_is_random_and_32_bytes() {
    let a = pairing::issue_pairing_token().unwrap();
    let b = pairing::issue_pairing_token().unwrap();
    assert_eq!(a.len(), 32);
    assert_ne!(a, b);
}
