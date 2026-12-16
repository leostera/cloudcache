use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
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

use crate::blob_store::{BlobStore, FileInBlob, read_file_range};
use crate::manifest::{BlobEncoding, BlobHash, EntryKind, Manifest, ManifestEntry};

#[derive(Debug, Default)]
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

impl std::fmt::Debug for CloudCacheFs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CloudCacheFs")
            .field("dirty_dir", &self.dirty_dir)
            .field("uid", &self.uid)
            .field("gid", &self.gid)
            .finish_non_exhaustive()
    }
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

        let Owner { uid, gid } = current_owner();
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
        let mut committed: HashMap<u64, (BlobHash, u64)> = HashMap::new();
        loop {
            let pending: Vec<(u64, PathBuf)> = {
                let tree = self.tree.read();
                let missing = uncommitted_dirty(&tree, &committed);
                if missing.is_empty() {
                    return Ok(build_manifest(&tree, &committed));
                }
                missing
            };
            for (id, path) in pending {
                match tokio::fs::read(&path).await {
                    Ok(bytes) => {
                        let size = bytes.len() as u64;
                        let hash = self.blobs.store_bytes(bytes).await?;
                        committed.insert(id, (hash, size));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e.into()),
                }
            }
        }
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
        let file = {
            let tree = self.tree.read();
            let inode = tree.inodes.get(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            match &inode.kind {
                InodeKind::File(FileBacking::Dirty { path, .. }) => return Ok(path.clone()),
                InodeKind::File(FileBacking::Blob {
                    blob_hash,
                    encoding,
                    blob_offset,
                    size,
                }) => FileInBlob {
                    blob: *blob_hash,
                    encoding: *encoding,
                    blob_offset: *blob_offset,
                    size: *size,
                },
                InodeKind::Dir { .. } | InodeKind::Symlink { .. } => {
                    return Err(nfsstat3::NFS3ERR_ISDIR);
                }
            }
        };
        // Stage copy-on-write materialization into a unique temp file so concurrent writes
        // racing on the same clean inode can never overwrite a winner's dirty file.
        let seq = self.cow_seq.fetch_add(1, Ordering::Relaxed);
        let tmp = self.dirty_dir.join(format!("{id}.cow.{seq}"));
        if let Err(err) = self.copy_out(file, &tmp).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(err);
        }
        match self.install_dirty(id, &tmp, file.size) {
            Ok(Installed::Ours(path)) => Ok(path),
            Ok(Installed::Theirs(path)) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                Ok(path)
            }
            Err(err) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                Err(err)
            }
        }
    }

    /// Writes a file's current contents from its blob to `dest`.
    async fn copy_out(&self, file: FileInBlob, dest: &Path) -> Result<(), nfsstat3> {
        self.blobs
            .copy_file_to(file, dest)
            .await
            .map_err(|_| nfsstat3::NFS3ERR_IO)
    }

    /// Makes the copy at `tmp` the inode's dirty file, unless a concurrent write got there first.
    fn install_dirty(&self, id: u64, tmp: &Path, size: u64) -> Result<Installed, nfsstat3> {
        let dst = self.dirty_path(id);
        let mut tree = self.tree.write();
        let inode = tree.inodes.get_mut(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        match &inode.kind {
            InodeKind::File(FileBacking::Dirty { path, .. }) => Ok(Installed::Theirs(path.clone())),
            InodeKind::File(FileBacking::Blob { .. }) => {
                fs::rename(tmp, &dst).map_err(|_| nfsstat3::NFS3ERR_IO)?;
                inode.kind = InodeKind::File(FileBacking::Dirty {
                    path: dst.clone(),
                    size,
                });
                Ok(Installed::Ours(dst))
            }
            InodeKind::Dir { .. } | InodeKind::Symlink { .. } => Err(nfsstat3::NFS3ERR_ISDIR),
        }
    }
}

/// Whose copy became an inode's dirty file.
enum Installed {
    Ours(PathBuf),
    Theirs(PathBuf),
}

