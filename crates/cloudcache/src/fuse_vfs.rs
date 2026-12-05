#![cfg(target_os = "linux")]

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use fuser::{
    BackgroundSession, FileAttr, FileType, Filesystem, MountOption, ReplyAttr, ReplyCreate,
    ReplyData, ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyWrite, Request, TimeOrNow,
};
use parking_lot::RwLock;
use tokio::runtime::Handle;

use crate::blob_store::{BlobStore, read_exact_slice, read_file_range};
use crate::manifest::{BlobEncoding, BlobHash, EntryKind, Manifest};

const TTL: Duration = Duration::from_secs(60);

#[derive(Clone)]
enum FuseBacking {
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

enum FuseNodeKind {
    Dir { children: HashMap<Vec<u8>, u64> },
    File(FuseBacking),
    Symlink { target: Vec<u8> },
}

struct FuseNode {
    ino: u64,
    parent: u64,
    mode: u32,
    mtime: SystemTime,
    kind: FuseNodeKind,
}

struct FuseTree {
    nodes: HashMap<u64, FuseNode>,
    next_ino: u64,
}

pub struct CloudCacheFuse {
    tree: RwLock<FuseTree>,
    blobs: Arc<BlobStore>,
    dirty_dir: PathBuf,
    cow_seq: AtomicU64,
    rt: Handle,
    uid: u32,
    gid: u32,
}

impl CloudCacheFuse {
    fn from_manifest(
        manifest: Manifest,
        blobs: Arc<BlobStore>,
        dirty_dir: PathBuf,
        rt: Handle,
    ) -> Result<Self> {
        fs::create_dir_all(&dirty_dir)?;
        let mut nodes = HashMap::with_capacity(manifest.entries.len());
        let mut max_id = 1u64;
        for e in &manifest.entries {
            max_id = max_id.max(e.id);
            let mtime = UNIX_EPOCH + Duration::new(e.mtime_secs as u64, e.mtime_nanos);
            let kind = match &e.kind {
                EntryKind::Dir => FuseNodeKind::Dir {
                    children: HashMap::new(),
                },
                EntryKind::File {
                    blob_hash,
                    encoding,
                    blob_offset,
                    size,
                } => FuseNodeKind::File(FuseBacking::Blob {
                    blob_hash: *blob_hash,
                    encoding: *encoding,
                    blob_offset: *blob_offset,
                    size: *size,
                }),
                EntryKind::Symlink { target } => FuseNodeKind::Symlink {
                    target: target.clone(),
                },
            };
            nodes.insert(
                e.id,
                FuseNode {
                    ino: e.id,
                    parent: e.parent_id,
                    mode: e.mode,
                    mtime,
                    kind,
                },
            );
        }
        for e in &manifest.entries {
            if e.id == 1 {
                continue;
            }
            if let Some(parent) = nodes.get_mut(&e.parent_id)
                && let FuseNodeKind::Dir { children } = &mut parent.kind
            {
                children.insert(e.name.clone(), e.id);
            }
        }
        let (uid, gid) = (unsafe { libc::getuid() }, unsafe { libc::getgid() });
        Ok(Self {
            tree: RwLock::new(FuseTree {
                nodes,
                next_ino: max_id + 1,
            }),
            blobs,
            dirty_dir,
            cow_seq: AtomicU64::new(1),
            rt,
            uid,
            gid,
        })
    }

    fn attr_of(&self, node: &FuseNode) -> FileAttr {
        let (kind, size, nlink) = match &node.kind {
            FuseNodeKind::Dir { children } => {
                (FileType::Directory, 4096, 2 + children.len() as u32)
            }
            FuseNodeKind::File(FuseBacking::Blob { size, .. }) => (FileType::RegularFile, *size, 1),
            FuseNodeKind::File(FuseBacking::Dirty { size, .. }) => {
                (FileType::RegularFile, *size, 1)
            }
            FuseNodeKind::Symlink { target } => (FileType::Symlink, target.len() as u64, 1),
        };
        FileAttr {
            ino: node.ino,
            size,
            blocks: size.div_ceil(512),
            atime: node.mtime,
            mtime: node.mtime,
            ctime: node.mtime,
            crtime: node.mtime,
            kind,
            perm: (node.mode & 0o7777) as u16,
            nlink,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            blksize: 4096,
            flags: 0,
        }
    }

