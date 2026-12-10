//! Decisions for the phone (design §6): POSTED and DISCARDED results that the PC
//! sends back. A decision stays in the outbox, and is resent with the same message
//! id and sequence number, until the phone sends a valid signed receipt for it.

use crate::cbor::Value;
use crate::inbox::InboxError;
use crate::protocol::{self, Envelope, EnvelopeFields, Receipt, Signer, Verifier};
use crate::store::{Decision, Store};

/// The PC's own identity on the wire.
pub struct PcIdentity {
    pub device_id: String,
    pub epoch_id: String,
}

fn decision_payload(d: &Decision) -> Value {
    Value::Map(vec![
        ("decision_id".into(), Value::Text(format!("decision-{}", d.id))),
        ("draft_id".into(), Value::Text(d.draft_id.clone())),
        ("decision".into(), Value::Text(d.decision.clone())),
        (
            "official_number".into(),
            match d.official_number {
                Some(n) => Value::Int(n as i64),
                None => Value::Null,
            },
        ),
    ])
}

/// Messages to send now: every pending decision, as signed envelopes. A decision
/// that was sent before is rebuilt with its original msg_id and sequence number.
pub fn outbound_messages(store: &mut Store, pc: &PcIdentity, signer: &dyn Signer) -> Result<Vec<(Envelope, Vec<u8>)>, InboxError> {
    let mut out = Vec::new();
    for d in store.pending_decisions()? {
        let (msg_id, seq) = match (&d.msg_id, d.seq) {
            (Some(id), Some(seq)) => (id.clone(), seq),
            _ => (uuid::Uuid::new_v4().to_string(), store.next_out_seq("decisions")?),
        };
        let (envelope, signature) = protocol::build_envelope(
            &EnvelopeFields {
                msg_id: &msg_id,
                msg_type: "DECISION",
                device_id: &pc.device_id,
                epoch_id: &pc.epoch_id,
                seq,
                from_seq: seq,
                to_seq: seq,
            },
            &decision_payload(&d),
            signer,
        );
        if d.msg_id.is_none() {
            store.mark_decision_sent(d.id, &msg_id, seq, &envelope.payload_hash)?;
        }
        out.push((envelope, signature));
    }
    Ok(out)
}

/// Accept a receipt for a decision. The decision is removed only if the receipt is
/// signed by the phone, names this decision's message, and covers its content hash.
/// Returns true if a decision was removed.
pub fn accept_receipt(
    store: &mut Store,
    receipt: &Receipt,
    signature: &[u8],
    verifier: &dyn Verifier,
    phone_device: &str,
) -> Result<bool, InboxError> {
    if !protocol::verify_receipt(receipt, signature, verifier, phone_device) {
        return Ok(false);
    }
    let found = store.pending_decisions()?.into_iter().find(|d| {
        d.msg_id.as_deref() == Some(receipt.acked_msg_id.as_str())
            && d.payload_hash == Some(receipt.acked_hash)
            && d.seq.is_some_and(|s| receipt.acked_from_seq <= s && receipt.acked_to_seq >= s)
    });
    match found {
        Some(d) => {
            store.remove_decision(d.id)?;
            Ok(true)
        }
        None => Ok(false),
    }
}
