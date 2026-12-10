//! Data folder, identity, paired devices and the status command.
use std::path::PathBuf;
use sync_component::cbor::{self, Value};
use sync_component::identity::{Identity, Peers};
use sync_component::keystore::KeyProtector;
use sync_component::service::{self, DataDir};
use sync_component::store::Store;

struct XorProtector;
impl KeyProtector for XorProtector {
    fn protect(&self, p: &[u8]) -> Result<Vec<u8>, String> {
        Ok(p.iter().map(|b| b ^ 0x3c).collect())
    }
    fn unprotect(&self, w: &[u8]) -> Result<Vec<u8>, String> {
        Ok(w.iter().map(|b| b ^ 0x3c).collect())
    }
}

fn dir(name: &str) -> DataDir {
    let mut p = std::env::temp_dir();
    p.push(format!("service-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    DataDir(p)
}

fn field<'a>(m: &'a [(String, Value)], k: &str) -> &'a Value {
    &m.iter().find(|(x, _)| x == k).unwrap().1
}

#[test]
fn identity_is_created_once_and_keeps_its_device_id() {
    let d = dir("identity");
    let first = service::load_identity(&d, &XorProtector).unwrap();
    let second = service::load_identity(&d, &XorProtector).unwrap();
    assert_eq!(first.device_id, second.device_id);
    assert_eq!(first.public_key, second.public_key);
}

#[test]
fn stored_identity_does_not_hold_the_plain_private_key() {
    let d = dir("plainkey");
    let id = service::load_identity(&d, &XorProtector).unwrap();
    let on_disk = std::fs::read(d.identity()).unwrap();
    let pkcs8 = id.pkcs8();
    assert!(!on_disk.windows(pkcs8.len()).any(|w| w == pkcs8));
}

#[test]
fn paired_devices_round_trip_and_missing_file_is_empty() {
    let d = dir("peers");
    assert!(service::load_peers(&d.peers()).unwrap().is_empty());
    let phone = Identity::generate("phone.test").unwrap();
    let mut peers = Peers::default();
    peers.pair_identity(&phone);
    service::save_peers(&d.peers(), &peers).unwrap();
    let loaded = service::load_peers(&d.peers()).unwrap();
    assert!(loaded.contains(&phone.device_id));
    assert_eq!(loaded.len(), 1);
}

#[test]
fn damaged_peers_file_is_refused() {
    let d = dir("damaged");
    std::fs::create_dir_all(&d.0).unwrap();
    std::fs::write(d.peers(), [0xffu8, 0x00]).unwrap();
    assert!(service::load_peers(&d.peers()).is_err());
}

#[test]
fn status_reports_device_pairing_and_next_number() {
    let d = dir("status");
    let id = service::load_identity(&d, &XorProtector).unwrap();
    let phone = Identity::generate("phone.test").unwrap();
    let mut peers = Peers::default();
    peers.pair_identity(&phone);
    let mut store = Store::open(&PathBuf::from(std::env::temp_dir()).join(format!("svc-{}.db", std::process::id())), &[4u8; 32]).unwrap();

    let req = cbor::encode(&Value::Map(vec![("cmd".into(), Value::Text("status".into()))])).unwrap();
    let reply = match cbor::decode(&service::handle_command(&mut store, &peers, &id, &req)).unwrap() {
        Value::Map(m) => m,
        _ => panic!("not a map"),
    };
    assert_eq!(field(&reply, "ok"), &Value::Bool(true));
    assert_eq!(field(&reply, "device_id"), &Value::Text(id.device_id.clone()));
    assert_eq!(field(&reply, "paired"), &Value::Int(1));
    assert_eq!(field(&reply, "pending_decisions"), &Value::Int(0));
}

#[test]
fn unknown_and_malformed_commands_get_an_error() {
    let d = dir("cmds");
    let id = service::load_identity(&d, &XorProtector).unwrap();
    let peers = Peers::default();
    let mut store = Store::open(&PathBuf::from(std::env::temp_dir()).join(format!("svc2-{}.db", std::process::id())), &[4u8; 32]).unwrap();
    let unknown = cbor::encode(&Value::Map(vec![("cmd".into(), Value::Text("format_disk".into()))])).unwrap();
    let reply = cbor::decode(&service::handle_command(&mut store, &peers, &id, &unknown)).unwrap();
    assert!(matches!(reply, Value::Map(ref m) if field(m, "error") == &Value::Text("UNKNOWN_COMMAND".into())));
    let garbage = service::handle_command(&mut store, &peers, &id, b"\xff");
    let reply = cbor::decode(&garbage).unwrap();
    assert!(matches!(reply, Value::Map(ref m) if field(m, "error") == &Value::Text("BAD_REQUEST".into())));
}

#[test]
fn a_newly_paired_phone_is_saved_and_survives_restart() {
    use sync_component::pairing::PairingIdentity;
    use sync_component::service::add_paired_phone;
    let d = dir("addphone");
    std::fs::create_dir_all(&d.0).unwrap();
    let phone = PairingIdentity { device_id: "phone-abc".into(), sign_public_key: vec![7u8; 32] };
    add_paired_phone(&d, &phone).unwrap();
    add_paired_phone(&d, &phone).unwrap();
    let loaded = service::load_peers(&d.peers()).unwrap();
    assert_eq!(loaded.len(), 1, "pairing the same phone twice keeps one entry");
    assert!(loaded.contains("phone-abc"));
}
