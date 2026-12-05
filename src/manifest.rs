use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use walkdir::WalkDir;

const MAGIC: &[u8; 8] = b"CCFS0001";

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct BlobHash(pub [u8; 32]);

impl BlobHash {
    pub fn to_hex(&self) -> String {
        let mut s = String::with_capacity(64);
        for b in self.0 {
            use std::fmt::Write as _;
            let _ = write!(&mut s, "{b:02x}");
        }
        s
    }

    pub fn from_hex(s: &str) -> Result<Self> {
        if s.len() != 64 {
            bail!("invalid blob hash length: {}", s.len());
        }
        let mut out = [0u8; 32];
        for i in 0..32 {
            out[i] = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16)
                .with_context(|| format!("invalid hex in hash {s}"))?;
        }
        Ok(Self(out))
    }
}

impl std::fmt::Debug for BlobHash {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "BlobHash({})", &self.to_hex()[..12])
    }
}

#[derive(Clone, Debug)]
pub enum EntryKind {
    Dir,
    File { hash: BlobHash, size: u64 },
    Symlink { target: Vec<u8> },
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
    pub unique_bytes_in_tree: u64,
    pub new_blobs_written: u64,
    pub new_bytes_written: u64,
    pub manifest_bytes: u64,
}

pub fn blob_path(store_dir: &Path, hash: &BlobHash) -> PathBuf {
    let hex = hash.to_hex();
    store_dir.join(&hex[0..2]).join(&hex[2..4]).join(&hex)
}

pub fn ingest_dir(
    source_dir: &Path,
    blob_store_dir: &Path,
    manifest_out: &Path,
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

    // Root directory always has id 1, parent_id 1.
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
        unique_bytes_in_tree: 0,
        new_blobs_written: 0,
        new_bytes_written: 0,
        manifest_bytes: 0,
    };

    let mut seen_blobs: HashSet<BlobHash> = HashSet::new();
    let mut buf = vec![0u8; 256 * 1024];

    for entry in WalkDir::new(source_dir).follow_links(false).min_depth(1) {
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
            let hash = hash_file(path, &mut buf)?;
            report.file_count += 1;
            report.logical_bytes += size;

            if seen_blobs.insert(hash) {
                report.unique_blobs_in_tree += 1;
                report.unique_bytes_in_tree += size;
                let dest = blob_path(blob_store_dir, &hash);
                if !dest.exists() {
                    if let Some(p) = dest.parent() {
                        fs::create_dir_all(p)?;
                    }
                    let tmp = dest.with_extension("tmp");
                    fs::copy(path, &tmp)?;
                    fs::rename(&tmp, &dest)?;
                    report.new_blobs_written += 1;
                    report.new_bytes_written += size;
                }
            }
            EntryKind::File { hash, size }
        } else {
            // Skip sockets, fifos, device nodes.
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

    let manifest = Manifest { entries };
    manifest.write_to_file(manifest_out)?;
    report.manifest_bytes = fs::metadata(manifest_out)?.len();
    Ok(report)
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
        let tmp = path.with_extension("tmp");
        let file = File::create(&tmp)?;
        let mut w = BufWriter::new(file);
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
                EntryKind::File { hash, size } => {
                    w.write_all(&[1u8])?;
                    w.write_all(&hash.0)?;
                    w.write_all(&size.to_le_bytes())?;
                }
                EntryKind::Symlink { target } => {
                    w.write_all(&[2u8])?;
                    w.write_all(&(target.len() as u32).to_le_bytes())?;
                    w.write_all(target)?;
                }
            }
        }
        w.flush()?;
        drop(w);
        fs::rename(&tmp, path)?;
        Ok(())
    }

    pub fn read_from_file(path: &Path) -> Result<Self> {
        let file = File::open(path).with_context(|| format!("open manifest {}", path.display()))?;
        let mut r = BufReader::new(file);
        let mut magic = [0u8; 8];
        r.read_exact(&mut magic)?;
        if &magic != MAGIC {
            bail!("bad manifest magic");
        }
        let count = read_u64(&mut r)? as usize;
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            let id = read_u64(&mut r)?;
            let parent_id = read_u64(&mut r)?;
            let mode = read_u32(&mut r)?;
            let mtime_secs = read_u32(&mut r)?;
            let mtime_nanos = read_u32(&mut r)?;
            let name_len = read_u32(&mut r)? as usize;
            let mut name = vec![0u8; name_len];
            r.read_exact(&mut name)?;
            let mut tag = [0u8; 1];
            r.read_exact(&mut tag)?;
            let kind = match tag[0] {
                0 => EntryKind::Dir,
                1 => {
                    let mut hash = [0u8; 32];
                    r.read_exact(&mut hash)?;
                    let size = read_u64(&mut r)?;
                    EntryKind::File {
                        hash: BlobHash(hash),
                        size,
                    }
                }
                2 => {
                    let len = read_u32(&mut r)? as usize;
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
