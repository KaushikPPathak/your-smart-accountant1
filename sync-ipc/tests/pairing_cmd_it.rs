use sync_ipc::cbor::{self, Value};
use sync_ipc::pairing_cmd::{parse_reply, request};

fn encode(entries: Vec<(&str, Value)>) -> Vec<u8> {
    cbor::encode(&Value::Map(entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect())).unwrap()
}

#[test]
fn request_carries_the_command_and_the_decision() {
    let decide = cbor::decode(&request("pair_decide", Some(true))).unwrap();
    assert!(matches!(decide, Value::Map(ref m) if m.iter().any(|(k, v)| k == "accept" && *v == Value::Bool(true))));
    let start = cbor::decode(&request("pair_start", None)).unwrap();
    assert!(matches!(start, Value::Map(ref m) if m.len() == 1));
}

#[test]
fn waiting_reply_gives_the_port() {
    let r = parse_reply(&encode(vec![("ok", Value::Bool(true)), ("state", Value::Text("waiting".into())), ("pair_port", Value::Int(47471))]));
    assert!(r.ok);
    assert_eq!(r.state.as_deref(), Some("waiting"));
    assert_eq!(r.pair_port, Some(47471));
    assert!(r.words.is_none());
}

#[test]
fn show_code_reply_gives_six_words() {
    let words = ["dismiss", "cattle", "oak", "knee", "dragon", "common"].map(|w| Value::Text(w.into())).to_vec();
    let r = parse_reply(&encode(vec![("ok", Value::Bool(true)), ("state", Value::Text("show_code".into())), ("words", Value::Array(words))]));
    assert_eq!(r.words.unwrap().len(), 6);
}

#[test]
fn paired_and_failed_replies_carry_their_fields() {
    let p = parse_reply(&encode(vec![("ok", Value::Bool(true)), ("state", Value::Text("paired".into())), ("device_id", Value::Text("phone-1".into()))]));
    assert_eq!(p.device_id.as_deref(), Some("phone-1"));
    let f = parse_reply(&encode(vec![("ok", Value::Bool(true)), ("state", Value::Text("failed".into())), ("reason", Value::Text("REJECTED".into()))]));
    assert_eq!(f.reason.as_deref(), Some("REJECTED"));
}

#[test]
fn error_reply_is_not_ok() {
    let r = parse_reply(&encode(vec![("ok", Value::Bool(false)), ("error", Value::Text("ALREADY_PAIRING".into()))]));
    assert!(!r.ok);
    assert_eq!(r.error.as_deref(), Some("ALREADY_PAIRING"));
}

#[test]
fn damaged_reply_becomes_bad_reply() {
    let r = parse_reply(b"\xff\x00");
    assert!(!r.ok);
    assert_eq!(r.error.as_deref(), Some("BAD_REPLY"));
}

#[test]
fn port_out_of_range_is_ignored() {
    let r = parse_reply(&encode(vec![("ok", Value::Bool(true)), ("pair_port", Value::Int(70000))]));
    assert_eq!(r.pair_port, None);
}
