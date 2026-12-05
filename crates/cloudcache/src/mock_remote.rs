use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::Result;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;

use crate::manifest::{BlobHash, blob_path};

struct MockState {
    store_dir: PathBuf,
    latency: Duration,
    gets: AtomicU64,
    puts: AtomicU64,
    bytes_sent: AtomicU64,
    bytes_received: AtomicU64,
}

pub async fn run_mock_remote(store_dir: PathBuf, addr: SocketAddr, latency_ms: u64) -> Result<()> {
    tokio::fs::create_dir_all(&store_dir).await?;
    let state = Arc::new(MockState {
        store_dir,
        latency: Duration::from_millis(latency_ms),
        gets: AtomicU64::new(0),
        puts: AtomicU64::new(0),
        bytes_sent: AtomicU64::new(0),
        bytes_received: AtomicU64::new(0),
    });

    let listener = TcpListener::bind(addr).await?;
    eprintln!(
        "mock-remote listening on http://{} (latency={}ms)",
        listener.local_addr()?,
        latency_ms
    );

    loop {
        let (stream, _) = listener.accept().await?;
        let _ = stream.set_nodelay(true);
        let io = TokioIo::new(stream);
        let st = state.clone();
        tokio::spawn(async move {
            let svc = service_fn(move |req| handle(req, st.clone()));
            let _ = http1::Builder::new()
                .keep_alive(true)
                .serve_connection(io, svc)
                .await;
        });
    }
}

async fn handle(
    req: Request<Incoming>,
    state: Arc<MockState>,
) -> Result<Response<Full<Bytes>>, std::convert::Infallible> {
    let path = req.uri().path().to_owned();
    let method = req.method().clone();

    if method == Method::GET && path == "/stats" {
        let body = format!(
            "{{\"gets\":{},\"puts\":{},\"bytes_sent\":{},\"bytes_received\":{}}}\n",
            state.gets.load(Ordering::Relaxed),
            state.puts.load(Ordering::Relaxed),
            state.bytes_sent.load(Ordering::Relaxed),
            state.bytes_received.load(Ordering::Relaxed),
        );
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from(body)))
            .unwrap());
    }

    if !state.latency.is_zero() {
        tokio::time::sleep(state.latency).await;
    }

    let Some(hex) = path.strip_prefix("/b/") else {
        return Ok(Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Full::new(Bytes::from_static(b"not found")))
            .unwrap());
    };

    let Ok(hash) = BlobHash::from_hex(hex) else {
        return Ok(Response::builder()
            .status(StatusCode::BAD_REQUEST)
            .body(Full::new(Bytes::from_static(b"bad hash")))
            .unwrap());
    };

    let file_path = blob_path(&state.store_dir, &hash);

    match method {
        Method::GET => match tokio::fs::read(&file_path).await {
            Ok(data) => {
                state.gets.fetch_add(1, Ordering::Relaxed);
                state
                    .bytes_sent
                    .fetch_add(data.len() as u64, Ordering::Relaxed);
                Ok(Response::builder()
                    .status(StatusCode::OK)
                    .body(Full::new(Bytes::from(data)))
                    .unwrap())
            }
            Err(_) => Ok(Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Full::new(Bytes::from_static(b"missing")))
                .unwrap()),
        },
        Method::HEAD => {
            let status = if tokio::fs::try_exists(&file_path).await.unwrap_or(false) {
                StatusCode::OK
            } else {
                StatusCode::NOT_FOUND
            };
            Ok(Response::builder()
                .status(status)
                .body(Full::new(Bytes::new()))
                .unwrap())
        }
        Method::PUT => {
            let Ok(collected) = req.into_body().collect().await else {
                return Ok(Response::builder()
                    .status(StatusCode::BAD_REQUEST)
                    .body(Full::new(Bytes::from_static(b"read error")))
                    .unwrap());
            };
            let bytes = collected.to_bytes();
            if let Some(p) = file_path.parent() {
                let _ = tokio::fs::create_dir_all(p).await;
            }
            let tmp = file_path.with_extension("tmp");
            if tokio::fs::write(&tmp, &bytes).await.is_ok()
                && tokio::fs::rename(&tmp, &file_path).await.is_ok()
            {
                state.puts.fetch_add(1, Ordering::Relaxed);
                state
                    .bytes_received
                    .fetch_add(bytes.len() as u64, Ordering::Relaxed);
                Ok(Response::builder()
                    .status(StatusCode::OK)
                    .body(Full::new(Bytes::from_static(b"ok")))
                    .unwrap())
            } else {
                Ok(Response::builder()
                    .status(StatusCode::INTERNAL_SERVER_ERROR)
                    .body(Full::new(Bytes::from_static(b"write failed")))
                    .unwrap())
            }
        }
        _ => Ok(Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .body(Full::new(Bytes::new()))
            .unwrap()),
    }
}
