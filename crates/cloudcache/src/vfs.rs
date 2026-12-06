use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::os::unix::fs::FileExt;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use async_trait::async_trait;
use nfsserve::nfs::{
    fattr3, fileid3, filename3, ftype3, nfspath3, nfsstat3, nfstime3, sattr3, set_mode3, set_mtime,
    set_size3, specdata3,
};
use nfsserve::vfs::{DirEntry, NFSFileSystem, ReadDirResult, VFSCapabilities};
use parking_lot::{Mutex, RwLock};

use crate::blob_store::{BlobStore, FileInBlob, read_exact_slice, read_file_range};
use crate::manifest::{BlobEncoding, BlobHash, EntryKind, Manifest, ManifestEntry};

#[derive(Default)]
pub struct FsStats {
    pub lookups: AtomicU64,
    pub getattrs: AtomicU64,
    pub readdirs: AtomicU64,
    pub readlinks: AtomicU64,
    pub reads: AtomicU64,
    pub writes: AtomicU64,
    pub total_files_in_tree: AtomicU64,
    pub logical_tree_bytes: AtomicU64,
    pub unique_files_read: Mutex<HashSet<u64>>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct FsStatsSnapshot {
    pub lookups: u64,
    pub getattrs: u64,
    pub readdirs: u64,
    pub readlinks: u64,
    pub reads: u64,
    pub writes: u64,
    pub total_files_in_tree: u64,
    pub unique_files_read: usize,
    pub logical_tree_bytes: u64,
}

impl FsStats {
    pub fn snapshot(&self) -> FsStatsSnapshot {
        FsStatsSnapshot {
            lookups: self.lookups.load(Ordering::Relaxed),
            getattrs: self.getattrs.load(Ordering::Relaxed),
            readdirs: self.readdirs.load(Ordering::Relaxed),
            readlinks: self.readlinks.load(Ordering::Relaxed),
            reads: self.reads.load(Ordering::Relaxed),
            writes: self.writes.load(Ordering::Relaxed),
            total_files_in_tree: self.total_files_in_tree.load(Ordering::Relaxed),
            unique_files_read: self.unique_files_read.lock().len(),
            logical_tree_bytes: self.logical_tree_bytes.load(Ordering::Relaxed),
        }
    }
}

#[derive(Clone)]
enum FileBacking {
    Blob {
        blob_hash: BlobHash,
        encoding: BlobEncoding,
        blob_offset: u64,
        size: u64,
    },
    Dirty {
        path: PathBuf,
        size: u64,
    },
}

enum InodeKind {
    Dir { children: HashMap<Vec<u8>, u64> },
    File(FileBacking),
    Symlink { target: Vec<u8> },
}

struct Inode {
    id: u64,
    parent_id: u64,
    mode: u32,
    mtime: nfstime3,
    kind: InodeKind,
}

struct TreeState {
    inodes: HashMap<u64, Inode>,
    next_id: u64,
}

#[derive(Clone)]
pub struct CloudCacheFs {
    tree: Arc<RwLock<TreeState>>,
    blobs: Arc<BlobStore>,
    dirty_dir: PathBuf,
    cow_seq: Arc<AtomicU64>,
    uid: u32,
    gid: u32,
    pub stats: Arc<FsStats>,
}

impl CloudCacheFs {
    pub fn from_manifest(
        manifest: Manifest,
        blobs: Arc<BlobStore>,
        dirty_dir: PathBuf,
    ) -> Result<Self> {
        fs::create_dir_all(&dirty_dir)?;
        let mut inodes: HashMap<u64, Inode> = HashMap::with_capacity(manifest.entries.len());
        let mut max_id = 1u64;
        let mut file_count = 0u64;
        let mut logical_bytes = 0u64;

        for e in &manifest.entries {
            max_id = max_id.max(e.id);
            let kind = match &e.kind {
                EntryKind::Dir => InodeKind::Dir {
                    children: HashMap::new(),
                },
                EntryKind::File {
                    blob_hash,
                    encoding,
                    blob_offset,
                    size,
                } => {
                    file_count += 1;
                    logical_bytes += *size;
                    InodeKind::File(FileBacking::Blob {
                        blob_hash: *blob_hash,
                        encoding: *encoding,
                        blob_offset: *blob_offset,
                        size: *size,
                    })
                }
                EntryKind::Symlink { target } => InodeKind::Symlink {
                    target: target.clone(),
                },
            };
            inodes.insert(
                e.id,
                Inode {
                    id: e.id,
                    parent_id: e.parent_id,
                    mode: e.mode,
                    mtime: nfstime3 {
                        seconds: e.mtime_secs,
                        nseconds: e.mtime_nanos,
                    },
                    kind,
                },
            );
        }

        for e in &manifest.entries {
            if e.id == 1 {
                continue;
            }
            if let Some(parent) = inodes.get_mut(&e.parent_id)
                && let InodeKind::Dir { children } = &mut parent.kind
            {
                children.insert(e.name.clone(), e.id);
            }
        }

        let (uid, gid) = current_uid_gid();
        let stats = FsStats::default();
        stats
            .total_files_in_tree
            .store(file_count, Ordering::Relaxed);
        stats
            .logical_tree_bytes
            .store(logical_bytes, Ordering::Relaxed);

        Ok(Self {
            tree: Arc::new(RwLock::new(TreeState {
                inodes,
                next_id: max_id + 1,
            })),
            blobs,
            dirty_dir,
            cow_seq: Arc::new(AtomicU64::new(1)),
            uid,
            gid,
            stats: Arc::new(stats),
        })
    }

