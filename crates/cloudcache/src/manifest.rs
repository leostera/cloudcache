use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
pub use cloudcache_core::BlobHash;
use walkdir::WalkDir;

const MAGIC: &[u8; 8] = b"CCFS0003";
const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];
const ZSTD_LEVEL: i32 = 3;
/// Skip compression on tiny payloads where the zstd frame header adds overhead.
const COMPRESS_MIN_BYTES: usize = 256;

/// Files larger than this stay standalone blobs (so reading a package's package.json
/// never downloads a 130 MiB native binary like workerd).
const PACK_FILE_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// Maximum assembled uncompressed size of a single package pack blob.
const PACK_TARGET_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum BlobEncoding {
    Raw = 0,
    Zstd = 1,
}

impl BlobEncoding {
    fn from_u8(v: u8) -> Result<Self> {
        match v {
            0 => Ok(Self::Raw),
            1 => Ok(Self::Zstd),
            other => bail!("unknown blob encoding tag {other}"),
        }
    }
}

#[derive(Clone, Debug)]
pub enum EntryKind {
    Dir,
    /// File bytes live at `[blob_offset .. blob_offset + size]` inside the (decompressed if Zstd)
    /// content of `b/<blob_hash>`. `blob_hash` is ALWAYS `blake3(wire_bytes)` stored in R2.
    File {
        blob_hash: BlobHash,
        encoding: BlobEncoding,
        blob_offset: u64,
        size: u64,
    },
    Symlink {
        target: Vec<u8>,
    },
}

#[derive(Clone, Debug)]
pub struct ManifestEntry {
    pub id: u64,
    pub parent_id: u64,
    pub name: Vec<u8>,
    pub mode: u32,
    pub mtime_secs: u32,
    pub mtime_nanos: u32,
    pub kind: EntryKind,
}

#[derive(Clone, Debug)]
pub struct Manifest {
    pub entries: Vec<ManifestEntry>,
}

pub struct IngestReport {
    pub dir_count: u64,
    pub file_count: u64,
    pub symlink_count: u64,
    pub logical_bytes: u64,
    pub unique_blobs_in_tree: u64,
    pub unique_raw_bytes_in_tree: u64,
    pub unique_bytes_in_tree: u64,
    pub pack_count: u64,
    pub standalone_count: u64,
    pub compressed_blobs: u64,
    pub new_blobs_written: u64,
    pub new_bytes_written: u64,
    pub manifest_bytes: u64,
}

pub fn blob_path(store_dir: &Path, hash: &BlobHash) -> PathBuf {
    let hex = hash.to_hex();
    store_dir.join(&hex[0..2]).join(&hex[2..4]).join(&hex)
}

/// Compress `raw` with zstd when enabled and it shrinks the payload by at least 8%.
fn maybe_compress(raw: &[u8], compress: bool) -> Result<(Vec<u8>, BlobEncoding)> {
    if !compress || raw.len() < COMPRESS_MIN_BYTES {
        return Ok((raw.to_vec(), BlobEncoding::Raw));
    }
    let compressed = zstd::bulk::compress(raw, ZSTD_LEVEL)?;
    if compressed.len() * 100 < raw.len() * 92 {
        Ok((compressed, BlobEncoding::Zstd))
    } else {
        Ok((raw.to_vec(), BlobEncoding::Raw))
    }
}

/// Derive a deterministic package grouping key from a path relative to the tree root.
/// - pnpm: `.pnpm/<pkg@ver>/...` -> `.pnpm/<pkg@ver>`
/// - scoped npm/bun: `@scope/<pkg>/...` -> `@scope/<pkg>`
/// - unscoped npm/bun: `<pkg>/...` -> `<pkg>`
fn package_group_key(rel: &Path) -> String {
    let mut comps = rel.components().filter_map(|c| c.as_os_str().to_str());
    let Some(first) = comps.next() else {
        return String::new();
    };
    if first == ".pnpm" {
        if let Some(second) = comps.next() {
            return format!(".pnpm/{second}");
        }
        return ".pnpm".to_owned();
    }
    if first.starts_with('@') {
        if let Some(second) = comps.next() {
            return format!("{first}/{second}");
        }
        return first.to_owned();
    }
    first.to_owned()
}