impl InodeKind {
    /// The local copy of a file written through the mount, if this is one.
    fn dirty_path(&self) -> Option<&PathBuf> {
        match self {
            InodeKind::File(FileBacking::Dirty { path, .. }) => Some(path),
            InodeKind::File(FileBacking::Blob { .. })
            | InodeKind::Dir { .. }
            | InodeKind::Symlink { .. } => None,
        }
    }

    /// A directory's children, or `NFS3ERR_NOTDIR`.
    fn children(&self) -> Result<&HashMap<Vec<u8>, u64>, nfsstat3> {
        match self {
            InodeKind::Dir { children } => Ok(children),
            InodeKind::File(_) | InodeKind::Symlink { .. } => Err(nfsstat3::NFS3ERR_NOTDIR),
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
        dir.kind
            .children()?
            .get(name)
            .copied()
            .ok_or(nfsstat3::NFS3ERR_NOENT)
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
            let path_for_io = dirty_path.clone();
            tokio::task::spawn_blocking(move || -> std::io::Result<()> {
                let f = OpenOptions::new().write(true).open(&path_for_io)?;
                f.set_len(new_size)
            })
            .await
            .map_err(|_| nfsstat3::NFS3ERR_IO)?
            .map_err(|_| nfsstat3::NFS3ERR_IO)?;

            let mut tree = self.tree.write();
            if let Some(inode) = tree.inodes.get_mut(&id)
                && let InodeKind::File(FileBacking::Dirty { size, .. }) = &mut inode.kind
            {
                *size = fs::metadata(&dirty_path)
                    .map(|m| m.len())
                    .unwrap_or(new_size);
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
                let eof = data.is_empty() || offset + data.len() as u64 >= size;
                Ok((data, eof))
            }
            FileBacking::Dirty { path, .. } => {
                let (data, file_len) =
                    tokio::task::spawn_blocking(move || -> anyhow::Result<(Vec<u8>, u64)> {
                        let file_len = fs::metadata(&path)?.len();
                        if file_len == 0 || offset >= file_len {
                            return Ok((Vec::new(), file_len));
                        }
                        let data = read_file_range(&path, offset, count)?;
                        Ok((data, file_len))
                    })
                    .await
                    .map_err(|_| nfsstat3::NFS3ERR_IO)?
                    .map_err(|_| nfsstat3::NFS3ERR_IO)?;
                let eof = data.is_empty() || offset + data.len() as u64 >= file_len;
                Ok((data, eof))
            }
        }
    }

