use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};

use crate::blob_store::HttpAuth;
use crate::config::Config;
use crate::daemon::{DaemonReq, ensure_daemon_running, send_request};
use crate::manifest::{Graft, IngestOptions, ingest_dir_with_grafts};
use crate::push::Remote;
use crate::recipes::{self, CacheKey, RECIPES, Recipe};
use crate::workspace::{self, Members};

/// Default directory for transparent PATH shims (`~/.cloudcache/shims`).
pub fn default_shim_dir() -> Result<PathBuf> {
    let home = std::env::var("HOME").context("HOME not set")?;
    Ok(PathBuf::from(home).join(".cloudcache").join("shims"))
}

/// Resolve the real underlying `tool` binary on `PATH`, skipping our own shim directory so
/// shims never recurse.
pub fn find_real_binary(tool: &str, shim_dir: &Path) -> Result<PathBuf> {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    let mut skip = vec![fs::canonicalize(shim_dir).unwrap_or_else(|_| shim_dir.to_path_buf())];
    if let Ok(extra) = std::env::var("CLOUDCACHE_SHIM_DIR") {
        let p = PathBuf::from(extra);
        skip.push(fs::canonicalize(&p).unwrap_or(p));
    }
    for dir in std::env::split_paths(&path_var) {
        let dir_canon = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        if skip.iter().any(|s| s == &dir_canon) {
            continue;
        }
        let candidate = dir.join(tool);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    bail!("could not find real `{tool}` binary in PATH")
}

/// Whether a miss shares the tree it installed with other machines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sharing {
    Push,
    Off,
}

/// Recipe-driven install sync (RFD0002):
/// - If the tree for this project's key exists on the remote, lazily mounts it at the recipe's
///   output directory via the background daemon and runs the recipe's fixup, skipping the install.
/// - Otherwise prepares, runs the real install, then ingests and pushes the output directory.
pub async fn sync_tree(
    tool: &str,
    project_dir: &Path,
    extra_args: &[String],
    sharing: Sharing,
) -> Result<()> {
    let recipe = recipes::recipe_for(tool)?;
    let cfg = Config::load()?;
    let shim_dir = default_shim_dir()?;
    let real_bin = find_real_binary(tool, &shim_dir)?;
    let find = |name: &str| find_real_binary(name, &shim_dir).ok();

    let key = match recipes::run_probe(recipe.probe, project_dir, &find) {
        Some(probe) => recipes::cache_key(recipe, project_dir, probe)?,
        None => None,
    };
    let (Some(key), Some(remote_url)) = (key, cfg.remote.clone()) else {
        // No lockfile, no runtime to probe, or an unconfigured machine: pass straight through.
        run_real(&real_bin, project_dir, extra_args)?;
        return Ok(());
    };

    let auth = HttpAuth {
        bearer_token: cfg.resolved_token(),
        access_jwt: cfg.resolved_access_jwt(),
    };
    let output = project_dir.join(recipe.output_dir);
    let uv = find("uv");

    if Remote::new(&remote_url, &auth)
        .manifest_exists(&key.name)
        .await
        .unwrap_or(false)
    {
        match mount_hit(recipe, project_dir, &key, &output, uv.as_deref()).await {
            Ok(()) => return Ok(()),
            Err(e) => eprintln!(
                "cloudcache: hit {} unusable ({e:#}), falling back to `{tool}`",
                key.name
            ),
        }
    }

    eprintln!("cloudcache: MISS {} -> running real `{tool}`", key.name);
    let publishable = recipes::prepare(recipe, project_dir, &key, uv.as_deref())?;
    run_real(&real_bin, project_dir, extra_args)?;

    if sharing == Sharing::Off || !output.is_dir() {
        return Ok(());
    }
    if !publishable {
        eprintln!(
            "cloudcache: not sharing {}: it was not created relocatable (remove it to let cloudcache recreate it)",
            output.display()
        );
        return Ok(());
    }
    let miss = Miss {
        recipe,
        project_dir,
        key: &key,
        output: &output,
        cfg: &cfg,
        remote: Remote::new(&remote_url, &auth),
    };
    // The install succeeded: failing to share it only costs the next machine a miss.
    if let Err(e) = share_output(&miss).await {
        eprintln!(
            "cloudcache: installed, but could not share {}: {e:#}",
            key.name
        );
    }
    Ok(())
}

