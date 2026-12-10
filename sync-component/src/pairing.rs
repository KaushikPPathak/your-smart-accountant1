//! Phone-to-PC pairing (design §2, §3). Same rules as `src/lib/p2p/pairing.ts`.
//!
//! 1. Both sides make an ephemeral X25519 key and exchange public keys.
//! 2. Both compute the same shared secret and six words from it (66 bits). A man
//!    in the middle gets different words on each side.
//! 3. Each person checks the words and confirms. A confirmation tag is keyed by the
//!    shared secret and names the role. Pairing completes only when this side has
//!    confirmed AND a valid tag from the other role has arrived. Aborting on either
//!    side ends it.
//! 4. The PC then issues a random 256-bit token, used later for discovery proofs.

use crate::bip39_words::WORDS;
use crate::protocol::sha256;
use ring::agreement::{agree_ephemeral, EphemeralPrivateKey, UnparsedPublicKey, X25519};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Phone,
    Pc,
}

impl Role {
    fn name(self) -> &'static str {
        match self {
            Role::Phone => "phone",
            Role::Pc => "pc",
        }
    }
    fn other(self) -> Role {
        match self {
            Role::Phone => Role::Pc,
            Role::Pc => Role::Phone,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Waiting,
    ShowCode,
    Paired,
    Aborted,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PairingError {
    /// The peer's key is not a valid X25519 point, or the secret came out all zero.
    BadPeerKey,
    /// The session is not in a state that allows this step.
    NotReady,
}

/// A device as the pairing sees it: its id and Ed25519 signing public key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingIdentity {
    pub device_id: String,
    pub sign_public_key: Vec<u8>,
}

pub struct PairingSession {
    role: Role,
    identity: PairingIdentity,
    peer: Option<PairingIdentity>,
    private: Option<EphemeralPrivateKey>,
    public: Vec<u8>,
    shared: Option<Vec<u8>>,
    words: Option<[&'static str; 6]>,
    local_confirmed: bool,
    peer_confirmed: bool,
    aborted: bool,
}

/// Six words from the shared secret and both ephemeral public keys (phone first).
pub fn sas_words(shared: &[u8], phone_public: &[u8], pc_public: &[u8]) -> [&'static str; 6] {
    let digest = sha256(&[b"sync-sas-v1", phone_public, pc_public, shared].concat());
    // 9 bytes = 72 bits; six 11-bit groups use 66 of them.
    let mut bits: u128 = 0;
    for b in &digest[..9] {
        bits = (bits << 8) | *b as u128;
    }
    let mut out = [""; 6];
    for (i, slot) in out.iter_mut().enumerate() {
        let shift = 72 - 11 * (i as u32 + 1);
        *slot = WORDS[((bits >> shift) & 0x7ff) as usize];
    }
    out
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// The confirmation message covers both devices, phone first, so swapping a device id or its key fails.
pub fn confirm_message(role: Role, phone: &PairingIdentity, pc: &PairingIdentity) -> Vec<u8> {
    format!(
        "confirm-{}|{}|{}|{}|{}",
        role.name(),
        phone.device_id,
        pc.device_id,
        hex(&phone.sign_public_key),
        hex(&pc.sign_public_key)
    )
    .into_bytes()
}

impl PairingSession {
    pub fn new(role: Role, identity: PairingIdentity) -> Result<PairingSession, PairingError> {
        let private = EphemeralPrivateKey::generate(&X25519, &SystemRandom::new()).map_err(|_| PairingError::NotReady)?;
        let public = private.compute_public_key().map_err(|_| PairingError::NotReady)?.as_ref().to_vec();
        Ok(PairingSession {
            role,
            identity,
            peer: None,
            private: Some(private),
            public,
            shared: None,
            words: None,
            local_confirmed: false,
            peer_confirmed: false,
            aborted: false,
        })
    }

    pub fn public_key(&self) -> &[u8] {
        &self.public
    }

    /// Called once the other side's public key is known. Returns the six words to show.
    pub fn set_peer(&mut self, peer_public: &[u8], peer_identity: PairingIdentity) -> Result<[&'static str; 6], PairingError> {
        if self.aborted {
            return Err(PairingError::NotReady);
        }
        let private = self.private.take().ok_or(PairingError::NotReady)?;
        let shared = agree_ephemeral(private, &UnparsedPublicKey::new(&X25519, peer_public), |s| s.to_vec())
            .map_err(|_| PairingError::BadPeerKey)?;
        let (phone_pub, pc_pub) = match self.role {
            Role::Phone => (self.public.as_slice(), peer_public),
            Role::Pc => (peer_public, self.public.as_slice()),
        };
        let words = sas_words(&shared, phone_pub, pc_pub);
        self.shared = Some(shared);
        self.peer = Some(peer_identity);
        self.words = Some(words);
        Ok(words)
    }

    pub fn status(&self) -> Status {
        if self.aborted {
            Status::Aborted
        } else if self.local_confirmed && self.peer_confirmed {
            Status::Paired
        } else if self.words.is_some() {
            Status::ShowCode
        } else {
            Status::Waiting
        }
    }

    /// The two devices in phone-then-PC order.
    fn ordered(&self) -> Result<(PairingIdentity, PairingIdentity), PairingError> {
        let peer = self.peer.clone().ok_or(PairingError::NotReady)?;
        Ok(match self.role {
            Role::Phone => (self.identity.clone(), peer),
            Role::Pc => (peer, self.identity.clone()),
        })
    }

    /// The owner pressed "The codes match". Returns the tag to send to the other side.
    pub fn confirm_local(&mut self) -> Result<Vec<u8>, PairingError> {
        let shared = match (&self.shared, self.aborted) {
            (Some(s), false) => s.clone(),
            _ => return Err(PairingError::NotReady),
        };
        self.local_confirmed = true;
        let (phone, pc) = self.ordered()?;
        let key = hmac::Key::new(hmac::HMAC_SHA256, &shared);
        Ok(hmac::sign(&key, &confirm_message(self.role, &phone, &pc)).as_ref().to_vec())
    }

    /// The owner pressed "They don't match". Pairing is aborted.
    pub fn abort(&mut self) {
        self.aborted = true;
    }

    /// The other side's confirmation. Accepted only if it is valid for the other role.
    pub fn receive_peer_confirm(&mut self, tag: &[u8]) -> bool {
        let shared = match (&self.shared, self.aborted) {
            (Some(s), false) => s,
            _ => return false,
        };
        let (phone, pc) = match self.ordered() {
            Ok(p) => p,
            Err(_) => return false,
        };
        let key = hmac::Key::new(hmac::HMAC_SHA256, shared);
        if hmac::verify(&key, &confirm_message(self.role.other(), &phone, &pc), tag).is_err() {
            return false;
        }
        self.peer_confirmed = true;
        true
    }
}

/// The PC's random 256-bit pairing token, issued once both sides have confirmed.
pub fn issue_pairing_token() -> Result<[u8; 32], PairingError> {
    let mut t = [0u8; 32];
    SystemRandom::new().fill(&mut t).map_err(|_| PairingError::NotReady)?;
    Ok(t)
}

/// Registration id for the discovery service: H(a || b || token), with the two device ids sorted.
pub fn pair_registration_id(device_a: &str, device_b: &str, token: &[u8]) -> String {
    let (a, b) = if device_a <= device_b { (device_a, device_b) } else { (device_b, device_a) };
    let digest = sha256(&[b"pair-reg-v1".as_slice(), a.as_bytes(), b"|", b.as_bytes(), token].concat());
    digest.iter().map(|x| format!("{x:02x}")).collect()
}

/// Proof that a lookup comes from a paired device: HMAC(token, "lookup-v1|requester|target|nonce").
pub fn lookup_proof(token: &[u8], requester: &str, target: &str, nonce: &[u8]) -> Vec<u8> {
    let key = hmac::Key::new(hmac::HMAC_SHA256, token);
    let msg = [b"lookup-v1|".as_slice(), requester.as_bytes(), b"|", target.as_bytes(), b"|", nonce].concat();
    hmac::sign(&key, &msg).as_ref().to_vec()
}

pub fn verify_lookup_proof(token: &[u8], requester: &str, target: &str, nonce: &[u8], proof: &[u8]) -> bool {
    let key = hmac::Key::new(hmac::HMAC_SHA256, token);
    let msg = [b"lookup-v1|".as_slice(), requester.as_bytes(), b"|", target.as_bytes(), b"|", nonce].concat();
    hmac::verify(&key, &msg, proof).is_ok()
}