struct PendingSmallFile {
    entry_idx: usize,
    rel_path: PathBuf,
    abs_path: PathBuf,
}

/// A directory from outside the source tree, grafted into the manifest at `at` (relative to the
/// tree's root, e.g. `.cloudcache-workspace/packages/app/node_modules`).
#[derive(Clone, Debug)]
pub struct Graft {
    pub at: PathBuf,
    pub source: PathBuf,
}

pub fn ingest_dir(
    source_dir: &Path,
    blob_store_dir: &Path,
    manifest_out: &Path,
    pack_small_files: bool,
    compress: bool,
) -> Result<IngestReport> {
    ingest_dir_with_grafts(
        source_dir,
        &[],
        blob_store_dir,
        manifest_out,
        pack_small_files,
        compress,
    )
}

/// Like [`ingest_dir`], with extra directories grafted into the tree. Intermediate directories of
/// each graft point get the root's metadata. Graft points must be relative, must not already exist
/// in the source tree, and must not repeat.
pub fn ingest_dir_with_grafts(
    source_dir: &Path,
    grafts: &[Graft],
    blob_store_dir: &Path,
    manifest_out: &Path,
    pack_small_files: bool,
    compress: bool,
) -> Result<IngestReport> {
    fs::create_dir_all(blob_store_dir)?;
    if let Some(parent) = manifest_out.parent() {
        fs::create_dir_all(parent)?;
    }

    let root_meta = fs::symlink_metadata(source_dir)
        .with_context(|| format!("stat {}", source_dir.display()))?;
    if !root_meta.is_dir() {
        bail!("source is not a directory: {}", source_dir.display());
    }

    let mut entries = Vec::new();
    let mut path_to_id: HashMap<PathBuf, u64> = HashMap::new();
    let mut next_id: u64 = 1;

    let root_id = next_id;
    next_id += 1;
    path_to_id.insert(source_dir.to_path_buf(), root_id);
    entries.push(ManifestEntry {
        id: root_id,
        parent_id: root_id,
        name: Vec::new(),
        mode: root_meta.permissions().mode() & 0o7777,
        mtime_secs: root_meta.mtime().max(0) as u32,
        mtime_nanos: root_meta.mtime_nsec().max(0) as u32,
        kind: EntryKind::Dir,
    });

    let mut report = IngestReport {
        dir_count: 1,
        file_count: 0,
        symlink_count: 0,
        logical_bytes: 0,
        unique_blobs_in_tree: 0,
        unique_raw_bytes_in_tree: 0,
        unique_bytes_in_tree: 0,
        pack_count: 0,
        standalone_count: 0,
        compressed_blobs: 0,
        new_blobs_written: 0,
        new_bytes_written: 0,
        manifest_bytes: 0,
    };

    let mut seen_blobs: HashSet<BlobHash> = HashSet::new();
    let mut small_groups: BTreeMap<String, Vec<PendingSmallFile>> = BTreeMap::new();
    let mut buf = vec![0u8; 256 * 1024];

    // The source tree first, then each graft, walked with its real root mapped to its graft point.
    let mut roots: Vec<(PathBuf, PathBuf)> = vec![(source_dir.to_path_buf(), PathBuf::new())];
    let mut virtual_dirs: HashMap<PathBuf, u64> = HashMap::new();
    for graft in grafts {
        if graft.at.as_os_str().is_empty()
            || graft
                .at
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            bail!("invalid graft point {}", graft.at.display());
        }
        if fs::symlink_metadata(source_dir.join(&graft.at)).is_ok() {
            bail!(
                "graft point {} already exists in {}",
                graft.at.display(),
                source_dir.display()
            );
        }
        let graft_meta = fs::symlink_metadata(&graft.source)
            .with_context(|| format!("stat {}", graft.source.display()))?;
        if !graft_meta.is_dir() {
            bail!(
                "graft source is not a directory: {}",
                graft.source.display()
            );
        }
        let mut parent_id = root_id;
        let mut at = PathBuf::new();
        let components: Vec<_> = graft.at.components().collect();
        for (i, component) in components.iter().enumerate() {
            at.push(component);
            let is_leaf = i + 1 == components.len();
            if let Some(&id) = virtual_dirs.get(&at) {
                if is_leaf {
                    bail!("graft point {} given twice", graft.at.display());
                }
                parent_id = id;
                continue;
            }
            let meta = if is_leaf { &graft_meta } else { &root_meta };
            let id = next_id;
            next_id += 1;
            entries.push(ManifestEntry {
                id,
                parent_id,
                name: component.as_os_str().as_encoded_bytes().to_vec(),
                mode: meta.permissions().mode() & 0o7777,
                mtime_secs: meta.mtime().max(0) as u32,
                mtime_nanos: meta.mtime_nsec().max(0) as u32,
                kind: EntryKind::Dir,
            });
            report.dir_count += 1;
            virtual_dirs.insert(at.clone(), id);
            parent_id = id;
        }
        path_to_id.insert(graft.source.clone(), parent_id);
        roots.push((graft.source.clone(), graft.at.clone()));
    }

    for (walk_root, graft_at) in &roots {
        for entry in WalkDir::new(walk_root).follow_links(false).min_depth(1) {
            let entry = entry?;
            let path = entry.path();
            let parent = path.parent().context("entry missing parent")?;
            let parent_id = *path_to_id
                .get(parent)
                .with_context(|| format!("parent missing for {}", path.display()))?;
            let meta = fs::symlink_metadata(path)?;
            let file_type = meta.file_type();
            let name = entry.file_name().as_encoded_bytes().to_vec();
            let mode = meta.permissions().mode() & 0o7777;
            let mtime_secs = meta.mtime().max(0) as u32;
            let mtime_nanos = meta.mtime_nsec().max(0) as u32;

            let id = next_id;
            next_id += 1;

            let kind = if file_type.is_dir() {
                path_to_id.insert(path.to_path_buf(), id);
                report.dir_count += 1;
                EntryKind::Dir
            } else if file_type.is_symlink() {
                let target = fs::read_link(path)?;
                report.symlink_count += 1;
                EntryKind::Symlink {
                    target: target.into_os_string().into_encoded_bytes(),
                }
            } else if file_type.is_file() {
                let size = meta.len();
                report.file_count += 1;
                report.logical_bytes += size;

                if size == 0 {
                    EntryKind::File {
                        blob_hash: BlobHash::EMPTY,
                        encoding: BlobEncoding::Raw,
                        blob_offset: 0,
                        size: 0,
                    }
                } else if pack_small_files && size <= PACK_FILE_MAX_BYTES {
                    let rel = graft_at.join(path.strip_prefix(walk_root)?);
                    let group = package_group_key(&rel);
                    let entry_idx = entries.len();
                    small_groups
                        .entry(group)
                        .or_default()
                        .push(PendingSmallFile {
                            entry_idx,
                            rel_path: rel,
                            abs_path: path.to_path_buf(),
                        });
                    // Placeholder patched once its package pack is finalized.
                    EntryKind::File {
                        blob_hash: BlobHash::EMPTY,
                        encoding: BlobEncoding::Raw,
                        blob_offset: 0,
                        size,
                    }
                } else {
                    let (hash, encoding, stored_size) = ingest_standalone_file(
                        path,
                        size,
                        blob_store_dir,
                        compress,
                        &mut buf,
                        &mut seen_blobs,
                        &mut report,
                    )?;
                    let _ = stored_size;
                    EntryKind::File {
                        blob_hash: hash,
                        encoding,
                        blob_offset: 0,
                        size,
                    }
                }
            } else {
                continue;
            };

            entries.push(ManifestEntry {
                id,
                parent_id,
                name,
                mode,
                mtime_secs,
                mtime_nanos,
                kind,
            });
        }
    }

    // Assemble deterministic package-aligned packs.
    for (_group, mut files) in small_groups {
        files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

        let mut pack_bytes: Vec<u8> = Vec::new();
        let mut pack_members: Vec<(usize, u64, u64)> = Vec::new(); // (entry_idx, offset, size)
        let mut in_pack_dedup: HashMap<BlobHash, u64> = HashMap::new();

        let flush_pack = |pack_bytes: &mut Vec<u8>,
                          pack_members: &mut Vec<(usize, u64, u64)>,
                          in_pack_dedup: &mut HashMap<BlobHash, u64>,
                          entries: &mut [ManifestEntry],
                          seen_blobs: &mut HashSet<BlobHash>,
                          report: &mut IngestReport|
         -> Result<()> {
            if pack_members.is_empty() {
                return Ok(());
            }
            let raw_size = pack_bytes.len() as u64;
            let (wire_bytes, encoding) = maybe_compress(pack_bytes, compress)?;
            let pack_hash = BlobHash(*blake3::hash(&wire_bytes).as_bytes());
            let wire_size = wire_bytes.len() as u64;
            if seen_blobs.insert(pack_hash) {
                report.unique_blobs_in_tree += 1;
                report.unique_raw_bytes_in_tree += raw_size;
                report.unique_bytes_in_tree += wire_size;
                report.pack_count += 1;
                if encoding == BlobEncoding::Zstd {
                    report.compressed_blobs += 1;
                }
                let dest = blob_path(blob_store_dir, &pack_hash);
                if !dest.exists() {
                    if let Some(p) = dest.parent() {
                        fs::create_dir_all(p)?;
                    }
                    let tmp = dest.with_extension(format!("tmp.{}", std::process::id()));
                    fs::write(&tmp, &wire_bytes)?;
                    fs::rename(&tmp, &dest)?;
                    report.new_blobs_written += 1;
                    report.new_bytes_written += wire_size;
                }
            }
            for (idx, offset, size) in pack_members.drain(..) {
                entries[idx].kind = EntryKind::File {
                    blob_hash: pack_hash,
                    encoding,
                    blob_offset: offset,
                    size,
                };
            }
            pack_bytes.clear();
            in_pack_dedup.clear();
            Ok(())
        };

        for f in files {
            let data =
                fs::read(&f.abs_path).with_context(|| format!("read {}", f.abs_path.display()))?;
            let actual_size = data.len() as u64;
            if !pack_bytes.is_empty() && pack_bytes.len() + data.len() > PACK_TARGET_BYTES {
                flush_pack(
                    &mut pack_bytes,
                    &mut pack_members,
                    &mut in_pack_dedup,
                    &mut entries,
                    &mut seen_blobs,
                    &mut report,
                )?;
            }
            let file_hash = BlobHash(*blake3::hash(&data).as_bytes());
            let offset = if let Some(&existing_off) = in_pack_dedup.get(&file_hash) {
                existing_off
            } else {
                let off = pack_bytes.len() as u64;
                pack_bytes.extend_from_slice(&data);
                in_pack_dedup.insert(file_hash, off);
                off
            };
            pack_members.push((f.entry_idx, offset, actual_size));
        }

        flush_pack(
            &mut pack_bytes,
            &mut pack_members,
            &mut in_pack_dedup,
            &mut entries,
            &mut seen_blobs,
            &mut report,
        )?;
    }

    let manifest = Manifest { entries };
    manifest.write_to_file(manifest_out)?;
    report.manifest_bytes = fs::metadata(manifest_out)?.len();
    Ok(report)
}

