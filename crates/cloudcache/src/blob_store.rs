use std::fs::{self, File};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result, bail};
use cloudcache_core::lru::{Durability, Evicted, EvictionPolicy, LruState};
use cloudcache_core::singleflight::Singleflight;
use cloudcache_core::sync::Mutex;
use walkdir::WalkDir;

use crate::manifest::{BlobEncoding, BlobHash, blob_path};

#[derive(Debug, Default)]
pub struct CacheStats {
    pub local_hits: AtomicU64,
    pub remote_fetches: AtomicU64,
    pub remote_bytes: AtomicU64,
    pub evictions: AtomicU64,
    pub evicted_bytes: AtomicU64,
    pub uploads: AtomicU64,
    pub uploaded_bytes: AtomicU64,
}

impl CacheStats {
    pub fn snapshot(&self) -> CacheStatsSnapshot {
        CacheStatsSnapshot {
            local_hits: self.local_hits.load(Ordering::Relaxed),
            remote_fetches: self.remote_fetches.load(Ordering::Relaxed),
            remote_bytes: self.remote_bytes.load(Ordering::Relaxed),
            evictions: self.evictions.load(Ordering::Relaxed),
            evicted_bytes: self.evicted_bytes.load(Ordering::Relaxed),
            uploads: self.uploads.load(Ordering::Relaxed),
            uploaded_bytes: self.uploaded_bytes.load(Ordering::Relaxed),
        }
    }
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct CacheStatsSnapshot {
    pub local_hits: u64,
    pub remote_fetches: u64,
    pub remote_bytes: u64,
    pub evictions: u64,
    pub evicted_bytes: u64,
    pub uploads: u64,
    pub uploaded_bytes: u64,
}

/// Where a file's bytes are: `size` bytes at `blob_offset` in a (possibly compressed) blob.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileInBlob {
    pub blob: BlobHash,
    pub encoding: BlobEncoding,
    pub blob_offset: u64,
    pub size: u64,
}

#[derive(Debug)]
pub struct BlobStore {
    cache_dir: PathBuf,
    max_bytes: u64,
    remote_url: Option<String>,
    http: reqwest::Client,
    lru: Mutex<LruState>,
    inflight: Singleflight<BlobHash>,
    tmp_seq: AtomicU64,
    pub stats: CacheStats,
}

#[derive(Clone, Debug, Default)]
pub struct HttpAuth {
    pub bearer_token: Option<String>,
    pub access_jwt: Option<String>,
}

impl BlobStore {
    pub fn new(
        cache_dir: PathBuf,
        max_bytes: u64,
        remote_url: Option<String>,
        auth: &HttpAuth,
    ) -> Result<Self> {
        fs::create_dir_all(&cache_dir)?;
        let mut lru = LruState::new();
        for entry in WalkDir::new(&cache_dir).min_depth(3).max_depth(3) {
            let Ok(entry) = entry else { continue };
            if !entry.file_type().is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str() else {
                continue;
            };
            let Ok(hash) = BlobHash::from_hex(name) else {
                continue;
            };
            if let Ok(meta) = entry.metadata() {
                let durability = if unconfirmed_blob_path(&cache_dir, &hash).exists() {
                    Durability::LocalOnly
                } else {
                    Durability::InR2
                };
                lru.insert(hash, meta.len(), durability);
            }
        }
        let policy = if remote_url.is_some() {
            EvictionPolicy::DurableOnly
        } else {
            EvictionPolicy::Any
        };
        if lru.total_bytes() > max_bytes {
            for ev in lru.evict_over(max_bytes, None, policy) {
                let _ = fs::remove_file(blob_path(&cache_dir, &ev.hash));
            }
        }
        let http = build_http_client(64, auth)?;
        Ok(Self {
            cache_dir,
            max_bytes,
            remote_url: remote_url.map(|u| u.trim_end_matches('/').to_owned()),
            http,
            lru: Mutex::new(lru),
            inflight: Singleflight::new(),
            tmp_seq: AtomicU64::new(0),
            stats: CacheStats::default(),
        })
    }

