//! The inbox (design §6): receives vouchers and edits from phones, stores them,
//! acknowledges them, and drives review and posting. It never writes the books.
//!
//! Receiving is one database transaction: the duplicate record, the voucher and
//! the sequence number are saved together or not at all. The receipt is built
//! only after that commit, so the phone is never acknowledged for a message the
//! inbox did not keep.

use crate::cbor::Value;
use crate::protocol::{self, Envelope, ProtocolError, Receipt, Verifier};
use crate::store::{self, Decision, Store, StoreError, StoredVoucher};
use crate::voucher_state::{self as vs, State};

#[derive(Debug)]
pub enum InboxError {
    Protocol(ProtocolError),
    Store(StoreError),
    UnknownDraft,
}

impl From<StoreError> for InboxError {
    fn from(e: StoreError) -> Self {
        InboxError::Store(e)
    }
}

impl From<ProtocolError> for InboxError {
    fn from(e: ProtocolError) -> Self {
        InboxError::Protocol(e)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    New,
    Duplicate,
    Edited,
    /// The edit was refused. The reason is one of the design's REJECTED_EDIT reasons.
    Rejected(&'static str),
}

#[derive(Debug)]
pub struct ReceiveResult {
    pub receipt: Receipt,
    pub outcome: Outcome,
}

fn hex(b: &[u8; 32]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn new_receipt(msg_id: &str, hash: [u8; 32], from: i64, to: i64, last_contiguous: i64) -> Receipt {
    Receipt {
        receipt_id: uuid::Uuid::new_v4().to_string(),
        acked_msg_id: msg_id.to_string(),
        acked_hash: hash,
        acked_from_seq: from,
        acked_to_seq: to,
        receiver_last_contiguous: last_contiguous,
    }
}

/// Receive a VOUCHER or EDIT message. Nothing is stored unless the envelope verifies.
pub fn receive(store: &mut Store, verifier: &dyn Verifier, env: &Envelope, signature: &[u8]) -> Result<ReceiveResult, InboxError> {
    let payload = protocol::verify_envelope(env, signature, verifier)?;
    let draft_id = match &payload {
        Value::Map(entries) => match entries.iter().find(|(k, _)| k == "draft_id") {
            Some((_, Value::Text(t))) if !t.is_empty() => t.clone(),
            _ => return Err(ProtocolError { reason: "PAYLOAD", message: "payload has no draft_id".into() }.into()),
        },
        _ => return Err(ProtocolError { reason: "PAYLOAD", message: "payload is not a map".into() }.into()),
    };
    let payload_bytes = env.payload.clone();

    let (outcome, original, last_contiguous) = store.with_tx(|tx| -> Result<(Outcome, Option<(String, i64, i64)>, i64), InboxError> {
        if let Some(orig) = store::seen_or_record(tx, &draft_id, &env.payload_hash, &env.msg_id, env.from_seq, env.to_seq)? {
            let last = store::highest_seq(tx, &env.device_id, &env.epoch_id)?;
            return Ok((Outcome::Duplicate, Some(orig), last));
        }

        let outcome = match store::read_voucher(tx, &draft_id)? {
            None if env.msg_type == "VOUCHER" => {
                store::insert_new_voucher(tx, &StoredVoucher {
                    draft_id: draft_id.clone(),
                    device_id: env.device_id.clone(),
                    epoch_id: env.epoch_id.clone(),
                    seq: env.seq,
                    payload: payload_bytes.clone(),
                    voucher: vs::new_voucher(&hex(&env.payload_hash)),
                })?;
                Outcome::New
            }
            None => return Err(InboxError::UnknownDraft),
            Some(existing) => match vs::edit_rejection(&existing.voucher) {
                Some(reason) => Outcome::Rejected(reason),
                None => {
                    store::write_voucher(tx, &StoredVoucher {
                        payload: payload_bytes.clone(),
                        seq: env.seq,
                        voucher: vs::new_voucher(&hex(&env.payload_hash)),
                        ..existing
                    })?;
                    Outcome::Edited
                }
            },
        };

        store::set_highest_seq(tx, &env.device_id, &env.epoch_id, env.to_seq)?;
        let last = store::highest_seq(tx, &env.device_id, &env.epoch_id)?;
        Ok((outcome, None, last))
    })?;

    // The original's acknowledgement is re-sent for a duplicate; otherwise this message's own.
    let receipt = match original {
        Some((msg_id, from, to)) => new_receipt(&msg_id, env.payload_hash, from, to, last_contiguous),
        None => new_receipt(&env.msg_id, env.payload_hash, env.from_seq, env.to_seq, last_contiguous),
    };
    Ok(ReceiveResult { receipt, outcome })
}

// ---- Desk actions (called by the desktop app through the component's IPC) ----

pub fn review(store: &mut Store, draft_id: &str, now: u64) -> Result<StoredVoucher, InboxError> {
    Ok(store.transition(draft_id, |v, _| vs::start_review(v, now))?)
}

pub fn begin_post(store: &mut Store, draft_id: &str, now: u64) -> Result<StoredVoucher, InboxError> {
    Ok(store.transition(draft_id, |v, _| vs::begin_post(v, now))?)
}

/// The number the next post must use (C1, CV2).
pub fn next_expected_number(store: &Store) -> Result<u64, InboxError> {
    Ok(store.posted_numbers()?.next_expected())
}

pub fn commit_post(store: &mut Store, draft_id: &str, n: u64, payload_hash: &str) -> Result<StoredVoucher, InboxError> {
    Ok(store.transition(draft_id, |v, p| vs::commit_post(v, p, n, payload_hash))?)
}

pub fn unlock(store: &mut Store, draft_id: &str) -> Result<StoredVoucher, InboxError> {
    Ok(store.transition(draft_id, |v, _| vs::unlock(v))?)
}

pub fn discard(store: &mut Store, draft_id: &str) -> Result<StoredVoucher, InboxError> {
    Ok(store.transition(draft_id, |v, _| vs::discard(v))?)
}

pub fn pending_decisions(store: &Store) -> Result<Vec<Decision>, InboxError> {
    Ok(store.pending_decisions()?)
}

/// Whether a voucher is in the given state (for the desk's own checks).
pub fn is_state(v: &StoredVoucher, s: State) -> bool {
    v.voucher.state == s
}
