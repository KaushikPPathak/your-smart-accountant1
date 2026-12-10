//! Phone-side send queue (design v5.2 §4). A message leaves the queue only when
//! the PC's signed receipt for it has been verified. Messages go in sequence
//! order, and the first failure stops the run, so the PC's contiguous sequence
//! never gets ahead of what it has acknowledged. Retrying later is safe because
//! the PC treats a repeated message as a duplicate.

use crate::protocol::{Envelope, Receipt};
use crate::transport::{PhoneClient, TransportError};
use std::net::SocketAddr;

#[derive(Debug, Clone)]
pub struct Pending {
    pub env: Envelope,
    pub sig: Vec<u8>,
}

#[derive(Debug, Default)]
pub struct Outbox {
    queue: Vec<Pending>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RunEnd {
    /// Every queued message was acknowledged.
    Empty,
    /// Stopped because the PC could not be reached or refused. Retry later.
    Stopped(String),
}

impl Outbox {
    pub fn push(&mut self, env: Envelope, sig: Vec<u8>) {
        self.queue.push(Pending { env, sig });
        self.queue.sort_by_key(|p| p.env.seq);
    }

    pub fn len(&self) -> usize {
        self.queue.len()
    }

    pub fn is_empty(&self) -> bool {
        self.queue.is_empty()
    }

    /// Send queued messages in order until the queue is empty or a send fails.
    /// Returns the receipts for the messages that were acknowledged in this run.
    pub async fn run(&mut self, client: &PhoneClient, addr: SocketAddr, pc_device_id: &str) -> (Vec<Receipt>, RunEnd) {
        let mut receipts = Vec::new();
        while let Some(next) = self.queue.first() {
            match client.send(addr, pc_device_id, &next.env, &next.sig).await {
                Ok(r) => {
                    receipts.push(r);
                    self.queue.remove(0);
                }
                Err(e) => return (receipts, RunEnd::Stopped(describe(&e))),
            }
        }
        (receipts, RunEnd::Empty)
    }
}

fn describe(e: &TransportError) -> String {
    match e {
        TransportError::Setup(s) => format!("setup: {s}"),
        TransportError::Connect(s) => format!("unreachable: {s}"),
        TransportError::Refused(r) => format!("refused: {r}"),
        TransportError::BadReceipt(r) => format!("bad receipt: {r}"),
    }
}
