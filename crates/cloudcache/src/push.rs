use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;

use crate::blob_store::{HttpAuth, build_http_client};
use crate::manifest::{BlobHash, EntryKind, Manifest, blob_path};

const MULTIPART_THRESHOLD: u64 = 32 * 1024 * 1024;
const PART_SIZE: usize = 32 * 1024 * 1024;

#[derive(Deserialize)]
struct HasResp {
    missing: Vec<String>,
}

#[derive(Deserialize)]
struct StartMpResp {
    #[serde(rename = "uploadId")]
    upload_id: String,
}

#[derive(Serialize, Deserialize)]
struct PartInfo {
    #[serde(rename = "partNumber")]
    part_number: usize,
    etag: String,
}

#[derive(Serialize)]
struct CompleteMpReq {
    parts: Vec<PartInfo>,
}

pub async fn push_manifest(
    manifest_path: &Path,
    store_dir: &Path,
    remote_url: &str,
    auth: &HttpAuth,
    manifest_name: Option<&str>,
    concurrency: usize,
) -> Result<()> {
    let t0 = Instant::now();
    let remote = remote_url.trim_end_matches('/').to_owned();
    let manifest = Manifest::read_from_file(manifest_path)?;

    // Collect unique underlying blobs (packs + standalone large blobs).
    let mut seen = HashSet::new();
    let mut blobs: Vec<(BlobHash, u64)> = Vec::new();
    for e in &manifest.entries {
        if let EntryKind::File {
            blob_hash, size, ..
        } = e.kind
            && size > 0
            && seen.insert(blob_hash)
        {
            let p = blob_path(store_dir, &blob_hash);
            let actual_len = std::fs::metadata(&p)
                .with_context(|| format!("stat local blob {}", p.display()))?
                .len();
            blobs.push((blob_hash, actual_len));
        }
    }

    let http = build_http_client(concurrency, auth)?;

    // 1. Check which blobs are missing on remote in batches of 150.
    let mut missing_set: HashSet<BlobHash> = HashSet::new();
    let sem_has = Arc::new(Semaphore::new(16));
    let mut has_handles = Vec::new();
    for chunk in blobs.chunks(150) {
        let hashes: Vec<String> = chunk.iter().map(|(h, _)| h.to_hex()).collect();
        let client = http.clone();
        let url = format!("{remote}/has");
        let sem = sem_has.clone();
        has_handles.push(tokio::spawn(async move {
            let _permit = sem.acquire().await.unwrap();
            let resp = client.post(&url).json(&hashes).send().await?;
            if !resp.status().is_success() {
                bail!("POST {url} returned {}", resp.status());
            }
            let body: HasResp = resp.json().await?;
            Ok::<Vec<String>, anyhow::Error>(body.missing)
        }));
    }
    for h in has_handles {
        for hex in h.await?? {
            missing_set.insert(BlobHash::from_hex(&hex)?);
        }
    }

    let to_upload: Vec<(BlobHash, u64)> = blobs
        .iter()
        .copied()
        .filter(|(h, _)| missing_set.contains(h))
        .collect();
    let total_missing_bytes: u64 = to_upload.iter().map(|(_, s)| *s).sum();
    let check_secs = t0.elapsed().as_secs_f64();
    eprintln!(
        "has-check: {} / {} blobs missing ({:.1} MiB to upload) in {:.2}s",
        to_upload.len(),
        blobs.len(),
        total_missing_bytes as f64 / (1024.0 * 1024.0),
        check_secs
    );

    // 2. Upload missing blobs concurrently.
    let sem = Arc::new(Semaphore::new(concurrency));
    let done_count = Arc::new(AtomicU64::new(0));
    let done_bytes = Arc::new(AtomicU64::new(0));
    let total_count = to_upload.len() as u64;
    let store_dir = Arc::new(store_dir.to_path_buf());

    let mut handles = Vec::with_capacity(to_upload.len());
    for (hash, size) in to_upload {
        let sem = sem.clone();
        let client = http.clone();
        let remote = remote.clone();
        let store_dir = store_dir.clone();
        let done_count = done_count.clone();
        let done_bytes = done_bytes.clone();
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire().await.unwrap();
            let path = blob_path(&store_dir, &hash);
            upload_one(&client, &remote, hash, size, &path).await?;
            let c = done_count.fetch_add(1, Ordering::Relaxed) + 1;
            let b = done_bytes.fetch_add(size, Ordering::Relaxed) + size;
            if c.is_multiple_of(500) || c == total_count {
                eprintln!(
                    "  uploaded {c}/{total_count} blobs ({:.1} MiB)",
                    b as f64 / (1024.0 * 1024.0)
                );
            }
            Ok::<(), anyhow::Error>(())
        }));
    }

    for h in handles {
        h.await??;
    }

    // 3. Upload the manifest itself if named.
    if let Some(name) = manifest_name {
        let bytes = tokio::fs::read(manifest_path).await?;
        let url = format!("{remote}/m/{name}");
        let resp = http.put(&url).body(bytes).send().await?;
        if !resp.status().is_success() {
            bail!("PUT {url} returned {}", resp.status());
        }
        eprintln!("uploaded manifest -> {url}");
    }

    eprintln!("push complete in {:.2}s", t0.elapsed().as_secs_f64());
    Ok(())
}

