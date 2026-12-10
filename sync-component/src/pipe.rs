//! Local channel between the PC app and the sync component (design v9): a
//! Windows named pipe with one request and one reply per connection. Each message
//! is a 4-byte big-endian length followed by the bytes.
//!
//! Access: the pipe's security descriptor allows only the pipe's owner (the
//! logged-on user who runs the component). Other accounts, including Everyone and
//! Authenticated Users, get no access.

#![cfg(windows)]
#![allow(unsafe_code)]

use std::ffi::{c_void, OsStr};
use std::io;
use std::iter::once;
use std::os::windows::ffi::OsStrExt;
use std::ptr::null_mut;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions};
use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;

pub const PIPE_NAME: &str = r"\\.\pipe\accounting-sync-v1";
pub const MAX_IPC_BYTES: usize = 1024 * 1024;
/// Discretionary ACL: protected, one allow ACE for the owner with full access, nothing else.
pub const OWNER_ONLY_SDDL: &str = "D:P(A;;GA;;;OW)";

const SDDL_REVISION_1: u32 = 1;
const ERROR_PIPE_BUSY: i32 = 231;

/// Create one pipe instance with the owner-only descriptor. The descriptor is
/// freed before this returns, so nothing holds it across an await point.
fn new_instance(name: &str, first: bool) -> io::Result<NamedPipeServer> {
    let wide: Vec<u16> = OsStr::new(OWNER_ONLY_SDDL).encode_wide().chain(once(0)).collect();
    let mut sd: *mut c_void = null_mut();
    // SAFETY: `wide` is a valid NUL-terminated UTF-16 string; `sd` receives memory that
    // we free with LocalFree below.
    let ok = unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(wide.as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut attrs = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd,
        bInheritHandle: 0,
    };
    let opts = {
        let mut o = ServerOptions::new();
        o.first_pipe_instance(first);
        o
    };
    // SAFETY: `attrs` points at a valid descriptor that outlives this call.
    let result = unsafe { opts.create_with_security_attributes_raw(name, &mut attrs as *mut SECURITY_ATTRIBUTES as *mut c_void) };
    // SAFETY: `sd` came from ConvertStringSecurityDescriptorToSecurityDescriptorW and is freed exactly once.
    unsafe { LocalFree(sd as _) };
    result
}

async fn read_frame<R: AsyncReadExt + Unpin>(r: &mut R) -> io::Result<Vec<u8>> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len).await?;
    let n = u32::from_be_bytes(len) as usize;
    if n > MAX_IPC_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf).await?;
    Ok(buf)
}

async fn write_frame<W: AsyncWriteExt + Unpin>(w: &mut W, bytes: &[u8]) -> io::Result<()> {
    w.write_all(&(bytes.len() as u32).to_be_bytes()).await?;
    w.write_all(bytes).await?;
    w.flush().await
}

/// Serve requests on `name` until the task is dropped. `handler` gets one request and returns the reply.
pub async fn serve<F>(name: &str, handler: F) -> io::Result<()>
where
    F: Fn(Vec<u8>) -> Vec<u8> + Send + Sync + 'static,
{
    let handler = Arc::new(handler);
    let mut server = new_instance(name, true)?;
    loop {
        server.connect().await?;
        let mut connected = server;
        // Create the next instance before handing this one off, so clients never find the pipe missing.
        server = new_instance(name, false)?;
        let handler = handler.clone();
        tokio::spawn(async move {
            if let Ok(req) = read_frame(&mut connected).await {
                let reply = handler(req);
                let _ = write_frame(&mut connected, &reply).await;
            }
        });
    }
}

/// Send one request and read the reply. Retries briefly if every instance is busy.
pub async fn call(name: &str, request: &[u8]) -> io::Result<Vec<u8>> {
    let mut attempts = 0;
    let mut client = loop {
        match ClientOptions::new().open(name) {
            Ok(c) => break c,
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && attempts < 50 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(e) => return Err(e),
        }
    };
    write_frame(&mut client, request).await?;
    read_frame(&mut client).await
}