fn ingest_standalone_file(
    path: &Path,
    size: u64,
    blob_store_dir: &Path,
    compress: bool,
    buf: &mut [u8],
    seen_blobs: &mut HashSet<BlobHash>,
    report: &mut IngestReport,
) -> Result<(BlobHash, BlobEncoding, u64)> {
    if !compress || (size as usize) < COMPRESS_MIN_BYTES {
        let hash = hash_file(path, buf)?;
        if seen_blobs.insert(hash) {
            report.unique_blobs_in_tree += 1;
            report.unique_raw_bytes_in_tree += size;
            report.unique_bytes_in_tree += size;
            report.standalone_count += 1;
            let dest = blob_path(blob_store_dir, &hash);
            if !dest.exists() {
                if let Some(p) = dest.parent() {
                    fs::create_dir_all(p)?;
                }
                let tmp = dest.with_extension(format!("tmp.{}", std::process::id()));
                fs::copy(path, &tmp)?;
                fs::rename(&tmp, &dest)?;
                report.new_blobs_written += 1;
                report.new_bytes_written += size;
            }
        }
        return Ok((hash, BlobEncoding::Raw, size));
    }

    // Stream-compress to a temp file while hashing the compressed bytes so large binaries
    // (e.g. 130 MiB workerd) don't blow memory and only store zstd if it saves >= 8%.
    let tmp_zst = blob_store_dir.join(format!(
        "zst.tmp.{}.{}",
        std::process::id(),
        report.file_count
    ));
    let mut src =
        BufReader::new(File::open(path).with_context(|| format!("open {}", path.display()))?);
    let (compressed_bytes, hasher) = {
        struct HashingWriter<W: Write> {
            inner: W,
            hasher: blake3::Hasher,
            written: u64,
        }
        impl<W: Write> Write for HashingWriter<W> {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                let n = self.inner.write(buf)?;
                self.hasher.update(&buf[..n]);
                self.written += n as u64;
                Ok(n)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                self.inner.flush()
            }
        }
        let hw = HashingWriter {
            inner: BufWriter::new(File::create(&tmp_zst)?),
            hasher: blake3::Hasher::new(),
            written: 0,
        };
        let mut enc = zstd::Encoder::new(hw, ZSTD_LEVEL)?;
        std::io::copy(&mut src, &mut enc)?;
        let mut hw = enc.finish()?;
        hw.flush()?;
        (hw.written, hw.hasher)
    };

    if compressed_bytes * 100 < size * 92 {
        let hash = BlobHash(*hasher.finalize().as_bytes());
        if seen_blobs.insert(hash) {
            report.unique_blobs_in_tree += 1;
            report.unique_raw_bytes_in_tree += size;
            report.unique_bytes_in_tree += compressed_bytes;
            report.standalone_count += 1;
            report.compressed_blobs += 1;
            let dest = blob_path(blob_store_dir, &hash);
            if !dest.exists() {
                if let Some(p) = dest.parent() {
                    fs::create_dir_all(p)?;
                }
                fs::rename(&tmp_zst, &dest)?;
                report.new_blobs_written += 1;
                report.new_bytes_written += compressed_bytes;
            } else {
                let _ = fs::remove_file(&tmp_zst);
            }
        } else {
            let _ = fs::remove_file(&tmp_zst);
        }
        Ok((hash, BlobEncoding::Zstd, compressed_bytes))
    } else {
        let _ = fs::remove_file(&tmp_zst);
        let hash = hash_file(path, buf)?;
        if seen_blobs.insert(hash) {
            report.unique_blobs_in_tree += 1;
            report.unique_raw_bytes_in_tree += size;
            report.unique_bytes_in_tree += size;
            report.standalone_count += 1;
            let dest = blob_path(blob_store_dir, &hash);
            if !dest.exists() {
                if let Some(p) = dest.parent() {
                    fs::create_dir_all(p)?;
                }
                let tmp = dest.with_extension(format!("tmp.{}", std::process::id()));
                fs::copy(path, &tmp)?;
                fs::rename(&tmp, &dest)?;
                report.new_blobs_written += 1;
                report.new_bytes_written += size;
            }
        }
        Ok((hash, BlobEncoding::Raw, size))
    }
}