    pub fn local_bytes(&self) -> u64 {
        self.lru.lock().total_bytes()
    }

    pub fn local_blob_count(&self) -> usize {
        self.lru.lock().len()
    }

    pub fn path_for(&self, hash: &BlobHash) -> PathBuf {
        blob_path(&self.cache_dir, hash)
    }

    fn unconfirmed_path(&self, hash: &BlobHash) -> PathBuf {
        unconfirmed_blob_path(&self.cache_dir, hash)
    }

    fn try_local_hit(&self, hash: BlobHash, local_path: &Path, pin: bool) -> bool {
        let mut lru = self.lru.lock();
        if lru.touch(&hash) && local_path.exists() {
            if pin {
                lru.pin(hash);
            }
            self.stats.local_hits.fetch_add(1, Ordering::Relaxed);
            return true;
        }
        false
    }

    pub async fn ensure_local(&self, hash: BlobHash, encoding: BlobEncoding) -> Result<PathBuf> {
        self.ensure_local_inner(hash, encoding, false).await
    }

    async fn ensure_local_inner(
        &self,
        hash: BlobHash,
        encoding: BlobEncoding,
        pin: bool,
    ) -> Result<PathBuf> {
        let local_path = self.path_for(&hash);
        if self.try_local_hit(hash, &local_path, pin) {
            return Ok(local_path);
        }

        // Singleflight per blob/pack hash so concurrent reads don't stampede remote and never
        // race with a lagging eviction unlink of the same hash.
        let guard = self.inflight.lock(hash).await;

        if self.try_local_hit(hash, &local_path, pin) {
            return Ok(local_path);
        }

        let Some(remote) = &self.remote_url else {
            bail!("blob {:?} missing locally and no remote configured", hash);
        };

        let url = format!("{remote}/b/{}", hash.to_hex());
        let mut last_err = None;
        let mut fetched = None;
        for attempt in 0..3 {
            match self.http.get(&url).send().await {
                Ok(resp) if resp.status().is_success() => match resp.bytes().await {
                    Ok(b) => {
                        fetched = Some(b);
                        break;
                    }
                    Err(e) => last_err = Some(anyhow::Error::from(e)),
                },
                Ok(resp) => {
                    last_err = Some(anyhow::anyhow!("GET {url} returned {}", resp.status()));
                }
                Err(e) => {
                    last_err = Some(anyhow::Error::from(e));
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(50 * (attempt + 1))).await;
        }
        let wire_bytes = match fetched {
            Some(b) => b,
            None => {
                let cause = last_err.unwrap_or_else(|| anyhow::anyhow!("no attempt was made"));
                return Err(cause).with_context(|| format!("GET {url}"));
            }
        };

        // Always verify blake3(wire_bytes) == hash BEFORE feeding bytes to zstd decoder
        // (enforces specs/content-integrity.spock).
        let actual = blake3::hash(&wire_bytes);
        if actual.as_bytes() != &hash.0 {
            bail!(
                "corrupt blob from remote: expected {:?}, got {}",
                hash,
                actual.to_hex()
            );
        }

        let wire_size = wire_bytes.len() as u64;
        let local_bytes: Vec<u8> = match encoding {
            BlobEncoding::Raw => wire_bytes.to_vec(),
            BlobEncoding::Zstd => {
                tokio::task::spawn_blocking(move || {
                    zstd::stream::decode_all(&wire_bytes[..]).context("zstd decode blob")
                })
                .await??
            }
        };
        let local_size = local_bytes.len() as u64;
        self.write_local_blob(&local_path, &local_bytes).await?;
        let _ = tokio::fs::remove_file(self.unconfirmed_path(&hash)).await;

        self.stats.remote_fetches.fetch_add(1, Ordering::Relaxed);
        self.stats
            .remote_bytes
            .fetch_add(wire_size, Ordering::Relaxed);

        let to_remove = {
            let mut lru = self.lru.lock();
            lru.insert(hash, local_size, Durability::InR2);
            if pin {
                lru.pin(hash);
            }
            lru.evict_over(self.max_bytes, Some(hash), self.eviction_policy())
        };
        // Release `hash` before acquiring per-hash locks in `remove_evicted` (prevents AB/BA deadlock).
        drop(guard);
        self.remove_evicted(to_remove).await;

        Ok(local_path)
    }

    /// Which blobs eviction may remove: with a remote, only those it can refetch.
    fn eviction_policy(&self) -> EvictionPolicy {
        if self.remote_url.is_some() {
            EvictionPolicy::DurableOnly
        } else {
            EvictionPolicy::Any
        }
    }

    /// Reads up to `count` bytes at `offset` within `file`, pinning its blob in the local LRU
    /// while the read is in flight (enforcing `specs/lru-eviction-safety.spock`).
    pub async fn read_slice(&self, file: FileInBlob, offset: u64, count: u32) -> Result<Vec<u8>> {
        if offset >= file.size {
            return Ok(Vec::new());
        }
        let blob_hash = file.blob;
        let path = self.ensure_local_pinned(blob_hash, file.encoding).await?;
        let mut guard = UnpinGuard::new(&self.lru, blob_hash);
        let to_read = (file.size - offset).min(u64::from(count)) as usize;
        let abs_offset = file.blob_offset + offset;
        let result =
            tokio::task::spawn_blocking(move || read_exact_slice(&path, abs_offset, to_read))
                .await?;
        self.finish_pinned_read(&mut guard).await;
        result
    }

    /// Copies a file's bytes out of its backing blob to `dest`, pinning the blob against
    /// concurrent LRU eviction for the duration of the copy.
    pub async fn copy_file_to(&self, file: FileInBlob, dest: &Path) -> Result<()> {
        if file.size == 0 {
            tokio::fs::write(dest, &[]).await?;
            return Ok(());
        }
        let path = self.ensure_local_pinned(file.blob, file.encoding).await?;
        let mut guard = UnpinGuard::new(&self.lru, file.blob);
        let copy_result: Result<()> = async {
            let whole_blob = file.blob_offset == 0
                && tokio::fs::metadata(&path)
                    .await
                    .map(|m| m.len())
                    .unwrap_or(0)
                    == file.size;
            if whole_blob {
                tokio::fs::copy(&path, dest).await?;
                return Ok(());
            }
            let bytes = tokio::task::spawn_blocking(move || {
                read_exact_slice(&path, file.blob_offset, file.size as usize)
            })
            .await??;
            tokio::fs::write(dest, &bytes).await?;
            Ok(())
        }
        .await;
        self.finish_pinned_read(&mut guard).await;
        copy_result
    }

    async fn finish_pinned_read(&self, guard: &mut UnpinGuard<'_>) {
        let to_remove = guard.unpin_and_evict(self.max_bytes, self.eviction_policy());
        if !to_remove.is_empty() {
            self.remove_evicted(to_remove).await;
        }
    }

    async fn ensure_local_pinned(&self, hash: BlobHash, encoding: BlobEncoding) -> Result<PathBuf> {
        self.ensure_local_inner(hash, encoding, true).await
    }

    pub async fn store_bytes(self: &Arc<Self>, bytes: Vec<u8>) -> Result<BlobHash> {
        let hash = BlobHash(*blake3::hash(&bytes).as_bytes());
        let size = bytes.len() as u64;
        let local_path = self.path_for(&hash);
        let unconfirmed_path = self.unconfirmed_path(&hash);
        let to_remove = {
            let _guard = self.inflight.lock(hash).await;
            let already_confirmed = local_path.exists()
                && !unconfirmed_path.exists()
                && self.lru.lock().is_confirmed_in_r2(&hash);
            if self.eviction_policy() == EvictionPolicy::DurableOnly && !already_confirmed {
                if let Some(p) = unconfirmed_path.parent() {
                    tokio::fs::create_dir_all(p).await?;
                }
                tokio::fs::write(&unconfirmed_path, b"").await?;
            }
            if !local_path.exists() {
                self.write_local_blob(&local_path, &bytes).await?;
            }
            // Until it is uploaded, a blob written here exists only here (when there is a remote).
            let durability = match self.eviction_policy() {
                EvictionPolicy::DurableOnly if !already_confirmed => Durability::LocalOnly,
                EvictionPolicy::DurableOnly | EvictionPolicy::Any => Durability::InR2,
            };
            let mut lru = self.lru.lock();
            lru.insert(hash, size, durability);
            lru.evict_over(self.max_bytes, Some(hash), self.eviction_policy())
        };
        self.remove_evicted(to_remove).await;

        if let Some(remote) = self.remote_url.clone() {
            let this = self.clone();
            tokio::spawn(async move {
                let url = format!("{remote}/b/{}", hash.to_hex());
                if let Ok(resp) = this.http.put(&url).body(bytes).send().await
                    && resp.status().is_success()
                {
                    this.stats.uploads.fetch_add(1, Ordering::Relaxed);
                    this.stats.uploaded_bytes.fetch_add(size, Ordering::Relaxed);
                    let to_remove = {
                        let _guard = this.inflight.lock(hash).await;
                        let _ = tokio::fs::remove_file(this.unconfirmed_path(&hash)).await;
                        let mut lru = this.lru.lock();
                        lru.mark_confirmed_in_r2(hash);
                        lru.evict_over(this.max_bytes, None, EvictionPolicy::DurableOnly)
                    };
                    this.remove_evicted(to_remove).await;
                }
            });
        }
        Ok(hash)
    }

    async fn remove_evicted(&self, evicted: Vec<Evicted>) {
        for ev in evicted {
            // Serialize with concurrent fetch/write on this hash and skip unlinking if another
            // task already re-inserted it into the LRU before we reached this entry.
            let _guard = self.inflight.lock(ev.hash).await;
            if self.lru.lock().contains(&ev.hash) {
                continue;
            }
            let p = self.path_for(&ev.hash);
            let _ = tokio::fs::remove_file(&p).await;
            self.stats.evictions.fetch_add(1, Ordering::Relaxed);
            self.stats
                .evicted_bytes
                .fetch_add(ev.size, Ordering::Relaxed);
        }
    }

    async fn write_local_blob(&self, path: &Path, bytes: &[u8]) -> Result<()> {
        if let Some(p) = path.parent() {
            tokio::fs::create_dir_all(p).await?;
        }
        let seq = self.tmp_seq.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_extension(format!("tmp.{}.{seq}", std::process::id()));
        if let Err(err) = tokio::fs::write(&tmp, bytes).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(err.into());
        }
        if let Err(err) = tokio::fs::rename(&tmp, path).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(err.into());
        }
        Ok(())
    }
}

