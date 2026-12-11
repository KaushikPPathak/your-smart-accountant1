//! Phone and PC sync core. Has no database, so it links into the Android app
//! without a second copy of SQLite. The PC program adds the database on top.

pub use sync_ipc::cbor;

pub mod bip39_words;
pub mod identity;

pub mod keystore;
pub mod outbox;
pub mod phone_outbox;
pub mod pair_channel;
pub mod pairing;
pub mod phone_pairing;
pub mod protocol;
pub mod service_identity;
pub mod ticket;
pub mod transport;
