//! Shared by the PC sync component and the PC app. Deliberately has no database
//! dependency, so the app can link it without a second copy of SQLite.

pub mod cbor;
pub mod client;
pub mod pairing_cmd;
