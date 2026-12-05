use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result, bail};
use parking_lot::Mutex;
use tokio::sync::Mutex as AsyncMutex;
use walkdir::WalkDir;

use crate::manifest::{BlobEncoding, BlobHash, blob_path};

#[derive(Default)]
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

struct LruState {
    entries: HashMap<BlobHash, (u64, u64)>, // hash -> (size, gen)
    queue: VecDeque<(BlobHash, u64)>,       // (hash, gen)
    pinned: HashMap<BlobHash, u32>,         // active-read pin refcounts
    confirmed_in_r2: HashSet<BlobHash>,     // blobs durable in R2 (eligible for eviction)
    next_gen: u64,
    total_bytes: u64,
}

impl LruState {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            queue: VecDeque::new(),
            pinned: HashMap::new(),
            confirmed_in_r2: HashSet::new(),
            next_gen: 1,
            total_bytes: 0,
        }
    }

    fn touch(&mut self, hash: &BlobHash) -> bool {
        if let Some((_size, gen_slot)) = self.entries.get_mut(hash) {
            let g = self.next_gen;
            self.next_gen += 1;
            *gen_slot = g;
            self.queue.push_back((*hash, g));
            true
        } else {
            false
        }
    }

    fn insert(&mut self, hash: BlobHash, size: u64, durable_in_r2: bool) {
        let g = self.next_gen;
        self.next_gen += 1;
        if let Some((old_size, _)) = self.entries.insert(hash, (size, g)) {
            self.total_bytes = self.total_bytes.saturating_sub(old_size);
        }
        self.total_bytes += size;
        if durable_in_r2 {
            self.confirmed_in_r2.insert(hash);
        }
        self.queue.push_back((hash, g));
    }

    fn mark_confirmed_in_r2(&mut self, hash: BlobHash) {
        self.confirmed_in_r2.insert(hash);
    }

    fn pin(&mut self, hash: BlobHash) {
        *self.pinned.entry(hash).or_insert(0) += 1;
    }

    fn unpin(&mut self, hash: BlobHash) {
        if let Some(count) = self.pinned.get_mut(&hash) {
            if *count <= 1 {
                self.pinned.remove(&hash);
            } else {
                *count -= 1;
            }
        }
    }

    fn evict_over(
        &mut self,
        max_bytes: u64,
        protect: Option<BlobHash>,
        require_r2: bool,
    ) -> Vec<(BlobHash, u64)> {
        let mut evicted = Vec::new();
        let mut deferred = Vec::new();
        while self.total_bytes > max_bytes {
            let Some((hash, g)) = self.queue.pop_front() else {
                break;
            };
            let Some(&(size, cur_gen)) = self.entries.get(&hash) else {
                continue;
            };
            if cur_gen != g {
                continue;
            }
            // Never evict a protected blob, a pinned active-read blob, or an unconfirmed local write.
            if Some(hash) == protect
                || self.pinned.contains_key(&hash)
                || (require_r2 && !self.confirmed_in_r2.contains(&hash))
            {
                deferred.push((hash, g));
                continue;
            }
            self.entries.remove(&hash);
            self.total_bytes = self.total_bytes.saturating_sub(size);
            evicted.push((hash, size));
        }
        for item in deferred {
            self.queue.push_front(item);
        }
        evicted
    }
}