    fn ensure_dirty(&self, ino: u64) -> Result<PathBuf, i32> {
        let backing = {
            let tree = self.tree.read();
            let node = tree.nodes.get(&ino).ok_or(libc::ENOENT)?;
            match &node.kind {
                FuseNodeKind::File(FuseBacking::Dirty { path, .. }) => return Ok(path.clone()),
                FuseNodeKind::File(FuseBacking::Blob {
                    blob_hash,
                    encoding,
                    blob_offset,
                    size,
                }) => (*blob_hash, *encoding, *blob_offset, *size),
                _ => return Err(libc::EISDIR),
            }
        };
        let (blob_hash, encoding, blob_offset, size) = backing;
        let seq = self.cow_seq.fetch_add(1, Ordering::Relaxed);
        let tmp = self.dirty_dir.join(format!("{ino}.cow.{seq}"));
        if size == 0 {
            fs::write(&tmp, []).map_err(|_| libc::EIO)?;
        } else {
            let src = self
                .rt
                .block_on(self.blobs.ensure_local(blob_hash, encoding))
                .map_err(|_| libc::EIO)?;
            let bytes = read_exact_slice(&src, blob_offset, size as usize).map_err(|_| libc::EIO)?;
            fs::write(&tmp, &bytes).map_err(|_| libc::EIO)?;
        }
        let dst = self.dirty_dir.join(format!("{ino}"));
        let mut tree = self.tree.write();
        let node = tree.nodes.get_mut(&ino).ok_or(libc::ENOENT)?;
        match &node.kind {
            FuseNodeKind::File(FuseBacking::Dirty { path, .. }) => {
                let winner = path.clone();
                drop(tree);
                let _ = fs::remove_file(&tmp);
                Ok(winner)
            }
            FuseNodeKind::File(FuseBacking::Blob { .. }) => {
                if fs::rename(&tmp, &dst).is_err() {
                    let _ = fs::remove_file(&tmp);
                    return Err(libc::EIO);
                }
                node.kind = FuseNodeKind::File(FuseBacking::Dirty {
                    path: dst.clone(),
                    size,
                });
                Ok(dst)
            }
            _ => {
                drop(tree);
                let _ = fs::remove_file(&tmp);
                Err(libc::EISDIR)
            }
        }
    }
}

impl Filesystem for CloudCacheFuse {
    fn lookup(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, reply: ReplyEntry) {
        let tree = self.tree.read();
        let Some(dir) = tree.nodes.get(&parent) else {
            reply.error(libc::ENOENT);
            return;
        };
        let FuseNodeKind::Dir { children } = &dir.kind else {
            reply.error(libc::ENOTDIR);
            return;
        };
        if let Some(&child_ino) = children.get(name.as_bytes())
            && let Some(child) = tree.nodes.get(&child_ino)
        {
            reply.entry(&TTL, &self.attr_of(child), 0);
        } else {
            reply.error(libc::ENOENT);
        }
    }

    fn getattr(&mut self, _req: &Request<'_>, ino: u64, _fh: Option<u64>, reply: ReplyAttr) {
        let tree = self.tree.read();
        if let Some(node) = tree.nodes.get(&ino) {
            reply.attr(&TTL, &self.attr_of(node));
        } else {
            reply.error(libc::ENOENT);
        }
    }