fn unconfirmed_blob_path(cache_dir: &Path, hash: &BlobHash) -> PathBuf {
    blob_path(cache_dir, hash).with_extension("unconfirmed")
}

struct UnpinGuard<'a> {
    lru: &'a Mutex<LruState>,
    hash: BlobHash,
    active: bool,
}

impl<'a> UnpinGuard<'a> {
    fn new(lru: &'a Mutex<LruState>, hash: BlobHash) -> Self {
        Self {
            lru,
            hash,
            active: true,
        }
    }

    fn unpin_and_evict(&mut self, max_bytes: u64, policy: EvictionPolicy) -> Vec<Evicted> {
        if !self.active {
            return Vec::new();
        }
        self.active = false;
        let mut lru = self.lru.lock();
        lru.unpin(self.hash);
        if lru.total_bytes() > max_bytes {
            lru.evict_over(max_bytes, None, policy)
        } else {
            Vec::new()
        }
    }
}

impl Drop for UnpinGuard<'_> {
    fn drop(&mut self) {
        if self.active {
            self.lru.lock().unpin(self.hash);
        }
    }
}

pub fn build_http_client(pool_max_idle: usize, auth: &HttpAuth) -> Result<reqwest::Client> {
    let mut headers = reqwest::header::HeaderMap::new();
    if let (Ok(id), Ok(secret)) = (
        std::env::var("CF_ACCESS_CLIENT_ID"),
        std::env::var("CF_ACCESS_CLIENT_SECRET"),
    ) {
        headers.insert(
            "CF-Access-Client-Id",
            reqwest::header::HeaderValue::from_str(&id)?,
        );
        headers.insert(
            "CF-Access-Client-Secret",
            reqwest::header::HeaderValue::from_str(&secret)?,
        );
    }
    if let Some(jwt) = &auth.access_jwt {
        headers.insert(
            "cf-access-jwt-assertion",
            reqwest::header::HeaderValue::from_str(jwt)?,
        );
    }
    if let Some(token) = &auth.bearer_token {
        headers.insert(
            reqwest::header::AUTHORIZATION,
            reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))?,
        );
    }
    Ok(reqwest::Client::builder()
        .default_headers(headers)
        .pool_max_idle_per_host(pool_max_idle)
        .tcp_nodelay(true)
        .build()?)
}

