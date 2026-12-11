//! PC sync component: protocol state rules for the P2P accounting sync.
//!
//! Ported from the TypeScript reference in `src/lib/p2p/` of the app. The
//! rules here must match that reference; both have tests for the same cases.

pub mod autostart;
pub mod decisions;
#[cfg(windows)]
pub mod dpapi;
pub mod firewall;
pub mod inbox;
pub mod keystore;
#[cfg(windows)]
pub mod pipe;
pub use sync_core::{bip39_words, identity, outbox, pair_channel, pairing, protocol, service_identity};
pub use sync_ipc::cbor;
pub mod service;
pub mod store;
pub mod transport;
pub mod voucher_state;
