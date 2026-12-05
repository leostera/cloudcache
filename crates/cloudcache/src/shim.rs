use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};

use crate::blob_store::HttpAuth;
use crate::config::Config;
use crate::daemon::{DaemonReq, DaemonResp, ensure_daemon_running, send_request};
use crate::manifest::ingest_dir;
use crate::push::{push_manifest, remote_manifest_exists};

/// Default directory for transparent PATH shims (`~/.cloudcache/shims`).
pub fn default_shim_dir() -> Result<PathBuf> {
    let home = std::env::var("HOME").context("HOME not set")?;
    Ok(PathBuf::from(home).join(".cloudcache").join("shims"))
}

/// Find the lockfile for `tool` in `project_dir` and compute a deterministic manifest key:
/// `<tool>-<os>-<arch>-<blake3(lockfile)[0..16]>`.
pub fn lockfile_manifest_name(tool: &str, project_dir: &Path) -> Result<Option<(PathBuf, String)>> {
    let candidates: &[&str] = match tool {
        "pnpm" => &["pnpm-lock.yaml"],
        "bun" => &["bun.lock", "bun.lockb"],
        "npm" => &["package-lock.json"],
        "cargo" => &["Cargo.lock"],
        _ => &[],
    };
    for name in candidates {
        let p = project_dir.join(name);
        if p.is_file() {
            let bytes = fs::read(&p).with_context(|| format!("read {}", p.display()))?;
            let hex = blake3::hash(&bytes).to_hex();
            let short = &hex[..16];
            let key = format!(
                "{tool}-{}-{}-{short}",
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            return Ok(Some((p, key)));
        }
    }
    Ok(None)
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

/// Lockfile-keyed install sync:
/// - If `<key>` already exists on the remote CloudCache, lazily mounts it at `<dir>/node_modules`
///   via the background daemon (skipping `pnpm install` / `bun install` completely!).
/// - Otherwise runs the real package manager install, then ingests + pushes `node_modules` under `<key>`.
pub async fn sync_node_modules(
    tool: &str,
    project_dir: &Path,
    extra_args: &[String],
    no_push: bool,
) -> Result<()> {
    let cfg = Config::load()?;
    let shim_dir = default_shim_dir()?;
    let real_bin = find_real_binary(tool, &shim_dir)?;

    let Some((lockfile, manifest_name)) = lockfile_manifest_name(tool, project_dir)? else {
        // No lockfile yet: pass straight through to the real tool.
        run_real(&real_bin, project_dir, extra_args)?;
        return Ok(());
    };

    let Some(remote_url) = cfg.remote.clone() else {
        // Unconfigured machine: pass straight through transparently.
        run_real(&real_bin, project_dir, extra_args)?;
        return Ok(());
    };

    let auth = HttpAuth {
        bearer_token: cfg.resolved_token(),
        access_jwt: cfg.resolved_access_jwt(),
    };
    let node_modules = project_dir.join("node_modules");

    if remote_manifest_exists(&remote_url, &auth, &manifest_name)
        .await
        .unwrap_or(false)
    {
        eprintln!(
            "cloudcache: HIT {manifest_name} (from {}) -> lazy mounting {}",
            lockfile.file_name().unwrap_or_default().to_string_lossy(),
            node_modules.display()
        );
        // If a non-mounted local node_modules exists, only remove it if it's empty or already mounted.
        let sock = ensure_daemon_running().await?;
        let resp = send_request(
            &sock,
            &DaemonReq::Mount {
                manifest_path: None,
                manifest_name: Some(manifest_name.clone()),
                mountpoint: node_modules.clone(),
            },
        )
        .await?;
        match resp {
            DaemonResp::Ok { message } => {
                eprintln!("cloudcache: {message}");
                return Ok(());
            }
            DaemonResp::Err { error } => {
                eprintln!("cloudcache: mount failed ({error}), falling back to `{tool}`");
            }
            _ => {}
        }
    }

    // Cache miss: run real install.
    eprintln!("cloudcache: MISS {manifest_name} -> running real `{tool}`");
    run_real(&real_bin, project_dir, extra_args)?;

    if !no_push && node_modules.is_dir() {
        let cache_dir = cfg
            .cache_dir
            .clone()
            .unwrap_or(Config::default_cache_dir()?);
        let stage_store = cache_dir.join("stage-blobs");
        let manifest_path = cache_dir
            .join("manifests")
            .join(format!("{manifest_name}.ccfs"));
        eprintln!(
            "cloudcache: packing + pushing {} as {manifest_name}...",
            node_modules.display()
        );
        ingest_dir(&node_modules, &stage_store, &manifest_path, true, true)?;
        push_manifest(
            &manifest_path,
            &stage_store,
            &remote_url,
            &auth,
            Some(&manifest_name),
            64,
        )
        .await?;
        let _ = fs::remove_dir_all(&stage_store);
    }

    Ok(())
}

fn run_real(real_bin: &Path, cwd: &Path, args: &[String]) -> Result<()> {
    let status = Command::new(real_bin)
        .args(args)
        .current_dir(cwd)
        .status()
        .with_context(|| format!("run {}", real_bin.display()))?;
    if !status.success() {
        std::process::exit(status.code().unwrap_or(1));
    }
    Ok(())
}

/// Install transparent POSIX shims for `pnpm`, `bun`, and `cargo` into `shim_dir`.
pub fn install_shims(shim_dir: &Path) -> Result<Vec<PathBuf>> {
    fs::create_dir_all(shim_dir)?;
    let cc_bin = std::env::current_exe()
        .unwrap_or_else(|_| PathBuf::from("cloudcache"))
        .display()
        .to_string();

    let mut installed = Vec::new();
    for tool in ["pnpm", "bun"] {
        let p = shim_dir.join(tool);
        let script = format!(
            r#"#!/bin/sh
# Transparent CloudCache shim for {tool}.
# Intercepts plain `{tool} install` / `{tool} i` when a lockfile is present and
# CLOUDCACHE_DISABLE is unset; execs the real `{tool}` directly for everything else.
set -e
SHIM_DIR="$(cd "$(dirname "$0")" && pwd)"
CLEAN_PATH="$(printf '%s' "$PATH" | tr ':' '\n' | grep -Fxv "$SHIM_DIR" | paste -sd ':' -)"
REAL_BIN="$(PATH="$CLEAN_PATH" command -v {tool})"

if [ -z "${{CLOUDCACHE_DISABLE:-}}" ] && [ "$#" -ge 1 ]; then
  case "$1" in
    install|i)
      # Only intercept bare/frozen installs (not adding specific packages).
      INTERCEPT=1
      shift_idx=0
      for arg in "$@"; do
        shift_idx=$((shift_idx + 1))
        if [ "$shift_idx" -eq 1 ]; then continue; fi
        case "$arg" in
          --frozen-lockfile|--prefer-offline|--ignore-scripts) ;;
          *) INTERCEPT=0 ;;
        esac
      done
      if [ "$INTERCEPT" -eq 1 ]; then
        PATH="$CLEAN_PATH" CLOUDCACHE_SHIM_DIR="$SHIM_DIR" exec "{cc_bin}" sync --tool {tool} -- "$@"
      fi
      ;;
  esac
fi

exec "$REAL_BIN" "$@"
"#
        );
        fs::write(&p, script)?;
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
