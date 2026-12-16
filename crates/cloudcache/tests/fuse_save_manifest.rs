#![cfg(target_os = "linux")]

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;

use cloudcache::manifest::{EntryKind, IngestOptions, Manifest, blob_path, ingest_dir};

fn collect_files(manifest: &Manifest) -> HashMap<String, (cloudcache::manifest::BlobHash, u64)> {
    let by_id: HashMap<u64, &cloudcache::manifest::ManifestEntry> =
        manifest.entries.iter().map(|e| (e.id, e)).collect();
    let mut out = HashMap::new();
    for e in &manifest.entries {
        if let EntryKind::File {
            blob_hash, size, ..
        } = e.kind
        {
            let mut parts = vec![String::from_utf8_lossy(&e.name).into_owned()];
            let mut cur = e.parent_id;
            while cur != 1 {
                let Some(parent) = by_id.get(&cur) else { break };
                parts.push(String::from_utf8_lossy(&parent.name).into_owned());
                cur = parent.parent_id;
            }
            parts.reverse();
            out.insert(parts.join("/"), (blob_hash, size));
        }
    }
    out
}

#[test]
fn fuse_save_manifest_persists_writes_creates_renames_and_deletes() {
    if !Path::new("/dev/fuse").exists() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("keep.txt"), "original").unwrap();
    fs::write(src.join("edit.txt"), "before").unwrap();
    fs::write(src.join("drop.txt"), "goodbye").unwrap();
    fs::write(src.join("move.txt"), "moved-body").unwrap();

    let cache = dir.path().join("cache");
    let seed_store = cache.join("blobs");
    let in_manifest = dir.path().join("in.ccfs");
    ingest_dir(
        &src,
        &seed_store,
        &in_manifest,
        IngestOptions {
            packing: cloudcache::manifest::Packing::OnePerFile,
            compression: cloudcache::manifest::Compression::Off,
        },
    )
    .unwrap();

    let mnt = dir.path().join("mnt");
    let out_manifest = dir.path().join("out.ccfs");
    let bin = env!("CARGO_BIN_EXE_cloudcache");
    let script = format!(
        "set -e; \
         printf hello-new > {m}/added.txt; \
         mkdir -p {m}/sub; \
         printf nested-val > {m}/sub/nested.txt; \
         printf after-edit > {m}/edit.txt; \
         rm {m}/drop.txt; \
         mv {m}/move.txt {m}/renamed.txt",
        m = mnt.display()
    );
    let out = Command::new(bin)
        .args([
            "run",
            "--manifest",
            in_manifest.to_str().unwrap(),
            "--cache",
            cache.to_str().unwrap(),
            "--mount",
            mnt.to_str().unwrap(),
            "--save-manifest",
            out_manifest.to_str().unwrap(),
            "--",
            "sh",
            "-c",
            &script,
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "cloudcache run failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let committed = Manifest::read_from_file(&out_manifest).unwrap();
    let files = collect_files(&committed);

    assert!(
        files.contains_key("added.txt"),
        "saved manifest must include newly created file added.txt (got keys: {:?})",
        files.keys().collect::<Vec<_>>()
    );
    assert!(files.contains_key("sub/nested.txt"));
    assert!(files.contains_key("renamed.txt"));
    assert!(!files.contains_key("drop.txt"));
    assert!(!files.contains_key("move.txt"));

    let (added_hash, added_size) = files["added.txt"];
    assert_eq!(added_size, 9);
    assert_eq!(
        fs::read(blob_path(&seed_store, &added_hash)).unwrap(),
        b"hello-new"
    );

    let (edit_hash, edit_size) = files["edit.txt"];
    assert_eq!(edit_size, 10);
    assert_eq!(
        fs::read(blob_path(&seed_store, &edit_hash)).unwrap(),
        b"after-edit"
    );
}