pub fn read_exact_slice(path: &Path, offset: u64, len: usize) -> Result<Vec<u8>> {
    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut buf = vec![0u8; len];
    file.read_exact_at(&mut buf, offset)?;
    Ok(buf)
}

pub fn read_file_range(path: &Path, offset: u64, count: u32) -> Result<Vec<u8>> {
    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let len = file.metadata()?.len();
    if offset >= len {
        return Ok(Vec::new());
    }
    let to_read = (len - offset).min(count as u64) as usize;
    let mut buf = vec![0u8; to_read];
    file.read_exact_at(&mut buf, offset)?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use cloudcache_core::lru::{Durability, EvictionPolicy};
    use std::collections::HashMap;
    use std::sync::Arc;

    use http_body_util::Full;
    use hyper::body::{Bytes, Incoming};
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper::{Request, Response, StatusCode};
    use hyper_util::rt::TokioIo;
    use tokio::net::TcpListener;
    use tokio::sync::Barrier;

    use super::{BlobStore, FileInBlob, HttpAuth};
    use crate::manifest::{BlobEncoding, BlobHash};

    async fn serve_blobs(blobs: HashMap<String, Vec<u8>>) -> String {
        let blobs = Arc::new(blobs);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let map = blobs.clone();
                tokio::spawn(async move {
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let map = map.clone();
                        async move {
                            let hex = req.uri().path().strip_prefix("/b/").unwrap_or("");
                            let resp = match map.get(hex) {
                                Some(body) => Response::new(Full::new(Bytes::from(body.clone()))),
                                None => {
                                    let mut r =
                                        Response::new(Full::new(Bytes::from_static(b"missing")));
                                    *r.status_mut() = StatusCode::NOT_FOUND;
                                    r
                                }
                            };
                            Ok::<_, std::convert::Infallible>(resp)
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), svc)
                        .await;
                });
            }
        });
        url
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn eviction_never_deletes_concurrently_refetched_pinned_blob() {
        let tmp = tempfile::tempdir().unwrap();
        let mut remote_blobs = HashMap::new();
        let mut smalls = Vec::new();
        for id in 0..620u32 {
            let mut raw = vec![(id & 0xff) as u8; 1024];
            raw[0..4].copy_from_slice(&id.to_le_bytes());
            let hash = BlobHash(*blake3::hash(&raw).as_bytes());
            remote_blobs.insert(hash.to_hex(), raw.clone());
            smalls.push((hash, raw));
        }
        let big_raw = vec![0xA5u8; 600 * 1024];
        let big_hash = BlobHash(*blake3::hash(&big_raw).as_bytes());
        remote_blobs.insert(big_hash.to_hex(), big_raw.clone());
        let url = serve_blobs(remote_blobs).await;

        let store = Arc::new(
            BlobStore::new(
                tmp.path().join("cache"),
                620 * 1024,
                Some(url),
                &HttpAuth::default(),
            )
            .unwrap(),
        );

        for round in 0..3usize {
            // Fill the cache with all 200 small blobs in order so the last ones sit at the tail
            // of the eviction list when the large blob triggers bulk eviction.
            for (hash, raw) in &smalls {
                store
                    .read_slice(
                        FileInBlob {
                            blob: *hash,
                            encoding: BlobEncoding::Raw,
                            blob_offset: 0,
                            size: raw.len() as u64,
                        },
                        0,
                        16,
                    )
                    .await
                    .unwrap();
            }

            let readers = 8usize;
            let barrier = Arc::new(Barrier::new(readers + 1));
            let mut handles = Vec::new();

            // Evictor: fetches the large blob, evicting all 200 small blobs in one batch.
            let store_e = store.clone();
            let b_e = barrier.clone();
            handles.push(tokio::spawn(async move {
                b_e.wait().await;
                store_e
                    .read_slice(
                        FileInBlob {
                            blob: big_hash,
                            encoding: BlobEncoding::Raw,
                            blob_offset: 0,
                            size: (600 * 1024) as u64,
                        },
                        0,
                        64,
                    )
                    .await
                    .unwrap();
            }));

            // Concurrent readers wait until `evict_over` has popped the batch out of `lru`
            // (local_blob_count drops from 200 -> 1) and immediately re-fetch & pin blobs near
            // the tail of the eviction batch while `remove_evicted` is still unlinking earlier ones.
            for t in 0..readers {
                let store_s = store.clone();
                let b_s = barrier.clone();
                let smalls_c = smalls.clone();
                handles.push(tokio::spawn(async move {
                    b_s.wait().await;
                    while store_s.local_blob_count() >= 620 {
                        tokio::task::yield_now().await;
                    }
                    let idx = 599 - ((t + round) % 20);
                    let (hash, expected) = &smalls_c[idx];
                    let got = store_s
                        .read_slice(
                            FileInBlob {
                                blob: *hash,
                                encoding: BlobEncoding::Raw,
                                blob_offset: 0,
                                size: expected.len() as u64,
                            },
                            0,
                            expected.len() as u32,
                        )
                        .await
                        .expect("pinned read_slice must not fail with ENOENT during concurrent eviction");
                    assert_eq!(got, *expected);
                }));
            }

            for h in handles {
                h.await.unwrap();
            }
            // After evictor and readers both complete, every blob tracked by the LRU must exist
            // on disk (remove_evicted must never unlink a blob that was concurrently re-fetched).
            let on_disk = smalls
                .iter()
                .filter(|(h, _)| store.path_for(h).exists())
                .count()
                + usize::from(store.path_for(&big_hash).exists());
            assert_eq!(
                on_disk,
                store.local_blob_count(),
                "round {round}: LRU tracks {} blobs, but only {on_disk} exist on disk (stale eviction unlinked a re-fetched blob)",
                store.local_blob_count()
            );
        }
    }

    #[tokio::test]
    async fn local_only_blob_survives_restart_and_eviction_pressure() {
        let tmp = tempfile::tempdir().unwrap();
        let cache_dir = tmp.path().join("cache");
        // Remote points to an unreachable port so background PUT fails (blob remains LocalOnly).
        let remote = "http://127.0.0.1:1".to_owned();
        let auth = HttpAuth::default();

        let payload = vec![0x5a_u8; 4096];
        let hash = {
            let store = Arc::new(
                BlobStore::new(cache_dir.clone(), 4096, Some(remote.clone()), &auth).unwrap(),
            );
            let h = store.store_bytes(payload.clone()).await.unwrap();
            assert!(store.path_for(&h).exists());
            h
        };

        // Restart BlobStore over the same cache_dir and introduce another confirmed blob that
        // pushes total_bytes over max_bytes.
        let store2 =
            Arc::new(BlobStore::new(cache_dir.clone(), 4096, Some(remote), &auth).unwrap());
        let other_hash = BlobHash([0xee; 32]);
        {
            let mut lru = store2.lru.lock();
            lru.insert(other_hash, 4096, Durability::InR2);
            let evicted = lru.evict_over(4096, Some(other_hash), EvictionPolicy::DurableOnly);
            assert!(
                !evicted.iter().any(|e| e.hash == hash),
                "unconfirmed LocalOnly blob was evicted after restart!"
            );
        }
        assert_eq!(std::fs::read(store2.path_for(&hash)).unwrap(), payload);
    }

    #[tokio::test]
    async fn post_burst_read_reclaims_cache_back_within_max_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let cache_dir = tmp.path().join("cache");
        let auth = HttpAuth::default();
        // Tight cap: 1 blob (4096 bytes).
        let store = Arc::new(BlobStore::new(cache_dir.clone(), 4096, None, &auth).unwrap());

        let b1 = vec![0x11_u8; 4096];
        let b2 = vec![0x22_u8; 4096];
        let h1 = BlobHash(*blake3::hash(&b1).as_bytes());
        let h2 = BlobHash(*blake3::hash(&b2).as_bytes());

        // Write both blobs on disk and pin both (simulating an overlapping 2-blob read burst
        // that pushed total_bytes = 8192 > max_bytes = 4096 while pinned).
        for (h, bytes) in [(h1, &b1), (h2, &b2)] {
            let p = store.path_for(&h);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, bytes).unwrap();
        }
        {
            let mut lru = store.lru.lock();
            lru.insert(h1, 4096, Durability::InR2);
            lru.pin(h1);
            lru.insert(h2, 4096, Durability::InR2);
            lru.pin(h2);
            assert!(lru.evict_over(4096, None, EvictionPolicy::Any).is_empty());
            lru.unpin(h1);
            lru.unpin(h2);
        }
        assert_eq!(store.local_bytes(), 8192);

        // Performing a read_slice (local hit) must reclaim deferred over-cap blobs upon unpin.
        let file = FileInBlob {
            blob: h2,
            encoding: BlobEncoding::Raw,
            blob_offset: 0,
            size: 4096,
        };
        let got = store.read_slice(file, 0, 64).await.unwrap();
        assert_eq!(got, &b2[..64]);
        assert!(
            store.local_bytes() <= 4096,
            "cache remained over cap ({} > 4096) after read burst drained",
            store.local_bytes()
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_store_bytes_for_same_blob_never_races_on_temp_file() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(
            BlobStore::new(
                tmp.path().join("cache"),
                64 * 1024 * 1024,
                None,
                &HttpAuth::default(),
            )
            .unwrap(),
        );

        for i in 0..20u8 {
            let payload = vec![i.wrapping_add(1); 64 * 1024];
            let expected_hash = BlobHash(*blake3::hash(&payload).as_bytes());
            let mut handles = Vec::new();
            for _ in 0..16 {
                let s = store.clone();
                let data = payload.clone();
                handles.push(tokio::spawn(async move { s.store_bytes(data).await }));
            }
            for h in handles {
                let hash = h
                    .await
                    .unwrap()
                    .expect("concurrent store_bytes for identical content must not fail");
                assert_eq!(hash, expected_hash);
            }
            let on_disk = std::fs::read(store.path_for(&expected_hash)).unwrap();
            assert_eq!(on_disk, payload);
        }
    }
}
