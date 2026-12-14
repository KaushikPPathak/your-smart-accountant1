//! The PC sync component. Task Scheduler starts it at logon (see `autostart.rs`).
//! It listens for phones on UDP `SYNC_PORT` and answers the app on the local pipe.

#[cfg(windows)]
#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("accounting-sync: {e}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("accounting-sync runs on Windows only");
    std::process::exit(2);
}

#[cfg(windows)]
async fn run() -> Result<(), String> {
    use std::path::PathBuf;
    use sync_component::keystore::{self, DpapiProtector};
    use sync_component::pipe;
    use sync_component::service::{self, DataDir, PcService, PAIR_PORT, SYNC_PORT};
    use sync_component::store::Store;
    use sync_component::transport::PcNode;

    let base = std::env::var("LOCALAPPDATA").map_err(|_| "LOCALAPPDATA is not set".to_string())?;
    let dir = DataDir(PathBuf::from(base).join("AccountingSync"));
    std::fs::create_dir_all(&dir.0).map_err(|e| format!("create data folder: {e}"))?;

    let protector = DpapiProtector;
    let key = keystore::load_or_create_key(&dir.key(), &protector)?;
    let identity = service::load_identity(&dir, &protector)?;
    let peers = service::load_peers(&dir.peers())?;
    let store = Store::open(&dir.db(), &key).map_err(|e| format!("open books: {e:?}"))?;

    let addr = std::net::SocketAddr::from(([0, 0, 0, 0], SYNC_PORT));
    let node = PcNode::bind(identity.clone(), peers.clone(), store, addr).await.map_err(|e| format!("listen: {e:?}"))?;
    let node = node.with_snapshot(dir.0.join("fy-snapshot.json"));
    let shared = node.shared_store();
    let live_peers = node.peers_handle();
    tokio::spawn(node.run());

    let pair_addr = std::net::SocketAddr::from(([0, 0, 0, 0], PAIR_PORT));
    let svc = std::sync::Arc::new(PcService::new(dir, identity, live_peers, shared, pair_addr));
    pipe::serve(pipe::PIPE_NAME, move |request| svc.handle(&request))
    .await
    .map_err(|e| format!("pipe: {e}"))
}
