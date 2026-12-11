//! Client side of the local pipe (Windows). One request and one reply per
//! connection; each message is a 4-byte big-endian length followed by the bytes.

#![cfg(windows)]

use std::io;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::windows::named_pipe::ClientOptions;

pub const PIPE_NAME: &str = r"\\.\pipe\accounting-sync-v1";
pub const MAX_IPC_BYTES: usize = 1024 * 1024;
const ERROR_PIPE_BUSY: i32 = 231;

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
    client.write_all(&(request.len() as u32).to_be_bytes()).await?;
    client.write_all(request).await?;
    client.flush().await?;
    let mut len = [0u8; 4];
    client.read_exact(&mut len).await?;
    let n = u32::from_be_bytes(len) as usize;
    if n > MAX_IPC_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "reply too large"));
    }
    let mut buf = vec![0u8; n];
    client.read_exact(&mut buf).await?;
    Ok(buf)
}
