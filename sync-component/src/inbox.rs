//! The inbox (design §6, §7): receives vouchers and edits from phones, stores
//! them, acknowledges them, and drives review and posting. It never writes the books.
//!
//! Sequence rules (§7):
//! - A message that continues the contiguous sequence is applied at once, and any
//!   buffered messages that now follow it are applied in order.
//! - A message that arrives ahead of a gap is buffered (durably) and acknowledged.
//!   The buffer is capped at 10,000 messages or 50 MB; beyond that, the message is
//!   refused without acknowledgement and a critical alert is raised.
//! - A gap open for more than 10 minutes is reported.
//! - A gap can be written off only after the phone has been asked: refused if the
//!   phone still holds the message; allowed (and audited) if it does not; if the
//!   phone cannot be reached, the operator must type CONFIRM.
//! - A message in an already written-off range that is not a duplicate is a late
//!   arrival: it is applied and flagged.
//!
//! Receiving is one database transaction, so the duplicate record, the voucher,
//! the buffer and the sequence number are saved together or not at all. The receipt
//! is built only after that commit.

use crate::cbor::Value;
use crate::protocol::{self, Envelope, ProtocolError, Receipt, Verifier};
use crate::store::{self, BufferedRow, Decision, Store, StoreError, StoredVoucher};
use crate::voucher_state::{self as vs};
use rusqlite::Transaction;

pub const BUFFER_MAX_MESSAGES: i64 = 10_000;
pub const BUFFER_MAX_BYTES: i64 = 50 * 1024 * 1024;
pub const GAP_ALERT_AFTER_MS: u64 = 10 * 60 * 1000;

#[derive(Debug)]
pub enum InboxError {
    Protocol(ProtocolError),
    Store(StoreError),
    UnknownDraft,
    /// The buffer is full. The message is not acknowledged, so the phone keeps it and retries.
    BufferFull,
    GapHeldByPhone,
    ConfirmRequired,
    NoGap,
}

impl From<StoreError> for InboxError {
    fn from(e: StoreError) -> Self {
        InboxError::Store(e)
    }
}

impl From<rusqlite::Error> for InboxError {
    fn from(e: rusqlite::Error) -> Self {
        InboxError::Store(StoreError::Sqlite(e))
    }
}

