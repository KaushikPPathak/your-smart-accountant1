//! Local channel between the PC app and the sync component (design v9): a
//! Windows named pipe with one request and one reply per connection. Each message
//! is a 4-byte big-endian length followed by the bytes. The pipe is local only.

#![cfg(windows)]

use std::io;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};

pub const PIPE_NAME: &str = r"\\.\pipe\accounting-sync-v1";
pub const MAX_IPC_BYTES: usize = 1024 * 1024;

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
    use std::sync::Arc;
    let handler = Arc::new(handler);
    let mut server = ServerOptions::new().first_pipe_instance(true).create(name)?;
    loop {
        server.connect().await?;
        let mut connected = server;
        // Create the next instance before handing this one off, so clients never find the pipe missing.
        server = ServerOptions::new().create(name)?;
        let handler = handler.clone();
        tokio::spawn(async move {
            if let Ok(req) = read_frame(&mut connected).await {
                let reply = handler(req);
                let _ = write_frame(&mut connected, &reply).await;
            }
        });
    }
}

/// Send one request and read the reply. Retries briefly if the server is busy.
pub async fn call(name: &str, request: &[u8]) -> io::Result<Vec<u8>> {
    let mut attempts = 0;
    let mut client = loop {
        match ClientOptions::new().open(name) {
            Ok(c) => break c,
            Err(e) if e.raw_os_error() == Some(231) && attempts < 50 => {
                // ERROR_PIPE_BUSY: every instance is connected right now.
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(e) => return Err(e),
        }
    };
    write_frame(&mut client, request).await?;
    read_frame(&mut client).await
}