async fn upload_one(
    client: &reqwest::Client,
    remote: &str,
    hash: BlobHash,
    size: u64,
    path: &PathBuf,
) -> Result<()> {
    let hex = hash.to_hex();
    let bytes = tokio::fs::read(path)
        .await
        .with_context(|| format!("read {}", path.display()))?;

    if size <= MULTIPART_THRESHOLD {
        let url = format!("{remote}/b/{hex}");
        for attempt in 0..3 {
            match client.put(&url).body(bytes.clone()).send().await {
                Ok(r) if r.status().is_success() => return Ok(()),
                Ok(r) if attempt == 2 => bail!("PUT {url} returned {}", r.status()),
                Err(e) if attempt == 2 => return Err(e).with_context(|| format!("PUT {url}")),
                _ => {
                    tokio::time::sleep(std::time::Duration::from_millis(100 * (attempt + 1))).await;
                }
            }
        }
        unreachable!()
    }

    let start_url = format!("{remote}/mp/{hex}/start");
    let start_resp: StartMpResp = client
        .post(&start_url)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let encoded_id = url_encode(&start_resp.upload_id);

    let mut parts = Vec::new();
    for (idx, chunk) in bytes.chunks(PART_SIZE).enumerate() {
        let part_num = idx + 1;
        let part_url = format!("{remote}/mp/{hex}/{encoded_id}/{part_num}");
        let part: PartInfo = client
            .put(&part_url)
            .body(chunk.to_vec())
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        parts.push(part);
    }

    let complete_url = format!("{remote}/mp/{hex}/{encoded_id}/complete");
    client
        .post(&complete_url)
        .json(&CompleteMpReq { parts })
        .send()
        .await?
        .error_for_status()?;
    Ok(())
}

pub async fn remote_manifest_exists(remote_url: &str, auth: &HttpAuth, name: &str) -> Result<bool> {
    let remote = remote_url.trim_end_matches('/');
    let url = format!("{remote}/m/{name}");
    let http = build_http_client(4, auth)?;
    let resp = http.head(&url).send().await?;
    if resp.status().is_success() {
        Ok(true)
    } else if resp.status() == reqwest::StatusCode::NOT_FOUND {
        Ok(false)
    } else {
        bail!("HEAD {url} returned {}", resp.status());
    }
}

/// Fetches the remote's current version of a named tree. Never cached locally: a name can be
/// republished with other contents, and only the version the remote serves has its blobs kept.
pub async fn fetch_remote_manifest(
    remote_url: &str,
    auth: &HttpAuth,
    name: &str,
) -> Result<Manifest> {
    let remote = remote_url.trim_end_matches('/');
    let url = format!("{remote}/m/{name}");
    let http = build_http_client(4, auth)?;
    let resp = http.get(&url).send().await?;
    if !resp.status().is_success() {
        bail!("GET {url} returned {}", resp.status());
    }
    let bytes = resp.bytes().await?;
    Manifest::from_bytes(&bytes).with_context(|| format!("decode manifest {name}"))
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}