pub struct BlobStore {
    cache_dir: PathBuf,
    max_bytes: u64,
    remote_url: Option<String>,
    http: reqwest::Client,
    lru: Mutex<LruState>,
    inflight: Mutex<HashMap<BlobHash, Arc<AsyncMutex<()>>>>,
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
                lru.insert(hash, meta.len(), true);
            }
        }
        let http = build_http_client(64, auth)?;
        Ok(Self {
            cache_dir,
            max_bytes,
            remote_url: remote_url.map(|u| u.trim_end_matches('/').to_owned()),
            http,
            lru: Mutex::new(lru),
            inflight: Mutex::new(HashMap::new()),
            stats: CacheStats::default(),
        })
    }

    pub fn local_bytes(&self) -> u64 {
        self.lru.lock().total_bytes
    }

    pub fn local_blob_count(&self) -> usize {
        self.lru.lock().entries.len()
    }

    pub fn path_for(&self, hash: &BlobHash) -> PathBuf {
        blob_path(&self.cache_dir, hash)
    }

    pub async fn ensure_local(&self, hash: BlobHash, encoding: BlobEncoding) -> Result<PathBuf> {
        let local_path = self.path_for(&hash);
        if self.lru.lock().touch(&hash) && local_path.exists() {
            self.stats.local_hits.fetch_add(1, Ordering::Relaxed);
            return Ok(local_path);
        }

        // Singleflight per blob/pack hash so concurrent NFS reads don't stampede remote.
        let lock = {
            let mut map = self.inflight.lock();
            map.entry(hash)
                .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                .clone()
        };
        let _guard = lock.lock().await;

        if self.lru.lock().touch(&hash) && local_path.exists() {
            self.stats.local_hits.fetch_add(1, Ordering::Relaxed);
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
            None => return Err(last_err.unwrap()).with_context(|| format!("GET {url}")),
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
            BlobEncoding::Zstd => tokio::task::spawn_blocking(move || {
                zstd::stream::decode_all(&wire_bytes[..]).context("zstd decode blob")
            })
            .await??,
        };
        let local_size = local_bytes.len() as u64;
        self.write_local_blob(&local_path, &local_bytes).await?;

        self.stats.remote_fetches.fetch_add(1, Ordering::Relaxed);
        self.stats.remote_bytes.fetch_add(wire_size, Ordering::Relaxed);

        let to_remove = {
            let mut lru = self.lru.lock();
            lru.insert(hash, local_size, true);
            lru.evict_over(self.max_bytes, Some(hash), self.remote_url.is_some())
        };
        self.remove_evicted(to_remove).await;

        {
            let mut map = self.inflight.lock();
            if let Some(arc) = map.get(&hash)
                && Arc::strong_count(arc) == 2
            {
                map.remove(&hash);
            }
        }

        Ok(local_path)
    }

    /// Read `[file_offset .. file_offset + count]` from a file stored inside `blob_hash`
    /// at `[blob_offset .. blob_offset + file_size]`, pinning the blob in the local LRU while
    /// the read is in flight (enforcing `specs/lru-eviction-safety.spock`).
    pub async fn read_slice(
        &self,
        blob_hash: BlobHash,
        encoding: BlobEncoding,
        blob_offset: u64,
        file_size: u64,
        file_offset: u64,
        count: u32,
    ) -> Result<Vec<u8>> {
        if file_offset >= file_size {
            return Ok(Vec::new());
        }
        let path = self.ensure_local_pinned(blob_hash, encoding).await?;
        struct UnpinGuard<'a> {
            lru: &'a Mutex<LruState>,
            hash: BlobHash,
        }
        impl Drop for UnpinGuard<'_> {
            fn drop(&mut self) {
                self.lru.lock().unpin(self.hash);
            }
        }
        let _guard = UnpinGuard {
            lru: &self.lru,
            hash: blob_hash,
        };
        let to_read = (file_size - file_offset).min(count as u64) as usize;
        let abs_offset = blob_offset + file_offset;
        tokio::task::spawn_blocking(move || read_exact_slice(&path, abs_offset, to_read)).await?
    }

    async fn ensure_local_pinned(&self, hash: BlobHash, encoding: BlobEncoding) -> Result<PathBuf> {
        let local_path = self.path_for(&hash);
        {
            let mut lru = self.lru.lock();
            if lru.touch(&hash) && local_path.exists() {
                lru.pin(hash);
                self.stats.local_hits.fetch_add(1, Ordering::Relaxed);
                return Ok(local_path);
            }
        }
        loop {
            let path = self.ensure_local(hash, encoding).await?;
            let mut lru = self.lru.lock();
            if lru.touch(&hash) && path.exists() {
                lru.pin(hash);
                return Ok(path);
            }
        }
    }

    pub async fn store_bytes(self: &Arc<Self>, bytes: Vec<u8>) -> Result<BlobHash> {
        let hash = BlobHash(*blake3::hash(&bytes).as_bytes());
        let size = bytes.len() as u64;
        let local_path = self.path_for(&hash);
        if !local_path.exists() {
            self.write_local_blob(&local_path, &bytes).await?;
        }
        let has_remote = self.remote_url.is_some();
        let to_remove = {
            let mut lru = self.lru.lock();
            lru.insert(hash, size, !has_remote);
            lru.evict_over(self.max_bytes, Some(hash), has_remote)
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
                        let mut lru = this.lru.lock();
                        lru.mark_confirmed_in_r2(hash);
                        lru.evict_over(this.max_bytes, None, true)
                    };
                    this.remove_evicted(to_remove).await;
                }
            });
        }
        Ok(hash)
    }

    async fn remove_evicted(&self, evicted: Vec<(BlobHash, u64)>) {
        for (ev_hash, ev_size) in evicted {
            let p = self.path_for(&ev_hash);
            let _ = tokio::fs::remove_file(&p).await;
            self.stats.evictions.fetch_add(1, Ordering::Relaxed);
            self.stats
                .evicted_bytes
                .fetch_add(ev_size, Ordering::Relaxed);
        }
    }

    async fn write_local_blob(&self, path: &Path, bytes: &[u8]) -> Result<()> {
        if let Some(p) = path.parent() {
            tokio::fs::create_dir_all(p).await?;
        }
        let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
        tokio::fs::write(&tmp, bytes).await?;
        tokio::fs::rename(&tmp, path).await?;
        Ok(())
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