/// A miss that installed `output` and may share it.
struct Miss<'a> {
    recipe: &'static Recipe,
    project_dir: &'a Path,
    key: &'a CacheKey,
    output: &'a Path,
    cfg: &'a Config,
    remote: Remote<'a>,
}

/// Packs the installed tree (with its workspace members) and publishes it under the key's name.
async fn share_output(miss: &Miss<'_>) -> Result<()> {
    let Some(grafts) = workspace_grafts(miss)? else {
        return Ok(());
    };
    let cache_dir = miss
        .cfg
        .cache_dir
        .clone()
        .unwrap_or(Config::default_cache_dir()?);
    // Each install stages in its own directory: concurrent installs on one machine must not see,
    // or delete, each other's blobs. It is removed when this returns, pushed or not.
    fs::create_dir_all(&cache_dir)?;
    let stage = tempfile::Builder::new()
        .prefix("stage-")
        .tempdir_in(&cache_dir)
        .context("create staging directory")?;
    let stage_store = stage.path().join("blobs");
    let manifest_path = stage.path().join(format!("{}.ccfs", miss.key.name));
    let members = match grafts.len() {
        0 => String::new(),
        1 => " and 1 workspace member".to_owned(),
        n => format!(" and {n} workspace members"),
    };
    eprintln!(
        "cloudcache: packing + pushing {}{members} as {}...",
        miss.output.display(),
        miss.key.name
    );
    ingest_dir_with_grafts(
        miss.output,
        &grafts,
        &stage_store,
        &manifest_path,
        IngestOptions::DEFAULT,
    )?;
    miss.remote
        .push_manifest(&manifest_path, &stage_store, &miss.key.name)
        .await
}

/// The workspace members' `node_modules` to graft into the tree, or `None` when the tree must not
/// be shared because its members cannot be found from the lockfile.
fn workspace_grafts(miss: &Miss<'_>) -> Result<Option<Vec<Graft>>> {
    if !miss.recipe.workspaces {
        return Ok(Some(Vec::new()));
    }
    match workspace::members(&miss.key.key_file)? {
        Members::Known(members) => Ok(Some(workspace::grafts(miss.project_dir, &members))),
        Members::Unknown if workspace::has_member_modules(miss.project_dir)? => {
            eprintln!(
                "cloudcache: not sharing {}: workspace members need a text lockfile (bun.lock, not bun.lockb)",
                miss.output.display()
            );
            Ok(None)
        }
        Members::Unknown => Ok(Some(Vec::new())),
    }
}

/// Mounts a hit through the daemon and runs the recipe's fixup; unmounts again if it fails.
async fn mount_hit(
    recipe: &Recipe,
    project_dir: &Path,
    key: &CacheKey,
    output: &Path,
    uv: Option<&Path>,
) -> Result<()> {
    eprintln!(
        "cloudcache: HIT {} (from {}) -> lazy mounting {}",
        key.name,
        key.key_file
            .file_name()
            .unwrap_or_default()
            .to_string_lossy(),
        output.display()
    );
    let sock = ensure_daemon_running().await?;
    let resp = send_request(
        &sock,
        &DaemonReq::Mount {
            manifest_path: None,
            manifest_name: Some(key.name.clone()),
            mountpoint: output.to_path_buf(),
        },
    )
    .await?;
    let message = resp.into_message().context("mount failed")?;
    eprintln!("cloudcache: {message}");
    let fixed = restore_members(recipe, project_dir, output)
        .and_then(|()| recipes::after_mount(recipe, project_dir, key, uv));
    if let Err(e) = fixed {
        let _ = send_request(
            &sock,
            &DaemonReq::Unmount {
                mountpoint: output.to_path_buf(),
            },
        )
        .await;
        return Err(e);
    }
    Ok(())
}

