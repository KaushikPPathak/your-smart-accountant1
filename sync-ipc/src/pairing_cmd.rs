//! The pairing commands the app sends, and the replies it reads back. Platform
//! neutral, so it is tested on any machine.

use crate::cbor::{self, Value};
use serde::Serialize;

/// Build a pairing request. `accept` is used only by `pair_decide`.
pub fn request(cmd: &str, accept: Option<bool>) -> Vec<u8> {
    let mut entries = vec![("cmd".to_string(), Value::Text(cmd.into()))];
    if let Some(a) = accept {
        entries.push(("accept".into(), Value::Bool(a)));
    }
    cbor::encode(&Value::Map(entries)).expect("request encodable")
}

/// The reply, in the form the app shows. Only the fields for the current state are set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PairReply {
    pub ok: bool,
    pub state: Option<String>,
    pub words: Option<Vec<String>>,
    pub pair_port: Option<u16>,
    pub pair_addr: Option<String>,
    pub device_id: Option<String>,
    pub reason: Option<String>,
    pub error: Option<String>,
}

fn text(m: &[(String, Value)], k: &str) -> Option<String> {
    m.iter().find(|(x, _)| x == k).and_then(|(_, v)| match v {
        Value::Text(t) => Some(t.clone()),
        _ => None,
    })
}

/// Parse a reply from the sync component. Anything unreadable becomes an error reply.
pub fn parse_reply(bytes: &[u8]) -> PairReply {
    let bad = || PairReply { ok: false, state: None, words: None, pair_port: None, pair_addr: None, device_id: None, reason: None, error: Some("BAD_REPLY".into()) };
    let m = match cbor::decode(bytes) {
        Ok(Value::Map(m)) => m,
        _ => return bad(),
    };
    let ok = matches!(m.iter().find(|(k, _)| k == "ok"), Some((_, Value::Bool(true))));
    let words = m.iter().find(|(k, _)| k == "words").and_then(|(_, v)| match v {
        Value::Array(a) => Some(a.iter().filter_map(|x| if let Value::Text(t) = x { Some(t.clone()) } else { None }).collect()),
        _ => None,
    });
    let pair_port = m.iter().find(|(k, _)| k == "pair_port").and_then(|(_, v)| match v {
        Value::Int(p) if (0..=65535).contains(p) => Some(*p as u16),
        _ => None,
    });
    PairReply {
        ok,
        state: text(&m, "state"),
        words,
        pair_port,
        pair_addr: text(&m, "pair_addr"),
        device_id: text(&m, "device_id"),
        reason: text(&m, "reason"),
        error: text(&m, "error"),
    }
}