fn hash_file(path: &Path, buf: &mut [u8]) -> Result<BlobHash> {
    let mut file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut hasher = blake3::Hasher::new();
    loop {
        let n = file.read(buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(BlobHash(*hasher.finalize().as_bytes()))
}

impl Manifest {
    pub fn empty_root() -> Self {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default();
        Self {
            entries: vec![ManifestEntry {
                id: 1,
                parent_id: 1,
                name: Vec::new(),
                mode: 0o755,
                mtime_secs: now.as_secs() as u32,
                mtime_nanos: now.subsec_nanos(),
                kind: EntryKind::Dir,
            }],
        }
    }

    pub fn write_to_file(&self, path: &Path) -> Result<()> {
        let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
        let file = File::create(&tmp)?;
        let mut enc = zstd::Encoder::new(BufWriter::new(file), ZSTD_LEVEL)?;
        self.write_raw(&mut enc)?;
        let mut inner = enc.finish()?;
        inner.flush()?;
        drop(inner);
        fs::rename(&tmp, path)?;
        Ok(())
    }

    fn write_raw(&self, w: &mut impl Write) -> Result<()> {
        w.write_all(MAGIC)?;
        w.write_all(&(self.entries.len() as u64).to_le_bytes())?;
        for e in &self.entries {
            w.write_all(&e.id.to_le_bytes())?;
            w.write_all(&e.parent_id.to_le_bytes())?;
            w.write_all(&e.mode.to_le_bytes())?;
            w.write_all(&e.mtime_secs.to_le_bytes())?;
            w.write_all(&e.mtime_nanos.to_le_bytes())?;
            w.write_all(&(e.name.len() as u32).to_le_bytes())?;
            w.write_all(&e.name)?;
            match &e.kind {
                EntryKind::Dir => {
                    w.write_all(&[0u8])?;
                }
                EntryKind::File {
                    blob_hash,
                    encoding,
                    blob_offset,
                    size,
                } => {
                    w.write_all(&[1u8])?;
                    w.write_all(&blob_hash.0)?;
                    w.write_all(&[*encoding as u8])?;
                    w.write_all(&blob_offset.to_le_bytes())?;
                    w.write_all(&size.to_le_bytes())?;
                }
                EntryKind::Symlink { target } => {
                    w.write_all(&[2u8])?;
                    w.write_all(&(target.len() as u32).to_le_bytes())?;
                    w.write_all(target)?;
                }
            }
        }
        Ok(())
    }

    pub fn read_from_file(path: &Path) -> Result<Self> {
        let bytes = fs::read(path).with_context(|| format!("open manifest {}", path.display()))?;
        Self::from_bytes(&bytes)
    }

    /// Decodes a manifest as stored on disk or served by the remote (raw or zstd-compressed).
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        if bytes.starts_with(&ZSTD_MAGIC) {
            let mut dec = zstd::Decoder::new(bytes)?;
            Self::read_raw(&mut dec)
        } else {
            Self::read_raw(&mut &bytes[..])
        }
    }

    fn read_raw(r: &mut impl Read) -> Result<Self> {
        let mut magic = [0u8; 8];
        r.read_exact(&mut magic)?;
        if &magic != MAGIC {
            bail!("bad manifest magic (expected CCFS0003)");
        }
        let count = read_u64(r)? as usize;
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            let id = read_u64(r)?;
            let parent_id = read_u64(r)?;
            let mode = read_u32(r)?;
            let mtime_secs = read_u32(r)?;
            let mtime_nanos = read_u32(r)?;
            let name_len = read_u32(r)? as usize;
            let mut name = vec![0u8; name_len];
            r.read_exact(&mut name)?;
            let mut tag = [0u8; 1];
            r.read_exact(&mut tag)?;
            let kind = match tag[0] {
                0 => EntryKind::Dir,
                1 => {
                    let mut hash = [0u8; 32];
                    r.read_exact(&mut hash)?;
                    let mut enc_byte = [0u8; 1];
                    r.read_exact(&mut enc_byte)?;
                    let encoding = BlobEncoding::from_u8(enc_byte[0])?;
                    let blob_offset = read_u64(r)?;
                    let size = read_u64(r)?;
                    EntryKind::File {
                        blob_hash: BlobHash(hash),
                        encoding,
                        blob_offset,
                        size,
                    }
                }
                2 => {
                    let len = read_u32(r)? as usize;
                    let mut target = vec![0u8; len];
                    r.read_exact(&mut target)?;
                    EntryKind::Symlink { target }
                }
                other => bail!("unknown entry tag {other}"),
            };
            entries.push(ManifestEntry {
                id,
                parent_id,
                name,
                mode,
                mtime_secs,
                mtime_nanos,
                kind,
            });
        }
        Ok(Self { entries })
    }
}

fn read_u64(r: &mut impl Read) -> Result<u64> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b)?;
    Ok(u64::from_le_bytes(b))
}

fn read_u32(r: &mut impl Read) -> Result<u32> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b)?;
    Ok(u32::from_le_bytes(b))
}