/// Copies workspace members' `node_modules` out of the mounted tree into the checkout.
fn restore_members(recipe: &Recipe, project_dir: &Path, output: &Path) -> Result<()> {
    if !recipe.workspaces {
        return Ok(());
    }
    let restored = workspace::restore(output, project_dir)?;
    if !restored.is_empty() {
        eprintln!(
            "cloudcache: restored node_modules for {} workspace member{}",
            restored.len(),
            if restored.len() == 1 { "" } else { "s" }
        );
    }
    Ok(())
}

/// The real tool failed: the shim exits with its status, as if it had run alone.
#[derive(Debug)]
pub struct ToolFailed {
    /// The tool's exit code, or 128 plus the signal that killed it, as a shell reports it.
    pub code: u8,
}

impl std::fmt::Display for ToolFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the real tool exited with status {}", self.code)
    }
}

impl std::error::Error for ToolFailed {}

impl ToolFailed {
    /// A failed process's status as a shell reports it: its exit code, or 128 plus its signal.
    pub fn from_status(status: std::process::ExitStatus) -> Self {
        let code = status
            .code()
            .or_else(|| status.signal().map(|s| 128 + s))
            .unwrap_or(1);
        Self {
            code: u8::try_from(code).unwrap_or(1),
        }
    }
}

fn run_real(real_bin: &Path, cwd: &Path, args: &[String]) -> Result<()> {
    let status = Command::new(real_bin)
        .args(args)
        .current_dir(cwd)
        .status()
        .with_context(|| format!("run {}", real_bin.display()))?;
    if status.success() {
        return Ok(());
    }
    Err(ToolFailed::from_status(status).into())
}

/// Install a transparent POSIX shim for every recipe, plus the `cargo` shim, into `shim_dir`.
pub fn install_shims(shim_dir: &Path) -> Result<Vec<PathBuf>> {
    fs::create_dir_all(shim_dir)?;
    let cc_bin = std::env::current_exe()
        .unwrap_or_else(|_| PathBuf::from("cloudcache"))
        .display()
        .to_string();

    let mut installed = Vec::new();
    for recipe in RECIPES {
        let p = shim_dir.join(recipe.tool);
        fs::write(&p, recipes::shim_script(recipe, &cc_bin))?;
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755))?;
        installed.push(p);
    }

    // Cargo shim: keeps target/ on native APFS/ext4 (optimal for rustc hardlinks & incremental
    // builds) while delegating through `cargo gc` when available to prevent target/ bloat.
    let cargo_shim = shim_dir.join("cargo");
    let cargo_script = r#"#!/bin/sh
# Transparent CloudCache shim for cargo.
# Keeps target/ on native APFS/ext4 (best for rustc incremental hardlinks) and
# routes build/test/check/clippy through `cargo gc` when installed.
set -e
SHIM_DIR="$(cd "$(dirname "$0")" && pwd)"
CLEAN_PATH="$(printf '%s' "$PATH" | tr ':' '\n' | grep -Fxv "$SHIM_DIR" | paste -sd ':' -)"
REAL_CARGO="$(PATH="$CLEAN_PATH" command -v cargo)"

if [ -z "${CLOUDCACHE_DISABLE:-}" ] && [ "$#" -ge 1 ] && command -v cargo-gc >/dev/null 2>&1; then
  case "$1" in
    build|test|check|clippy|run|bench)
      exec "$REAL_CARGO" gc "$@"
      ;;
  esac
fi

exec "$REAL_CARGO" "$@"
"#;
    fs::write(&cargo_shim, cargo_script)?;
    fs::set_permissions(&cargo_shim, fs::Permissions::from_mode(0o755))?;
    installed.push(cargo_shim);

    Ok(installed)
}
