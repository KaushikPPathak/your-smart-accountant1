//! The iroh endpoint id must equal the device's Ed25519 public key. The peer
//! lookup in the sync transport depends on this.
use sync_core::identity::Identity;
use sync_core::transport::secret_key_of;

#[test]
fn iroh_id_equals_device_sign_public_key() {
    for name in ["PC", "Phone"] {
        let id = Identity::generate(name).expect("generate");
        let key = secret_key_of(&id).expect("iroh key");
        assert_eq!(key.public().as_bytes().as_slice(), id.public_key.as_slice(), "{name}");
    }
}

#[test]
fn key_survives_reload_from_pkcs8() {
    let id = Identity::generate("PC").expect("generate");
    let again = Identity::from_parts(id.cert().to_vec(), id.pkcs8().to_vec()).expect("reload");
    assert_eq!(secret_key_of(&id).unwrap().public(), secret_key_of(&again).unwrap().public());
}