    pub async fn commit_to_manifest(&self) -> Result<Manifest> {
        let dirty_files: Vec<(u64, PathBuf)> = {
            let tree = self.tree.read();
            tree.inodes
                .values()
                .filter_map(|inode| match &inode.kind {
                    InodeKind::File(FileBacking::Dirty { path, .. }) => {
                        Some((inode.id, path.clone()))
                    }
                    _ => None,
                })
                .collect()
        };

        let mut committed: HashMap<u64, (BlobHash, u64)> = HashMap::new();
        for (id, path) in dirty_files {
            let bytes = tokio::fs::read(&path).await?;
            let size = bytes.len() as u64;
            let hash = self.blobs.store_bytes(bytes).await?;
            committed.insert(id, (hash, size));
        }

        let tree = self.tree.read();
        let mut entries = Vec::with_capacity(tree.inodes.len());
        let mut stack = vec![(1u64, 1u64, Vec::new())];
        while let Some((id, parent_id, name)) = stack.pop() {
            let Some(inode) = tree.inodes.get(&id) else {
                continue;
            };
            let kind = match &inode.kind {
                InodeKind::Dir { children } => {
                    for (cname, &cid) in children {
                        stack.push((cid, id, cname.clone()));
                    }
                    EntryKind::Dir
                }
                InodeKind::File(FileBacking::Blob {
                    blob_hash,
                    encoding,
                    blob_offset,
                    size,
                }) => EntryKind::File {
                    blob_hash: *blob_hash,
                    encoding: *encoding,
                    blob_offset: *blob_offset,
                    size: *size,
                },
                InodeKind::File(FileBacking::Dirty { .. }) => {
                    let (blob_hash, size) = committed[&id];
                    EntryKind::File {
                        blob_hash,
                        encoding: BlobEncoding::Raw,
                        blob_offset: 0,
                        size,
                    }
                }
                InodeKind::Symlink { target } => InodeKind::Symlink {
                    target: target.clone(),
                }
                .into_entry_kind(),
            };
            entries.push(ManifestEntry {
                id,
                parent_id,
                name,
                mode: inode.mode,
                mtime_secs: inode.mtime.seconds,
                mtime_nanos: inode.mtime.nseconds,
                kind,
            });
        }
        Ok(Manifest { entries })
    }