    async fn write(&self, id: fileid3, offset: u64, data: &[u8]) -> Result<fattr3, nfsstat3> {
        self.stats.writes.fetch_add(1, Ordering::Relaxed);
        let dirty_path = self.ensure_dirty(id).await?;
        let path_for_io = dirty_path.clone();
        let owned = data.to_vec();
        let end_pos = offset + owned.len() as u64;
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            let f = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .open(&path_for_io)?;
            f.write_all_at(&owned, offset)
        })
        .await
        .map_err(|_| nfsstat3::NFS3ERR_IO)?
        .map_err(|_| nfsstat3::NFS3ERR_IO)?;

        let mut tree = self.tree.write();
        let inode = tree.inodes.get_mut(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        if let InodeKind::File(FileBacking::Dirty { size, .. }) = &mut inode.kind {
            *size = fs::metadata(&dirty_path)
                .map(|m| m.len())
                .unwrap_or_else(|_| (*size).max(end_pos));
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
            if let Some(&id) = dir.kind.children()?.get(&name) {
                match tree.inodes.get(&id).map(|n| &n.kind) {
                    Some(InodeKind::Dir { .. }) => return Err(nfsstat3::NFS3ERR_ISDIR),
                    Some(InodeKind::Symlink { .. }) => return Err(nfsstat3::NFS3ERR_EXIST),
                    Some(InodeKind::File(_)) | None => Some(id),
                }
            } else {
                None
            }
        };

        if let Some(id) = existing_id {
            let dirty_path = self.dirty_path(id);
            tokio::fs::write(&dirty_path, &[])
                .await
                .map_err(|_| nfsstat3::NFS3ERR_IO)?;
            let mut tree = self.tree.write();
            let inode = tree.inodes.get_mut(&id).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            if matches!(inode.kind, InodeKind::Dir { .. }) {
                return Err(nfsstat3::NFS3ERR_ISDIR);
            }
            if matches!(inode.kind, InodeKind::Symlink { .. }) {
                return Err(nfsstat3::NFS3ERR_EXIST);
            }
            let actual_size = fs::metadata(&dirty_path).map(|m| m.len()).unwrap_or(0);
            inode.kind = InodeKind::File(FileBacking::Dirty {
                path: dirty_path,
                size: actual_size,
            });
            inode.mtime = now_nfstime();
            return Ok((id, self.inode_attr(inode)));
        }

        // Reserve an inode id and materialize its empty backing file on disk before exposing the
        // entry in `tree`, so concurrent readers/committers never observe a missing dirty file.
        let (id, dirty_path) = {
            let mut tree = self.tree.write();
            let id = tree.next_id;
            tree.next_id += 1;
            (id, self.dirty_path(id))
        };
        tokio::fs::write(&dirty_path, &[])
            .await
            .map_err(|_| nfsstat3::NFS3ERR_IO)?;

        let installed = {
            let mut tree = self.tree.write();
            let dir = tree.inodes.get(&dirid).ok_or(nfsstat3::NFS3ERR_NOENT)?;
            if let Some(&taken) = dir.kind.children()?.get(&name) {
                let inode = tree.inodes.get(&taken).ok_or(nfsstat3::NFS3ERR_NOENT)?;
                match inode.kind {
                    InodeKind::Dir { .. } => Err(nfsstat3::NFS3ERR_ISDIR),
                    InodeKind::Symlink { .. } => Err(nfsstat3::NFS3ERR_EXIST),
                    InodeKind::File(_) => Ok((taken, self.inode_attr(inode), false)),
                }
            } else {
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
                if let Some(dir) = tree.inodes.get_mut(&dirid)
                    && let InodeKind::Dir { children } = &mut dir.kind
                {
                    children.insert(name, id);
                    dir.mtime = now;
                }
                Ok((id, self.inode_attr(&tree.inodes[&id]), true))
            }
        };
        match installed {
            Ok((fid, attr, true)) => Ok((fid, attr)),
            Ok((fid, attr, false)) => {
                let _ = tokio::fs::remove_file(&dirty_path).await;
                Ok((fid, attr))
            }
            Err(err) => {
                let _ = tokio::fs::remove_file(&dirty_path).await;
                Err(err)
            }
        }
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
            if dir.kind.children()?.contains_key(&name) {
                return Err(nfsstat3::NFS3ERR_EXIST);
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

            tree.inodes
                .remove(&target_id)
                .and_then(|inode| inode.kind.dirty_path().cloned())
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
            let moved_id = tree
                .inodes
                .get(&from_dirid)
                .ok_or(nfsstat3::NFS3ERR_NOENT)?
                .kind
                .children()?
                .get(from_name)
                .copied()
                .ok_or(nfsstat3::NFS3ERR_NOENT)?;
            let existing_id = tree
                .inodes
                .get(&to_dirid)
                .ok_or(nfsstat3::NFS3ERR_NOENT)?
                .kind
                .children()?
                .get(&to_name)
                .copied();

            let moved_is_dir = matches!(
                tree.inodes.get(&moved_id).map(|n| &n.kind),
                Some(InodeKind::Dir { .. })
            );
            if moved_is_dir && is_within(&tree, to_dirid, moved_id) {
                return Err(nfsstat3::NFS3ERR_INVAL);
            }
            if let Some(old_id) = existing_id {
                if old_id == moved_id {
                    return Ok(());
                }
                match (tree.inodes.get(&old_id).map(|n| &n.kind), moved_is_dir) {
                    (Some(InodeKind::Dir { children }), true) if !children.is_empty() => {
                        return Err(nfsstat3::NFS3ERR_NOTEMPTY);
                    }
                    (Some(InodeKind::Dir { .. }), false) => return Err(nfsstat3::NFS3ERR_ISDIR),
                    (Some(InodeKind::Dir { .. }), true) => {}
                    (_, true) => return Err(nfsstat3::NFS3ERR_NOTDIR),
                    (_, false) => {}
                }
            }

            let now = now_nfstime();
            if let Some(Inode {
                kind: InodeKind::Dir { children },
                mtime,
                ..
            }) = tree.inodes.get_mut(&from_dirid)
            {
                children.remove(from_name);
                *mtime = now;
            }
            if let Some(Inode {
                kind: InodeKind::Dir { children },
                mtime,
                ..
            }) = tree.inodes.get_mut(&to_dirid)
            {
                children.insert(to_name, moved_id);
                *mtime = now;
            }
            if let Some(moved) = tree.inodes.get_mut(&moved_id) {
                moved.parent_id = to_dirid;
            }
            existing_id.and_then(|old_id| {
                tree.inodes
                    .remove(&old_id)
                    .and_then(|inode| inode.kind.dirty_path().cloned())
            })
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
            InodeKind::Dir { .. } | InodeKind::File(_) => Err(nfsstat3::NFS3ERR_INVAL),
        }
    }
}