impl From<ProtocolError> for InboxError {
    fn from(e: ProtocolError) -> Self {
        InboxError::Protocol(e)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Applied at once. Buffered messages that followed it were applied too.
    New,
    Edited,
    /// Held until the sequence before it is complete.
    Buffered,
    /// Arrived after its range was written off. Applied and flagged.
    LateArrival,
    Duplicate,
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

/// The draft ID of a message. Current phones put `draft_id` at the top level. Older
/// phones queued only `draft_json`, which carries the same ID as its `id` field, so
/// those messages are read from there. The signed payload itself is never changed.
fn draft_of(payload: &Value) -> Result<String, InboxError> {
    match payload {
        Value::Map(entries) => {
            if let Some((_, Value::Text(t))) = entries.iter().find(|(k, _)| k == "draft_id") {
                if !t.is_empty() {
                    return Ok(t.clone());
                }
            }
            if let Some(id) = entries.iter().find(|(k, _)| k == "draft_json").and_then(|(_, v)| match v {
                Value::Text(json) => draft_id_inside(json),
                _ => None,
            }) {
                return Ok(id);
            }
            Err(ProtocolError { reason: "PAYLOAD", message: "payload has no draft_id".into() }.into())
        }
        _ => Err(ProtocolError { reason: "PAYLOAD", message: "payload is not a map".into() }.into()),
    }
}

fn draft_id_inside(json: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    match v.get("id") {
        Some(serde_json::Value::String(id)) if !id.is_empty() => Some(id.clone()),
        _ => None,
    }
}

/// Apply one message to the voucher table. Caller holds the transaction.
fn apply(tx: &Transaction, device: &str, epoch: &str, seq: i64, msg_type: &str, draft_id: &str, payload: &[u8], hash: [u8; 32]) -> Result<Outcome, InboxError> {
    match store::read_voucher(tx, draft_id)? {
        None if msg_type == "VOUCHER" => {
            store::insert_new_voucher(tx, &StoredVoucher {
                draft_id: draft_id.to_string(),
                device_id: device.to_string(),
                epoch_id: epoch.to_string(),
                seq,
                payload: payload.to_vec(),
                voucher: vs::new_voucher(&hex(&hash)),
            })?;
            Ok(Outcome::New)
        }
        None => Err(InboxError::UnknownDraft),
        Some(existing) => match vs::edit_rejection(&existing.voucher) {
            Some(reason) => Ok(Outcome::Rejected(reason)),
            None => {
                store::write_voucher(tx, &StoredVoucher {
                    payload: payload.to_vec(),
                    seq,
                    voucher: vs::new_voucher(&hex(&hash)),
                    ..existing
                })?;
                Ok(Outcome::Edited)
            }
        },
    }
}

/// Apply buffered messages that now continue the contiguous sequence.
fn drain(tx: &Transaction, device: &str, epoch: &str) -> Result<(), InboxError> {
    loop {
        let next = store::contiguous(tx, device, epoch)? + 1;
        let Some(row) = store::buffer_take(tx, device, epoch, next)? else { break };
        let payload = crate::cbor::decode(&row.payload).map_err(|_| InboxError::Protocol(ProtocolError {
            reason: "NON_CANONICAL",
            message: "buffered payload is not canonical".into(),
        }))?;
        let draft = draft_of(&payload)?;
        apply(tx, device, epoch, row.from_seq, &row.msg_type, &draft, &row.payload, row.payload_hash)?;
        store::set_contiguous(tx, device, epoch, row.to_seq)?;
    }
    Ok(())
}

/// Receive a VOUCHER or EDIT message. Nothing is stored unless the envelope verifies.
pub fn receive(store: &mut Store, verifier: &dyn Verifier, env: &Envelope, signature: &[u8], now: u64) -> Result<ReceiveResult, InboxError> {
    let payload = protocol::verify_envelope(env, signature, verifier)?;
    let draft_id = draft_of(&payload)?;

    let result = store.with_tx(|tx| -> Result<(Outcome, Option<(String, i64, i64)>, i64), InboxError> {
        if let Some(orig) = store::seen_or_record(tx, &draft_id, &env.payload_hash, &env.msg_id, env.from_seq, env.to_seq)? {
            let last = store::contiguous(tx, &env.device_id, &env.epoch_id)?;
            return Ok((Outcome::Duplicate, Some(orig), last));
        }

        let contiguous = store::contiguous(tx, &env.device_id, &env.epoch_id)?;
        let outcome = if env.from_seq == contiguous + 1 {
            let o = apply(tx, &env.device_id, &env.epoch_id, env.seq, &env.msg_type, &draft_id, &env.payload, env.payload_hash)?;
            store::set_contiguous(tx, &env.device_id, &env.epoch_id, env.to_seq)?;
            drain(tx, &env.device_id, &env.epoch_id)?;
            o
        } else if env.from_seq <= contiguous {
            // Its range was already passed, so it was written off. Apply it and flag it.
            let o = apply(tx, &env.device_id, &env.epoch_id, env.seq, &env.msg_type, &draft_id, &env.payload, env.payload_hash)?;
            store::add_audit(tx, now, "LATE_ARRIVAL", &format!("{} seq {}", draft_id, env.from_seq))?;
            match o {
                Outcome::Rejected(_) => o,
                _ => Outcome::LateArrival,
            }
        } else {
            let (count, bytes) = store::buffer_usage(tx)?;
            let incoming = (env.payload.len() + signature.len()) as i64;
            if count >= BUFFER_MAX_MESSAGES || bytes + incoming > BUFFER_MAX_BYTES {
                // Refused: the transaction is rolled back, so this message is not recorded as received.
                return Err(InboxError::BufferFull);
            }
            store::buffer_insert(tx, &BufferedRow {
                device_id: env.device_id.clone(),
                epoch_id: env.epoch_id.clone(),
                from_seq: env.from_seq,
                to_seq: env.to_seq,
                msg_id: env.msg_id.clone(),
                msg_type: env.msg_type.clone(),
                draft_id: draft_id.clone(),
                payload: env.payload.clone(),
                payload_hash: env.payload_hash,
                signature: signature.to_vec(),
                buffered_at: now,
            })?;
            Outcome::Buffered
        };
        let last = store::contiguous(tx, &env.device_id, &env.epoch_id)?;
        Ok((outcome, None, last))
    });
    let (outcome, original, last_contiguous) = match result {
        Ok(v) => v,
        Err(InboxError::BufferFull) => {
            // The refusal itself is recorded in its own transaction, so the alert survives the rollback.
            store.with_tx(|tx| -> Result<(), InboxError> {
                store::add_alert(tx, now, "BUFFER_FULL", "out-of-order buffer is full; messages are not acknowledged until it drains")?;
                Ok(())
            })?;
            return Err(InboxError::BufferFull);
        }
        Err(e) => return Err(e),
    };

    let receipt = match original {
        Some((msg_id, from, to)) => new_receipt(&msg_id, env.payload_hash, from, to, last_contiguous),
        None => new_receipt(&env.msg_id, env.payload_hash, env.from_seq, env.to_seq, last_contiguous),
    };
    Ok(ReceiveResult { receipt, outcome })
}

// ---- Gaps (§7) ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Gap {
    pub device_id: String,
    pub epoch_id: String,
    pub missing_from: i64,
    pub buffered_since: u64,
}

/// Gaps open longer than the alert threshold.
pub fn open_gaps(store: &mut Store, now: u64) -> Result<Vec<Gap>, InboxError> {
    store.with_tx(|tx| -> Result<Vec<Gap>, InboxError> {
        let mut stmt = tx.prepare("SELECT DISTINCT device_id, epoch_id FROM gap_buffer")?;
        let pairs: Vec<(String, String)> = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
        let mut out = Vec::new();
        for (device, epoch) in pairs {
            let contiguous = store::contiguous(tx, &device, &epoch)?;
            if let Some((_, since)) = store::buffer_first(tx, &device, &epoch)? {
                if now.saturating_sub(since) >= GAP_ALERT_AFTER_MS {
                    out.push(Gap { device_id: device, epoch_id: epoch, missing_from: contiguous + 1, buffered_since: since });
                }
            }
        }
        Ok(out)
    })
}

/// What the phone said when asked about a gap.
pub enum PhoneAnswer {
    /// The phone still holds the message: the gap cannot be written off.
    Holds,
    /// The phone was reached and does not hold the message.
    DoesNotHold,
    /// The phone could not be reached. The operator must type CONFIRM.
    Unreachable { typed: String },
}

/// Write off a gap that the phone does not hold, then apply what was buffered after it.
pub fn close_gap(store: &mut Store, device: &str, epoch: &str, answer: PhoneAnswer, now: u64) -> Result<(), InboxError> {
    store.with_tx(|tx| -> Result<(), InboxError> {
        let Some((first, _)) = store::buffer_first(tx, device, epoch)? else { return Err(InboxError::NoGap) };
        let via = match answer {
            PhoneAnswer::Holds => return Err(InboxError::GapHeldByPhone),
            PhoneAnswer::DoesNotHold => "phone reached, message not held",
            PhoneAnswer::Unreachable { typed } => {
                if typed != "CONFIRM" {
                    return Err(InboxError::ConfirmRequired);
                }
                "phone not contacted; operator confirmed"
            }
        };
        let written_off_to = first - 1;
        store::set_contiguous(tx, device, epoch, written_off_to)?;
        store::add_audit(tx, now, "GAP_WRITTEN_OFF", &format!("{device}/{epoch} up to seq {written_off_to}: {via}"))?;
        drain(tx, device, epoch)
    })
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