    fn inode_attr(&self, inode: &Inode) -> fattr3 {
        let (ftype, size, nlink) = match &inode.kind {
            InodeKind::Dir { children } => (ftype3::NF3DIR, 4096, 2 + children.len() as u32),
            InodeKind::File(FileBacking::Blob { size, .. }) => (ftype3::NF3REG, *size, 1),
            InodeKind::File(FileBacking::Dirty { size, .. }) => (ftype3::NF3REG, *size, 1),
            InodeKind::Symlink { target } => (ftype3::NF3LNK, target.len() as u64, 1),
        };
        fattr3 {
            ftype,
            mode: inode.mode,
            nlink,
            uid: self.uid,
            gid: self.gid,
            size,
            used: size,
            rdev: specdata3::default(),
            fsid: 1,
            fileid: inode.id,
            atime: inode.mtime,
            mtime: inode.mtime,
            ctime: inode.mtime,
        }
    }

    fn dirty_path(&self, id: u64) -> PathBuf {
        self.dirty_dir.join(format!("{id}"))
    }

    async fn ensure_dirty(&self, id: u64) -> Result<PathBuf, nfsstat3> {
        let existing = {
            let tree = self.tree.read();
            let inode = tree.inodes.get(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            match &inode.kind {
                InodeKind::File(FileBacking::Dirty { path, .. }) => return Ok(path.clone()),
                InodeKind::File(FileBacking::Blob {
                    blob_hash,
                    encoding,
                    blob_offset,
                    size,
                }) => (*blob_hash, *encoding, *blob_offset, *size),
                _ => return Err(nfsstat3::NFS3ERR_ISDIR),
            }
        };

        let (blob_hash, encoding, blob_offset, size) = existing;
        // Stage copy-on-write materialization into a unique temp file so concurrent writes
        // racing on the same clean inode can never overwrite a winner's dirty file.
        let seq = self.cow_seq.fetch_add(1, Ordering::Relaxed);
        let tmp = self.dirty_dir.join(format!("{id}.cow.{seq}"));
        if size == 0 {
            tokio::fs::write(&tmp, &[])
                .await
                .map_err(|_| nfsstat3::NFS3ERR_IO)?;
        } else {
            let src = self
                .blobs
                .ensure_local(blob_hash, encoding)
                .await
                .map_err(|_| nfsstat3::NFS3ERR_IO)?;
            if blob_offset == 0
                && tokio::fs::metadata(&src)
                    .await
                    .map(|m| m.len())
                    .unwrap_or(0)
                    == size
            {
                tokio::fs::copy(&src, &tmp)
                    .await
                    .map_err(|_| nfsstat3::NFS3ERR_IO)?;
            } else {
                let bytes = tokio::task::spawn_blocking(move || {
                    read_exact_slice(&src, blob_offset, size as usize)
                })
                .await
                .map_err(|_| nfsstat3::NFS3ERR_IO)?
                .map_err(|_| nfsstat3::NFS3ERR_IO)?;
                tokio::fs::write(&tmp, &bytes)
                    .await
                    .map_err(|_| nfsstat3::NFS3ERR_IO)?;
            }
        }

        let dst = self.dirty_path(id);
        let outcome = {
            let mut tree = self.tree.write();
            let inode = tree.inodes.get_mut(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            match &inode.kind {
                InodeKind::File(FileBacking::Dirty { path, .. }) => Ok((path.clone(), true)),
                InodeKind::File(FileBacking::Blob { .. }) => {
                    if fs::rename(&tmp, &dst).is_err() {
                        Err(nfsstat3::NFS3ERR_IO)
                    } else {
                        inode.kind = InodeKind::File(FileBacking::Dirty {
                            path: dst.clone(),
                            size,
                        });
                        Ok((dst, false))
                    }
                }
                _ => Err(nfsstat3::NFS3ERR_ISDIR),
            }
        };
        match outcome {
            Ok((winner, discard_tmp)) => {
                if discard_tmp {
                    let _ = tokio::fs::remove_file(&tmp).await;
                }
                Ok(winner)
            }
            Err(err) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                Err(err)
            }
        }
    }
}

impl InodeKind {
    fn into_entry_kind(self) -> EntryKind {
        match self {
            InodeKind::Symlink { target } => EntryKind::Symlink { target },
            _ => unreachable!(),
        }
    }
}

#[async_trait]
impl NFSFileSystem for CloudCacheFs {
    fn capabilities(&self) -> VFSCapabilities {
        VFSCapabilities::ReadWrite
    }