/// Dirty inodes reachable from the root that have not yet been stored in `committed`.
fn uncommitted_dirty(
    tree: &TreeState,
    committed: &HashMap<u64, (BlobHash, u64)>,
) -> Vec<(u64, PathBuf)> {
    let mut missing = Vec::new();
    let mut stack = vec![1u64];
    while let Some(id) = stack.pop() {
        let Some(inode) = tree.inodes.get(&id) else {
            continue;
        };
        match &inode.kind {
            InodeKind::Dir { children } => stack.extend(children.values().copied()),
            InodeKind::File(FileBacking::Dirty { path, .. }) => {
                if !committed.contains_key(&id) {
                    missing.push((id, path.clone()));
                }
            }
            InodeKind::File(FileBacking::Blob { .. }) | InodeKind::Symlink { .. } => {}
        }
    }
    missing
}

/// Builds a manifest from `tree`, assuming every reachable dirty inode is in `committed`.
fn build_manifest(tree: &TreeState, committed: &HashMap<u64, (BlobHash, u64)>) -> Manifest {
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
            InodeKind::Symlink { target } => EntryKind::Symlink {
                target: target.clone(),
            },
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
    Manifest { entries }
}

/// True if `id` is `ancestor` or lies below it in `tree`.
fn is_within(tree: &TreeState, mut id: u64, ancestor: u64) -> bool {
    loop {
        if id == ancestor {
            return true;
        }
        match tree.inodes.get(&id) {
            Some(node) if node.parent_id != id && id != 1 => id = node.parent_id,
            Some(_) | None => return false,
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

/// Who owns the files a mount shows: the user running it.
struct Owner {
    uid: u32,
    gid: u32,
}

fn current_owner() -> Owner {
    // SAFETY: getuid and getgid take no arguments, touch no memory, and always succeed.
    let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
    Owner { uid, gid }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use nfsserve::nfs::{filename3, ftype3, nfsstat3, sattr3};
    use nfsserve::vfs::NFSFileSystem;

    use super::CloudCacheFs;
    use crate::blob_store::{BlobStore, HttpAuth};
    use crate::manifest::Manifest;

    fn fname(s: &str) -> filename3 {
        filename3::from(s.as_bytes())
    }

    fn make_fs() -> (tempfile::TempDir, CloudCacheFs) {
        let dir = tempfile::tempdir().unwrap();
        let blobs = Arc::new(
            BlobStore::new(
                dir.path().join("cache"),
                16 * 1024 * 1024,
                None,
                &HttpAuth::default(),
            )
            .unwrap(),
        );
        let fs =
            CloudCacheFs::from_manifest(Manifest::empty_root(), blobs, dir.path().join("dirty"))
                .unwrap();
        (dir, fs)
    }

    #[tokio::test]
    async fn failed_rename_preserves_source_entry() {
        let (_dir, fs) = make_fs();
        let (src_dir, _) = fs.mkdir(1, &fname("src")).await.unwrap();
        let (fid, _) = fs
            .create(src_dir, &fname("keep.txt"), sattr3::default())
            .await
            .unwrap();
        fs.write(fid, 0, b"important").await.unwrap();

        let err = fs
            .rename(src_dir, &fname("keep.txt"), 999_999, &fname("dst.txt"))
            .await
            .unwrap_err();
        assert!(matches!(err, nfsstat3::NFS3ERR_NOENT));
        assert_eq!(
            fs.lookup(src_dir, &fname("keep.txt")).await.unwrap(),
            fid,
            "source file must remain after a failed rename"
        );
    }

    #[tokio::test]
    async fn rename_enforces_nonempty_dir_type_matching_and_no_cycles() {
        let (_dir, fs) = make_fs();
        let (a, _) = fs.mkdir(1, &fname("a")).await.unwrap();
        let (b, _) = fs.mkdir(1, &fname("b")).await.unwrap();
        let (child, _) = fs
            .create(b, &fname("inside.txt"), sattr3::default())
            .await
            .unwrap();
        fs.write(child, 0, b"data").await.unwrap();

        // Replacing a non-empty directory must fail with NFS3ERR_NOTEMPTY.
        let res = fs.rename(1, &fname("a"), 1, &fname("b")).await;
        assert!(
            matches!(res, Err(nfsstat3::NFS3ERR_NOTEMPTY)),
            "expected NFS3ERR_NOTEMPTY, got {res:?}"
        );
        assert_eq!(fs.lookup(b, &fname("inside.txt")).await.unwrap(), child);

        // Moving a directory into its own descendant must fail (no parent cycle).
        let (sub, _) = fs.mkdir(a, &fname("sub")).await.unwrap();
        let cycle = fs.rename(1, &fname("a"), sub, &fname("loop")).await;
        assert!(
            matches!(cycle, Err(nfsstat3::NFS3ERR_INVAL)),
            "expected NFS3ERR_INVAL for directory cycle, got {cycle:?}"
        );
        assert_eq!(fs.lookup(1, &fname("a")).await.unwrap(), a);

        // Replacing a directory with a regular file must fail with NFS3ERR_ISDIR.
        let (f, _) = fs
            .create(1, &fname("file.txt"), sattr3::default())
            .await
            .unwrap();
        let over_dir = fs.rename(1, &fname("file.txt"), 1, &fname("b")).await;
        assert!(
            matches!(over_dir, Err(nfsstat3::NFS3ERR_ISDIR)),
            "expected NFS3ERR_ISDIR, got {over_dir:?}"
        );
        assert_eq!(fs.lookup(1, &fname("file.txt")).await.unwrap(), f);
    }

    #[tokio::test]
    async fn create_never_overwrites_existing_directory() {
        let (_dir, fs) = make_fs();
        let (dir_id, _) = fs.mkdir(1, &fname("pkg")).await.unwrap();
        let (child, _) = fs
            .create(dir_id, &fname("index.js"), sattr3::default())
            .await
            .unwrap();

        let res = fs.create(1, &fname("pkg"), sattr3::default()).await;
        assert!(
            matches!(res, Err(nfsstat3::NFS3ERR_ISDIR)),
            "create over existing directory must return NFS3ERR_ISDIR, got {res:?}"
        );
        let attr = fs.getattr(dir_id).await.unwrap();
        assert!(matches!(attr.ftype, ftype3::NF3DIR));
        assert_eq!(fs.lookup(dir_id, &fname("index.js")).await.unwrap(), child);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn commit_to_manifest_does_not_panic_under_concurrent_writes() {
        let (_dir, fs) = make_fs();
        for i in 0..32usize {
            let (fid, _) = fs
                .create(1, &fname(&format!("seed_{i}.txt")), sattr3::default())
                .await
                .unwrap();
            fs.write(fid, 0, &vec![0x61u8; 8192]).await.unwrap();
        }

        let writer_fs = fs.clone();
        let writer = tokio::spawn(async move {
            for i in 0..64usize {
                let (fid, _) = writer_fs
                    .create(1, &fname(&format!("new_{i}.txt")), sattr3::default())
                    .await
                    .unwrap();
                writer_fs.write(fid, 0, b"concurrent").await.unwrap();
            }
        });

        let commit_fs = fs.clone();
        let committer = tokio::spawn(async move {
            for _ in 0..8 {
                commit_fs
                    .commit_to_manifest()
                    .await
                    .expect("commit_to_manifest must succeed");
            }
        });

        writer.await.unwrap();
        committer
            .await
            .expect("commit_to_manifest must not panic under concurrent writes");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_write_and_truncate_keep_cached_size_and_read_eof_consistent() {
        use nfsserve::nfs::{set_atime, set_gid3, set_mode3, set_mtime, set_size3, set_uid3};
        let tmp = tempfile::tempdir().unwrap();
        let blobs = Arc::new(
            BlobStore::new(
                tmp.path().join("blobs"),
                64 * 1024 * 1024,
                None,
                &HttpAuth::default(),
            )
            .unwrap(),
        );
        let manifest = Manifest {
            entries: vec![crate::manifest::ManifestEntry {
                id: 1,
                parent_id: 1,
                name: Vec::new(),
                mode: 0o755,
                mtime_secs: 0,
                mtime_nanos: 0,
                kind: crate::manifest::EntryKind::Dir,
            }],
        };
        let dirty_dir = tmp.path().join("dirty");
        let fs = Arc::new(CloudCacheFs::from_manifest(manifest, blobs, dirty_dir.clone()).unwrap());
        let (fid, _) = fs
            .create(1, &fname("race.bin"), sattr3::default())
            .await
            .unwrap();

        let sattr_len = |sz: u64| sattr3 {
            mode: set_mode3::Void,
            uid: set_uid3::Void,
            gid: set_gid3::Void,
            size: set_size3::size(sz),
            atime: set_atime::DONT_CHANGE,
            mtime: set_mtime::DONT_CHANGE,
        };

        for round in 0..40u64 {
            let mut tasks = Vec::new();
            for w in 0..4u64 {
                let fs_c = fs.clone();
                tasks.push(tokio::spawn(async move {
                    let data = vec![((round + w) % 250 + 1) as u8; 128];
                    let _ = fs_c.write(fid, w * 16, &data).await;
                }));
            }
            for t in 0..3u64 {
                let fs_c = fs.clone();
                tasks.push(tokio::spawn(async move {
                    let _ = fs_c.setattr(fid, sattr_len((t * 17 + round) % 64)).await;
                }));
            }
            for r in 0..4u64 {
                let fs_c = fs.clone();
                tasks.push(tokio::spawn(async move {
                    if let Ok((data, eof)) = fs_c.read(fid, r * 32, 128).await {
                        assert!(
                            !(data.is_empty() && !eof),
                            "NFS read returned 0 bytes with eof=false (infinite client read loop)"
                        );
                    }
                }));
            }
            for t in tasks {
                t.await.unwrap();
            }

            let attr = fs.getattr(fid).await.unwrap();
            let on_disk = std::fs::read(dirty_dir.join(format!("{fid}"))).unwrap();
            assert_eq!(
                attr.size,
                on_disk.len() as u64,
                "cached dirty inode size ({}) diverged from on-disk length ({}) on round {round}",
                attr.size,
                on_disk.len()
            );
            let (read_back, eof) = fs.read(fid, 0, (on_disk.len() + 64) as u32).await.unwrap();
            assert!(eof);
            assert_eq!(read_back, on_disk);
        }
    }
}