    fn readlink(&mut self, _req: &Request<'_>, ino: u64, reply: ReplyData) {
        let tree = self.tree.read();
        match tree.nodes.get(&ino).map(|n| &n.kind) {
            Some(FuseNodeKind::Symlink { target }) => reply.data(target),
            Some(_) => reply.error(libc::EINVAL),
            None => reply.error(libc::ENOENT),
        }
    }

    fn readdir(
        &mut self,
        _req: &Request<'_>,
        ino: u64,
        _fh: u64,
        offset: i64,
        mut reply: ReplyDirectory,
    ) {
        let tree = self.tree.read();
        let Some(dir) = tree.nodes.get(&ino) else {
            reply.error(libc::ENOENT);
            return;
        };
        let FuseNodeKind::Dir { children } = &dir.kind else {
            reply.error(libc::ENOTDIR);
            return;
        };
        let mut entries: Vec<(u64, FileType, Vec<u8>)> = Vec::with_capacity(children.len() + 2);
        entries.push((ino, FileType::Directory, b".".to_vec()));
        entries.push((dir.parent, FileType::Directory, b"..".to_vec()));
        for (name, &cid) in children {
            let ftype = match tree.nodes.get(&cid).map(|n| &n.kind) {
                Some(FuseNodeKind::Dir { .. }) => FileType::Directory,
                Some(FuseNodeKind::Symlink { .. }) => FileType::Symlink,
                _ => FileType::RegularFile,
            };
            entries.push((cid, ftype, name.clone()));
        }
        for (idx, (cid, ftype, name)) in entries.into_iter().enumerate().skip(offset as usize) {
            if reply.add(cid, (idx + 1) as i64, ftype, OsStr::from_bytes(&name)) {
                break;
            }
        }
        reply.ok();
    }

    fn open(&mut self, _req: &Request<'_>, _ino: u64, _flags: i32, reply: ReplyOpen) {
        reply.opened(0, 0);
    }

    fn read(
        &mut self,
        _req: &Request<'_>,
        ino: u64,
        _fh: u64,
        offset: i64,
        size: u32,
        _flags: i32,
        _lock_owner: Option<u64>,
        reply: ReplyData,
    ) {
        let backing = {
            let tree = self.tree.read();
            match tree.nodes.get(&ino).map(|n| &n.kind) {
                Some(FuseNodeKind::File(b)) => b.clone(),
                Some(FuseNodeKind::Dir { .. }) => {
                    reply.error(libc::EISDIR);
                    return;
                }
                _ => {
                    reply.error(libc::ENOENT);
                    return;
                }
            }
        };
        let off = offset.max(0) as u64;
        match backing {
            FuseBacking::Blob {
                blob_hash,
                encoding,
                blob_offset,
                size: file_size,
            } => {
                match self.rt.block_on(
                    self.blobs
                        .read_slice(blob_hash, encoding, blob_offset, file_size, off, size),
                ) {
                    Ok(data) => reply.data(&data),
                    Err(_) => reply.error(libc::EIO),
                }
            }
            FuseBacking::Dirty { path, .. } => match read_file_range(&path, off, size) {
                Ok(data) => reply.data(&data),
                Err(_) => reply.error(libc::EIO),
            },
        }
    }

    fn write(
        &mut self,
        _req: &Request<'_>,
        ino: u64,
        _fh: u64,
        offset: i64,
        data: &[u8],
        _write_flags: u32,
        _flags: i32,
        _lock_owner: Option<u64>,
        reply: ReplyWrite,
    ) {
        let dst = match self.ensure_dirty(ino) {
            Ok(p) => p,
            Err(e) => {
                reply.error(e);
                return;
            }
        };
        let off = offset.max(0) as u64;
        let Ok(file) = OpenOptions::new().write(true).create(true).truncate(false).open(&dst) else {
            reply.error(libc::EIO);
            return;
        };
        if file.write_all_at(data, off).is_err() {
            reply.error(libc::EIO);
            return;
        }
        let end = off + data.len() as u64;
        let mut tree = self.tree.write();
        if let Some(node) = tree.nodes.get_mut(&ino) {
            node.mtime = SystemTime::now();
            if let FuseNodeKind::File(FuseBacking::Dirty { size, .. }) = &mut node.kind {
                *size = (*size).max(end);
            }
        }
        reply.written(data.len() as u32);
    }

