//! Device identity and the paired-device registry (design v5.2 §5).
//!
//! Each device has an Ed25519 key and a self-signed certificate made from it.
//! The device id is the SHA-256 of the certificate DER, in hex. The same key signs
//! envelopes and receipts, and the transport pins the peer certificate to the
//! device id, so a device can only be reached and can only send as itself.

use crate::protocol::{sha256, Signer, Verifier};
use ring::signature::{Ed25519KeyPair, KeyPair as _, UnparsedPublicKey, ED25519};
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer, PrivateKeyDer};
use std::collections::HashMap;

pub fn device_id_of(cert_der: &[u8]) -> String {
    sha256(cert_der).iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Clone)]
pub struct Identity {
    pub device_id: String,
    pub cert_der: Vec<u8>,
    pub public_key: Vec<u8>,
    pkcs8: Vec<u8>,
}

impl Identity {
    pub fn generate(name: &str) -> Result<Identity, rcgen::Error> {
        let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ED25519)?;
        let params = rcgen::CertificateParams::new(vec![name.to_string()])?;
        let cert = params.self_signed(&key)?;
        let cert_der = cert.der().to_vec();
        Ok(Identity {
            device_id: device_id_of(&cert_der),
            public_key: key.public_key_raw().to_vec(),
            pkcs8: key.serialize_der(),
            cert_der,
        })
    }

    pub fn cert(&self) -> CertificateDer<'static> {
        CertificateDer::from(self.cert_der.clone())
    }

    pub fn key(&self) -> PrivateKeyDer<'static> {
        PrivatePkcs8KeyDer::from(self.pkcs8.clone()).into()
    }
}

impl Signer for Identity {
    fn sign(&self, message: &[u8]) -> Vec<u8> {
        Ed25519KeyPair::from_pkcs8(&self.pkcs8)
            .expect("identity key is valid PKCS#8")
            .sign(message)
            .as_ref()
            .to_vec()
    }
}

/// Paired devices: device id to Ed25519 public key. A device that is not in here
/// is refused at the TLS handshake and its envelopes are never verified.
#[derive(Clone, Default, Debug)]
pub struct Peers {
    keys: HashMap<String, Vec<u8>>,
}

impl Peers {
    pub fn pair(&mut self, device_id: &str, public_key: &[u8]) {
        self.keys.insert(device_id.to_string(), public_key.to_vec());
    }

    pub fn pair_identity(&mut self, id: &Identity) {
        self.pair(&id.device_id, &id.public_key);
    }

    pub fn contains(&self, device_id: &str) -> bool {
        self.keys.contains_key(device_id)
    }
}

impl Verifier for Peers {
    fn verify(&self, device_id: &str, signature: &[u8], message: &[u8]) -> bool {
        match self.keys.get(device_id) {
            Some(key) => UnparsedPublicKey::new(&ED25519, key).verify(message, signature).is_ok(),
            None => false,
        }
    }
}

impl Identity {
    /// Rebuild an identity from its stored certificate and PKCS#8 key.
    pub fn from_parts(cert_der: Vec<u8>, pkcs8: Vec<u8>) -> Result<Identity, String> {
        let key = Ed25519KeyPair::from_pkcs8(&pkcs8).map_err(|_| "stored identity key is invalid".to_string())?;
        Ok(Identity {
            device_id: device_id_of(&cert_der),
            public_key: key.public_key().as_ref().to_vec(),
            cert_der,
            pkcs8,
        })
    }

    pub fn pkcs8(&self) -> &[u8] {
        &self.pkcs8
    }
}

impl Peers {
    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    pub fn entries(&self) -> Vec<(String, Vec<u8>)> {
        let mut v: Vec<(String, Vec<u8>)> = self.keys.iter().map(|(k, p)| (k.clone(), p.clone())).collect();
        v.sort();
        v
    }
}
