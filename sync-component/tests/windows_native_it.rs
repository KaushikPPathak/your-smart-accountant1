//! Windows-only checks: DPAPI round trip and the named-pipe channel.
#![cfg(windows)]
use sync_component::dpapi;

#[test]
fn dpapi_round_trip_and_ciphertext_differs() {
    let plain = b"0123456789abcdef0123456789abcdef";
    let wrapped = dpapi::protect(plain).unwrap();
    assert_ne!(wrapped.as_slice(), plain.as_slice());
    assert_eq!(dpapi::unprotect(&wrapped).unwrap(), plain.to_vec());
}

#[test]
fn dpapi_rejects_tampered_data() {
    let mut wrapped = dpapi::protect(b"secret key material").unwrap();
    let last = wrapped.len() - 1;
    wrapped[last] ^= 0xff;
    assert!(dpapi::unprotect(&wrapped).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn pipe_round_trip() {
    use sync_component::pipe;
    let name = format!(r"\\.\pipe\accounting-sync-test-{}", std::process::id());
    let server_name = name.clone();
    tokio::spawn(async move {
        let _ = pipe::serve(&server_name, |req| req.into_iter().rev().collect()).await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    let reply = pipe::call(&name, b"abc").await.unwrap();
    assert_eq!(reply, b"cba".to_vec());
    let again = pipe::call(&name, b"xyz").await.unwrap();
    assert_eq!(again, b"zyx".to_vec());
}

#[test]
fn pipe_descriptor_grants_only_the_owner() {
    use sync_component::pipe::OWNER_ONLY_SDDL;
    // No ACE for Everyone (WD), Authenticated Users (AU), Users (BU) or Administrators (BA).
    for broad in [";WD)", ";AU)", ";BU)", ";BA)"] {
        assert!(!OWNER_ONLY_SDDL.contains(broad), "descriptor grants {broad}");
    }
    assert!(OWNER_ONLY_SDDL.contains(";;;OW)"));
}