    fn setattr(
        &mut self,
        _req: &Request<'_>,
        ino: u64,
        mode: Option<u32>,
        _uid: Option<u32>,
        _gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<TimeOrNow>,
        mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        _fh: Option<u64>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<u32>,
        reply: ReplyAttr,
    ) {
        if let Some(new_size) = size {
            let dst = match self.ensure_dirty(ino) {
                Ok(p) => p,
                Err(e) => {
                    reply.error(e);
                    return;
                }
            };
            if OpenOptions::new()
                .write(true)
                .open(&dst)
                .and_then(|f| f.set_len(new_size))
                .is_err()
            {
                reply.error(libc::EIO);
                return;
            }
            let mut tree = self.tree.write();
            if let Some(node) = tree.nodes.get_mut(&ino)
                && let FuseNodeKind::File(FuseBacking::Dirty { size, .. }) = &mut node.kind
            {
                *size = new_size;
            }
        }
        let mut tree = self.tree.write();
        let Some(node) = tree.nodes.get_mut(&ino) else {
            reply.error(libc::ENOENT);
            return;
        };
        if let Some(m) = mode {
            node.mode = m & 0o7777;
        }
        if let Some(mt) = mtime {
            node.mtime = match mt {
                TimeOrNow::SpecificTime(t) => t,
                TimeOrNow::Now => SystemTime::now(),
            };
        }
        reply.attr(&TTL, &self.attr_of(node));
    }

    fn create(
        &mut self,
        _req: &Request<'_>,
        parent: u64,
        name: &OsStr,
        mode: u32,
        _umask: u32,
        _flags: i32,
        reply: ReplyCreate,
    ) {
        let mut tree = self.tree.write();
        let ino = tree.next_ino;
        tree.next_ino += 1;
        let dst = self.dirty_dir.join(format!("{ino}"));
        if fs::write(&dst, []).is_err() {
            reply.error(libc::EIO);
            return;
        }
        let node = FuseNode {
            ino,
            parent,
            mode: mode & 0o7777,
            mtime: SystemTime::now(),
            kind: FuseNodeKind::File(FuseBacking::Dirty { path: dst, size: 0 }),
        };
        let attr = self.attr_of(&node);
        if let Some(p) = tree.nodes.get_mut(&parent)
            && let FuseNodeKind::Dir { children } = &mut p.kind
        {
            children.insert(name.as_bytes().to_vec(), ino);
        } else {
            reply.error(libc::ENOENT);
            return;
        }
        tree.nodes.insert(ino, node);
        reply.created(&TTL, &attr, 0, 0, 0);
    }

    fn unlink(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, reply: ReplyEmpty) {
        let mut tree = self.tree.write();
        if let Some(p) = tree.nodes.get_mut(&parent)
            && let FuseNodeKind::Dir { children } = &mut p.kind
            && let Some(ino) = children.remove(name.as_bytes())
        {
            tree.nodes.remove(&ino);
            reply.ok();
            return;
        }
        reply.error(libc::ENOENT);
    }
}

pub fn mount_fuse(
    manifest: Manifest,
    blobs: Arc<BlobStore>,
    dirty_dir: PathBuf,
    mountpoint: &Path,
    rt: Handle,
) -> Result<BackgroundSession> {
    let fs = CloudCacheFuse::from_manifest(manifest, blobs, dirty_dir, rt)?;
    let options = vec![
        MountOption::FSName("cloudcache".to_owned()),
        MountOption::AutoUnmount,
    ];
    let session = fuser::spawn_mount2(fs, mountpoint, &options)?;
    Ok(session)
}