    fn root_dir(&self) -> fileid3 {
        1
    }

    async fn lookup(&self, dirid: fileid3, filename: &filename3) -> Result<fileid3, nfsstat3> {
        self.stats.lookups.fetch_add(1, Ordering::Relaxed);
        let name: &[u8] = filename.as_ref();
        let tree = self.tree.read();
        let dir = tree.inodes.get(&dirid).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        if name == b"." {
            return Ok(dirid);
        }
        if name == b".." {
            return Ok(dir.parent_id);
        }
        match &dir.kind {
            InodeKind::Dir { children } => {
                children.get(name).copied().ok_or(nfsstat3::NFS3ERR_NOENT)
            }
            _ => Err(nfsstat3::NFS3ERR_NOTDIR),
        }
    }

    async fn getattr(&self, id: fileid3) -> Result<fattr3, nfsstat3> {
        self.stats.getattrs.fetch_add(1, Ordering::Relaxed);
        let tree = self.tree.read();
        let inode = tree.inodes.get(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        Ok(self.inode_attr(inode))
    }

    async fn setattr(&self, id: fileid3, setattr: sattr3) -> Result<fattr3, nfsstat3> {
        if let set_size3::size(new_size) = setattr.size {
            let dirty_path = self.ensure_dirty(id).await?;
            tokio::task::spawn_blocking(move || -> std::io::Result<()> {
                let f = OpenOptions::new().write(true).open(&dirty_path)?;
                f.set_len(new_size)
            })
            .await
            .map_err(|_| nfsstat3::NFS3ERR_IO)?
            .map_err(|_| nfsstat3::NFS3ERR_IO)?;

            let mut tree = self.tree.write();
            if let Some(inode) = tree.inodes.get_mut(&id)
                && let InodeKind::File(FileBacking::Dirty { size, .. }) = &mut inode.kind
            {
                *size = new_size;
            }
        }

        let mut tree = self.tree.write();
        let inode = tree.inodes.get_mut(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        if let set_mode3::mode(m) = setattr.mode {
            inode.mode = m & 0o7777;
        }
        match setattr.mtime {
            set_mtime::DONT_CHANGE => {}
            set_mtime::SET_TO_SERVER_TIME => inode.mtime = now_nfstime(),
            set_mtime::SET_TO_CLIENT_TIME(t) => inode.mtime = t,
        }
        Ok(self.inode_attr(inode))
    }

    async fn read(
        &self,
        id: fileid3,
        offset: u64,
        count: u32,
    ) -> Result<(Vec<u8>, bool), nfsstat3> {
        self.stats.reads.fetch_add(1, Ordering::Relaxed);
        self.stats.unique_files_read.lock().insert(id);

        let backing = {
            let tree = self.tree.read();
            let inode = tree.inodes.get(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            match &inode.kind {
                InodeKind::File(b) => b.clone(),
                InodeKind::Dir { .. } => return Err(nfsstat3::NFS3ERR_ISDIR),
                InodeKind::Symlink { .. } => return Err(nfsstat3::NFS3ERR_INVAL),
            }
        };

        match backing {
            FileBacking::Blob {
                blob_hash,
                encoding,
                blob_offset,
                size,
            } => {
                if size == 0 || offset >= size {
                    return Ok((Vec::new(), true));
                }
                let data = self
                    .blobs
                    .read_slice(
                        FileInBlob {
                            blob: blob_hash,
                            encoding,
                            blob_offset,
                            size,
                        },
                        offset,
                        count,
                    )
                    .await
                    .map_err(|e| {
                        eprintln!("read error for blob {blob_hash:?}: {e:#}");
                        nfsstat3::NFS3ERR_IO
                    })?;
                let eof = offset + data.len() as u64 >= size;
                Ok((data, eof))
            }
            FileBacking::Dirty { path, size } => {
                if size == 0 || offset >= size {
                    return Ok((Vec::new(), true));
                }
                let data =
                    tokio::task::spawn_blocking(move || read_file_range(&path, offset, count))
                        .await
                        .map_err(|_| nfsstat3::NFS3ERR_IO)?
                        .map_err(|_| nfsstat3::NFS3ERR_IO)?;
                let eof = offset + data.len() as u64 >= size;
                Ok((data, eof))
            }
        }
    }

    async fn write(&self, id: fileid3, offset: u64, data: &[u8]) -> Result<fattr3, nfsstat3> {
        self.stats.writes.fetch_add(1, Ordering::Relaxed);
        let dirty_path = self.ensure_dirty(id).await?;
        let owned = data.to_vec();
        let end_pos = offset + owned.len() as u64;
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            let f = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .open(&dirty_path)?;
            f.write_all_at(&owned, offset)
        })
        .await
        .map_err(|_| nfsstat3::NFS3ERR_IO)?
        .map_err(|_| nfsstat3::NFS3ERR_IO)?;

        let mut tree = self.tree.write();
        let inode = tree.inodes.get_mut(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        if let InodeKind::File(FileBacking::Dirty { size, .. }) = &mut inode.kind
            && end_pos > *size
        {
            *size = end_pos;
        }
        inode.mtime = now_nfstime();
        Ok(self.inode_attr(inode))
    }

    async fn create(
        &self,
        dirid: fileid3,
        filename: &filename3,
        attr: sattr3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let name = filename.as_ref().to_vec();
        let mode = match attr.mode {
            set_mode3::mode(m) => m & 0o7777,
            set_mode3::Void => 0o644,
        };

        let existing_id = {
            let tree = self.tree.read();
            let dir = tree.inodes.get(&dirid).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            match &dir.kind {
                InodeKind::Dir { children } => children.get(&name).copied(),
                _ => return Err(nfsstat3::NFS3ERR_NOTDIR),
            }
        };

        if let Some(id) = existing_id {
            let dirty_path = self.dirty_path(id);
            tokio::fs::write(&dirty_path, &[])
                .await
                .map_err(|_| nfsstat3::NFS3ERR_IO)?;
            let mut tree = self.tree.write();
            let inode = tree.inodes.get_mut(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            inode.kind = InodeKind::File(FileBacking::Dirty {
                path: dirty_path,
                size: 0,
            });
            inode.mtime = now_nfstime();
            return Ok((id, self.inode_attr(inode)));
        }

        let (id, dirty_path) = {
            let mut tree = self.tree.write();
            let id = tree.next_id;
            tree.next_id += 1;
            let dirty_path = self.dirty_path(id);
            let now = now_nfstime();
            tree.inodes.insert(
                id,
                Inode {
                    id,
                    parent_id: dirid,
                    mode,
                    mtime: now,
                    kind: InodeKind::File(FileBacking::Dirty {
                        path: dirty_path.clone(),
                        size: 0,
                    }),
                },
            );
            let dir = tree.inodes.get_mut(&dirid).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            if let InodeKind::Dir { children } = &mut dir.kind {
                children.insert(name, id);
                dir.mtime = now;
            }
            (id, dirty_path)
        };

        tokio::fs::write(&dirty_path, &[])
            .await
            .map_err(|_| nfsstat3::NFS3ERR_IO)?;

        let tree = self.tree.read();
        let inode = tree.inodes.get(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        Ok((id, self.inode_attr(inode)))
    }

    async fn create_exclusive(
        &self,
        dirid: fileid3,
        filename: &filename3,
    ) -> Result<fileid3, nfsstat3> {
        let name = filename.as_ref().to_vec();
        {
            let tree = self.tree.read();
            let dir = tree.inodes.get(&dirid).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            match &dir.kind {
                InodeKind::Dir { children } => {
                    if children.contains_key(&name) {
                        return Err(nfsstat3::NFS3ERR_EXIST);
                    }
                }
                _ => return Err(nfsstat3::NFS3ERR_NOTDIR),
            }
        }
        let (id, _) = self.create(dirid, filename, sattr3::default()).await?;
        Ok(id)
    }

    async fn mkdir(
        &self,
        dirid: fileid3,
        dirname: &filename3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let name = dirname.as_ref().to_vec();
        let mut tree = self.tree.write();
        let exists = match tree.inodes.get(&dirid) {
            Some(Inode {
                kind: InodeKind::Dir { children },
                ..
            }) => children.contains_key(&name),
            Some(_) => return Err(nfsstat3::NFS3ERR_NOTDIR),
            None => return Err(nfsstat3::NFS3ERR_NOENT),
        };
        if exists {
            return Err(nfsstat3::NFS3ERR_EXIST);
        }

        let id = tree.next_id;
        tree.next_id += 1;
        let now = now_nfstime();
        tree.inodes.insert(
            id,
            Inode {
                id,
                parent_id: dirid,
                mode: 0o755,
                mtime: now,
                kind: InodeKind::Dir {
                    children: HashMap::new(),
                },
            },
        );
        if let Some(dir) = tree.inodes.get_mut(&dirid)
            && let InodeKind::Dir { children } = &mut dir.kind
        {
            children.insert(name, id);
            dir.mtime = now;
        }
        let attr = self.inode_attr(&tree.inodes[&id]);
        Ok((id, attr))
    }

    async fn remove(&self, dirid: fileid3, filename: &filename3) -> Result<(), nfsstat3> {
        let name = filename.as_ref();
        let dirty_to_unlink = {
            let mut tree = self.tree.write();
            let target_id = match tree.inodes.get(&dirid) {
                Some(Inode {
                    kind: InodeKind::Dir { children },
                    ..
                }) => children.get(name).copied().ok_or(nfsstat3::NFS3ERR_NOENT)?,
                Some(_) => return Err(nfsstat3::NFS3ERR_NOTDIR),
                None => return Err(nfsstat3::NFS3ERR_NOENT),
            };

            if let Some(Inode {
                kind: InodeKind::Dir { children },
                ..
            }) = tree.inodes.get(&target_id)
                && !children.is_empty()
            {
                return Err(nfsstat3::NFS3ERR_NOTEMPTY);
            }

            if let Some(dir) = tree.inodes.get_mut(&dirid)
                && let InodeKind::Dir { children } = &mut dir.kind
            {
                children.remove(name);
                dir.mtime = now_nfstime();
            }

            match tree.inodes.remove(&target_id) {
                Some(Inode {
                    kind: InodeKind::File(FileBacking::Dirty { path, .. }),
                    ..
                }) => Some(path),
                _ => None,
            }
        };

        if let Some(p) = dirty_to_unlink {
            let _ = tokio::fs::remove_file(&p).await;
        }
        Ok(())
    }

    async fn rename(
        &self,
        from_dirid: fileid3,
        from_filename: &filename3,
        to_dirid: fileid3,
        to_filename: &filename3,
    ) -> Result<(), nfsstat3> {
        let from_name = from_filename.as_ref();
        let to_name = to_filename.as_ref().to_vec();
        let replaced_dirty = {
            let mut tree = self.tree.write();
            let moved_id = match tree.inodes.get_mut(&from_dirid) {
                Some(Inode {
                    kind: InodeKind::Dir { children },
                    mtime,
                    ..
                }) => {
                    *mtime = now_nfstime();
                    children.remove(from_name).ok_or(nfsstat3::NFS3ERR_NOENT)?
                }
                Some(_) => return Err(nfsstat3::NFS3ERR_NOTDIR),
                None => return Err(nfsstat3::NFS3ERR_NOENT),
            };

            let replaced_id = match tree.inodes.get_mut(&to_dirid) {
                Some(Inode {
                    kind: InodeKind::Dir { children },
                    mtime,
                    ..
                }) => {
                    *mtime = now_nfstime();
                    children.insert(to_name, moved_id)
                }
                Some(_) => return Err(nfsstat3::NFS3ERR_NOTDIR),
                None => return Err(nfsstat3::NFS3ERR_NOENT),
            };

            if let Some(moved) = tree.inodes.get_mut(&moved_id) {
                moved.parent_id = to_dirid;
            }

            if let Some(old_id) = replaced_id
                && old_id != moved_id
            {
                match tree.inodes.remove(&old_id) {
                    Some(Inode {
                        kind: InodeKind::File(FileBacking::Dirty { path, .. }),
                        ..
                    }) => Some(path),
                    _ => None,
                }
            } else {
                None
            }
        };

        if let Some(p) = replaced_dirty {
            let _ = tokio::fs::remove_file(&p).await;
        }
        Ok(())
    }

    async fn readdir(
        &self,
        dirid: fileid3,
        start_after: fileid3,
        max_entries: usize,
    ) -> Result<ReadDirResult, nfsstat3> {
        self.stats.readdirs.fetch_add(1, Ordering::Relaxed);
        let tree = self.tree.read();
        let dir = tree.inodes.get(&dirid).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        let InodeKind::Dir { children } = &dir.kind else {
            return Err(nfsstat3::NFS3ERR_NOTDIR);
        };

        let mut list: Vec<(u64, &Vec<u8>)> = children
            .iter()
            .filter_map(|(name, &cid)| (cid > start_after).then_some((cid, name)))
            .collect();
        list.sort_unstable_by_key(|&(cid, _)| cid);

        let end = list.len() <= max_entries;
        let entries = list
            .into_iter()
            .take(max_entries)
            .filter_map(|(cid, name)| {
                let inode = tree.inodes.get(&cid)?;
                Some(DirEntry {
                    fileid: cid,
                    name: name.as_slice().into(),
                    attr: self.inode_attr(inode),
                })
            })
            .collect();

        Ok(ReadDirResult { entries, end })
    }

    async fn symlink(
        &self,
        dirid: fileid3,
        linkname: &filename3,
        symlink: &nfspath3,
        attr: &sattr3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let name = linkname.as_ref().to_vec();
        let target = symlink.as_ref().to_vec();
        let mode = match attr.mode {
            set_mode3::mode(m) => m & 0o7777,
            set_mode3::Void => 0o777,
        };
        let mut tree = self.tree.write();
        let id = tree.next_id;
        tree.next_id += 1;
        let now = now_nfstime();
        tree.inodes.insert(
            id,
            Inode {
                id,
                parent_id: dirid,
                mode,
                mtime: now,
                kind: InodeKind::Symlink { target },
            },
        );
        match tree.inodes.get_mut(&dirid) {
            Some(Inode {
                kind: InodeKind::Dir { children },
                mtime,
                ..
            }) => {
                children.insert(name, id);
                *mtime = now;
            }
            Some(_) => return Err(nfsstat3::NFS3ERR_NOTDIR),
            None => return Err(nfsstat3::NFS3ERR_NOENT),
        }
        let fattr = self.inode_attr(&tree.inodes[&id]);
        Ok((id, fattr))
    }

    async fn readlink(&self, id: fileid3) -> Result<nfspath3, nfsstat3> {
        self.stats.readlinks.fetch_add(1, Ordering::Relaxed);
        let tree = self.tree.read();
        let inode = tree.inodes.get(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        match &inode.kind {
            InodeKind::Symlink { target } => Ok(target.as_slice().into()),
            _ => Err(nfsstat3::NFS3ERR_INVAL),
        }
    }
}

fn now_nfstime() -> nfstime3 {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    nfstime3 {
        seconds: dur.as_secs() as u32,
        nseconds: dur.subsec_nanos(),
    }
}

fn current_uid_gid() -> (u32, u32) {
    use std::os::unix::fs::MetadataExt;
    if let Ok(home) = std::env::var("HOME")
        && let Ok(meta) = fs::metadata(home)
    {
        return (meta.uid(), meta.gid());
    }
    (501, 20)
}
