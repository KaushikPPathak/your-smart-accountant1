use sync_core::transport::{snapshot_version, verify_advertised_version, TransportError};

#[test]
fn bytes_that_match_the_advertised_version_are_accepted() {
    let bytes = b"{\"books\":\"v1\"}";
    assert!(verify_advertised_version(bytes, &snapshot_version(bytes)).is_ok());
}

#[test]
fn bytes_that_do_not_match_the_advertised_version_are_refused() {
    let advertised = snapshot_version(b"{\"books\":\"v1\"}");
    // Same length, different content: the case a same-size edit would produce.
    match verify_advertised_version(b"{\"books\":\"X1\"}", &advertised) {
        Err(TransportError::Refused(code)) => assert_eq!(code, "VERSION_MISMATCH"),
        other => panic!("expected VERSION_MISMATCH, got {other:?}"),
    }
}

#[test]
fn an_empty_or_truncated_download_is_refused() {
    let advertised = snapshot_version(b"{\"books\":\"v1\"}");
    assert!(verify_advertised_version(b"", &advertised).is_err());
    assert!(verify_advertised_version(b"{\"books\"", &advertised).is_err());
}
