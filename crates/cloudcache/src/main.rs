use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};

use cloudcache::blob_store::{BlobStore, HttpAuth};
use cloudcache::config::Config;
use cloudcache::daemon::{
    DaemonReq, DaemonResp, ensure_daemon_running, run_daemon, send_request, socket_path,
};
use cloudcache::manifest::{Compression, IngestOptions, Manifest, Packing, ingest_dir};
use cloudcache::mount::MountedTree;
use cloudcache::{mock_remote, push, shim};

#[derive(Parser)]
#[command(
    name = "cloudcache",
    version,
    about = "Content-addressed lazy build cache over NFSv3/FUSE + Cloudflare R2"
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum ConfigCmd {
    /// Configure this machine's CloudCache endpoint and token (~/.cloudcache/config.toml).
    Set {
        /// Remote API base URL (e.g. https://cloudcache.leostera.dev/api).
        #[arg(long)]
        remote: Option<String>,
        /// Bearer access token (stored with 0600 permissions).
        #[arg(long)]
        token: Option<String>,
        /// Clear the stored bearer token.
        #[arg(long, default_value_t = false)]
        clear_token: bool,
        /// Optional Cloudflare Access app URL for `cloudflared access token`.
        #[arg(long)]
        access_app: Option<String>,
        /// Local LRU cache directory.
        #[arg(long)]
        cache_dir: Option<PathBuf>,
        /// Maximum local blob cache size in MiB.
        #[arg(long)]
        max_cache_mb: Option<u64>,
    },
    /// Show the current machine configuration (redacting stored token).
    Show,
}

#[derive(Subcommand)]
enum ShimCmd {
    /// Install transparent PATH shims for pnpm, bun, npm, uv, and cargo into ~/.cloudcache/shims.
    Install {
        /// Directory where shims will be written (default: ~/.cloudcache/shims).
        #[arg(long)]
        dir: Option<PathBuf>,
    },
}

#[derive(Subcommand)]
enum Cmd {
    /// Manage per-machine CloudCache configuration (~/.cloudcache/config.toml).
    Config {
        #[command(subcommand)]
        cmd: ConfigCmd,
    },
    /// Run the shared background daemon serving persistent mounts and the bounded local LRU.
    Daemon {
        /// Stay in the foreground (default spawns detached unless passed).
        #[arg(long, default_value_t = false)]
        foreground: bool,
    },
    /// Lazily mount a manifest at <mountpoint> via the background daemon (auto-starts daemon).
    Mount {
        /// Local manifest file to mount.
        #[arg(long)]
        manifest: Option<PathBuf>,
        /// Remote manifest name (/api/m/<name>) to fetch and mount.
        #[arg(long)]
        manifest_name: Option<String>,
        /// Directory where the tree will be mounted.
        #[arg(long)]
        mount: PathBuf,
    },
    /// Unmount a path currently served by the background daemon.
    Unmount {
        /// Mounted directory path to unmount.
        mountpoint: PathBuf,
    },
    /// Show active daemon mounts, local LRU usage, and cache hit/miss stats.
    Status {
        /// Emit machine-readable JSON.
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Stop the background daemon and cleanly unmount all active mounts.
    Stop,
    /// Check config, daemon socket, and OS mounts (pass --fix to clean stale/orphaned mounts).
    Doctor {
        /// Automatically clean stale sockets and orphaned mounts.
        #[arg(long, default_value_t = false)]
        fix: bool,
    },
    /// Lockfile-keyed install sync: mounts a prebuilt tree (node_modules, .venv) on hit, or installs + pushes on miss.
    Sync {
        /// Tool recipe: "pnpm", "bun", "npm", or "uv".
        #[arg(long)]
        tool: String,
        /// Project directory (default: current working directory).
        #[arg(long)]
        dir: Option<PathBuf>,
        /// Do not push the newly installed tree to the remote on a miss.
        #[arg(long, default_value_t = false)]
        no_push: bool,
        /// Arguments passed through to the underlying package manager on miss.
        #[arg(last = true)]
        args: Vec<String>,
    },
    /// Manage transparent PATH shims for pnpm, bun, npm, uv, and cargo.
    Shim {
        #[command(subcommand)]
        cmd: ShimCmd,
    },
    /// Walk a directory, pack + zstd-compress blobs into a CAS store, and emit a binary manifest.
    Ingest {
        /// Source directory to ingest (e.g. node_modules or target).
        source: PathBuf,
        /// Content-addressed blob store directory.
        #[arg(long)]
        store: PathBuf,
        /// Output path for the binary manifest.
        #[arg(long)]
        manifest: PathBuf,
        /// Disable package-aligned packing (store every file as its own blob).
        #[arg(long, default_value_t = false)]
        no_pack: bool,
        /// Disable zstd compression on packs and blobs.
        #[arg(long, default_value_t = false)]
        no_compress: bool,
    },
    /// Upload missing blobs from a manifest + local CAS store to a Cloudflare Worker remote.
    Push {
        /// Manifest file listing blobs to push.
        #[arg(long)]
        manifest: PathBuf,
        /// Local CAS blob store directory.
        #[arg(long)]
        store: PathBuf,
        /// Remote Worker API base URL (defaults to config `remote`).
        #[arg(long)]
        remote: Option<String>,
        /// Optional manifest name to publish at /m/<name> for teammates.
        #[arg(long)]
        name: Option<String>,
        /// Concurrent upload workers.
        #[arg(long, default_value_t = 64)]
        concurrency: usize,
    },
    /// Run a local HTTP remote server simulating a Cloudflare Worker + R2 bucket.
    MockRemote {
        /// CAS blob store directory.
        #[arg(long)]
        store: PathBuf,
        /// Listen address.
        #[arg(long, default_value = "127.0.0.1:8787")]
        listen: SocketAddr,
        /// Simulated per-request latency in milliseconds.
        #[arg(long, default_value_t = 0)]
        latency_ms: u64,
    },
    /// Mount a manifest (or empty tree) at <mountpoint> and run a command, then unmount and report stats.
    Run {
        /// Optional manifest file to mount (omit for an empty writable tree).
        #[arg(long)]
        manifest: Option<PathBuf>,
        /// Optional remote manifest name to fetch from remote (/m/<name>).
        #[arg(long)]
        manifest_name: Option<String>,
        /// Optional path to write updated manifest after committing dirty files.
        #[arg(long)]
        save_manifest: Option<PathBuf>,
        /// Local bounded LRU blob cache directory (defaults to config `cache_dir` or ~/.cloudcache/cache).
        #[arg(long)]
        cache: Option<PathBuf>,
        /// Maximum local blob cache size in MiB (defaults to config `max_cache_mb` or 20480).
        #[arg(long)]
        max_cache_mb: Option<u64>,
        /// Remote API base URL (defaults to config `remote`).
        #[arg(long)]
        remote: Option<String>,
        /// Directory where the filesystem will be mounted.
        #[arg(long)]
        mount: PathBuf,
        /// Working directory for the command.
        #[arg(long)]
        cwd: Option<PathBuf>,
        /// Use locallocks (supports flock/fcntl locally in kernel for cargo).
        #[arg(long, default_value_t = true)]
        locallocks: bool,
        /// Command and arguments to run while mounted.
        #[arg(last = true, required = true)]
        command: Vec<String>,
    },
}

fn resolve_auth(cfg: &Config) -> HttpAuth {
    HttpAuth {
        bearer_token: cfg.resolved_token(),
        access_jwt: cfg.resolved_access_jwt(),
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    match run(Cli::parse()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => match e.downcast_ref::<shim::ToolFailed>() {
            // A shim's real tool failed and already reported why: exit with its status.
            Some(failed) => ExitCode::from(failed.code),
            None => {
                eprintln!("Error: {e:?}");
                ExitCode::FAILURE
            }
        },
    }
}

async fn run(cli: Cli) -> Result<()> {
    match cli.cmd {
        Cmd::Config { cmd } => match cmd {
            ConfigCmd::Set {
                remote,
                token,
                clear_token,
                access_app,
                cache_dir,
                max_cache_mb,
            } => {
                let mut cfg = Config::load()?;
                if let Some(r) = remote {
                    cfg.remote = Some(r);
                }
                if clear_token {
                    cfg.token = None;
                } else if let Some(t) = token {
                    cfg.token = Some(t);
                }
                if let Some(a) = access_app {
                    cfg.access_app = Some(a);
                }
                if let Some(c) = cache_dir {
                    cfg.cache_dir = Some(c);
                }
                if let Some(m) = max_cache_mb {
                    cfg.max_cache_mb = Some(m);
                }
                let path = cfg.save()?;
                println!("saved config to {}", path.display());
            }
            ConfigCmd::Show => {
                let path = Config::default_path()?;
                let cfg = Config::load()?;
                println!("config_path: {}", path.display());
                println!("remote: {}", cfg.remote.as_deref().unwrap_or("<unset>"));
                println!(
                    "token: {}",
                    if cfg.resolved_token().is_some() {
                        "<set>"
                    } else {
                        "<unset>"
                    }
                );
                println!(
                    "access_app: {}",
                    cfg.access_app.as_deref().unwrap_or("<unset>")
                );
                let cache_dir = cfg
                    .cache_dir
                    .unwrap_or_else(|| Config::default_cache_dir().unwrap_or_default());
                println!("cache_dir: {}", cache_dir.display());
                println!("max_cache_mb: {}", cfg.max_cache_mb.unwrap_or(20_480));
            }
        },
        Cmd::Daemon { foreground } => {
            if foreground {
                run_daemon().await?;
            } else {
                let sock = ensure_daemon_running().await?;
                println!("cloudcache daemon running at {}", sock.display());
            }
        }
        Cmd::Mount {
            manifest,
            manifest_name,
            mount,
        } => {
            let sock = ensure_daemon_running().await?;
            let resp = send_request(
                &sock,
                &DaemonReq::Mount {
                    manifest_path: manifest,
                    manifest_name,
                    mountpoint: mount,
                },
            )
            .await?;
            match resp {
                DaemonResp::Ok { message } => println!("{message}"),
                DaemonResp::Err { error } => bail!("{error}"),
                other => bail!("unexpected daemon response: {other:?}"),
            }
        }
        Cmd::Unmount { mountpoint } => {
            let sock = socket_path()?;
            let resp = send_request(&sock, &DaemonReq::Unmount { mountpoint }).await?;
            match resp {
                DaemonResp::Ok { message } => println!("{message}"),
                DaemonResp::Err { error } => bail!("{error}"),
                other => bail!("unexpected daemon response: {other:?}"),
            }
        }
        Cmd::Status { json } => {
            let sock = socket_path()?;
            let resp = send_request(&sock, &DaemonReq::Status).await?;
            match resp {
                DaemonResp::Status { data } => {
                    if json {
                        println!("{}", serde_json::to_string_pretty(&data)?);
                    } else {
                        println!("cloudcache daemon (pid {})", data.pid);
                        println!("  remote: {}", data.remote.as_deref().unwrap_or("<unset>"));
                        println!(
                            "  cache:  {:.1} MiB / {:.0} MiB ({} blobs, {} hits, {} fetches, {:.1} MiB wire)",
                            mib(data.local_bytes),
                            mib(data.max_bytes),
                            data.local_blobs,
                            data.stats.local_hits,
                            data.stats.remote_fetches,
                            mib(data.stats.remote_bytes),
                        );
                        if data.mounts.is_empty() {
                            println!("  mounts: (none)");
                        } else {
                            println!("  mounts ({}):", data.mounts.len());
                            for m in &data.mounts {
                                println!(
                                    "    {}  [{}]  opened {}/{} files ({:.1} MiB logical)",
                                    m.mountpoint.display(),
                                    m.label,
                                    m.unique_files_read,
                                    m.total_files_in_tree,
                                    mib(m.logical_tree_bytes),
                                );
                            }
                        }
                    }
                }
                DaemonResp::Err { error } => bail!("{error}"),
                other => bail!("unexpected daemon response: {other:?}"),
            }
        }
        Cmd::Stop => {
            let sock = socket_path()?;
            let resp = send_request(&sock, &DaemonReq::Stop).await?;
            match resp {
                DaemonResp::Ok { message } => println!("{message}"),
                DaemonResp::Err { error } => bail!("{error}"),
                other => bail!("unexpected daemon response: {other:?}"),
            }
        }
        Cmd::Doctor { fix } => {
            cloudcache::daemon::doctor(fix)?;
        }
        Cmd::Sync {
            tool,
            dir,
            no_push,
            args,
        } => {
            let project_dir = match dir {
                Some(d) => d,
                None => std::env::current_dir()?,
            };
            let real_args = if args.is_empty() {
                vec!["install".to_owned()]
            } else {
                args
            };
            shim::sync_tree(&tool, &project_dir, &real_args, no_push).await?;
        }
        Cmd::Shim { cmd } => match cmd {
            ShimCmd::Install { dir } => {
                let shim_dir = match dir {
                    Some(d) => d,
                    None => shim::default_shim_dir()?,
                };
                let installed = shim::install_shims(&shim_dir)?;
                for p in &installed {
                    println!("installed shim: {}", p.display());
                }
                println!("\nAdd to your shell profile (~/.zshrc or ~/.bashrc):");
                println!("  export PATH=\"{}:$PATH\"", shim_dir.display());
            }
        },
        Cmd::Ingest {
            source,
            store,
            manifest,
            no_pack,
            no_compress,
        } => {
            let t0 = Instant::now();
            let options = IngestOptions {
                packing: if no_pack {
                    Packing::OnePerFile
                } else {
                    Packing::PackSmallFiles
                },
                compression: if no_compress {
                    Compression::Off
                } else {
                    Compression::Zstd
                },
            };
            let r = ingest_dir(&source, &store, &manifest, options)?;
            let elapsed = t0.elapsed();
            println!(
                "ingested {} in {:.2}s (pack={}, zstd={})",
                source.display(),
                elapsed.as_secs_f64(),
                !no_pack,
                !no_compress
            );
            println!(
                "  entries:  {} dirs, {} files, {} symlinks",
                r.dir_count, r.file_count, r.symlink_count
            );
            println!(
                "  logical:  {:.1} MiB ({} bytes)",
                mib(r.logical_bytes),
                r.logical_bytes
            );
            println!(
                "  objects:  {} total ({} packs, {} standalone, {} zstd), {:.1} MiB raw -> {:.1} MiB wire ({:.1}% of logical)",
                r.unique_blobs_in_tree,
                r.pack_count,
                r.standalone_count,
                r.compressed_blobs,
                mib(r.unique_raw_bytes_in_tree),
                mib(r.unique_bytes_in_tree),
                pct(r.unique_bytes_in_tree, r.logical_bytes)
            );
            println!(
                "  new:      {} objects, {:.1} MiB written to store",
                r.new_blobs_written,
                mib(r.new_bytes_written)
            );
            println!(
                "  manifest: {:.2} MiB ({})",
                mib(r.manifest_bytes),
                manifest.display()
            );
        }
        Cmd::Push {
            manifest,
            store,
            remote,
            name,
            concurrency,
        } => {
            let cfg = Config::load()?;
            let remote_url = remote
                .or_else(|| cfg.remote.clone())
                .context("missing --remote and no `remote` set in ~/.cloudcache/config.toml")?;
            let auth = resolve_auth(&cfg);
            push::push_manifest(
                &manifest,
                &store,
                &remote_url,
                &auth,
                name.as_deref(),
                concurrency,
            )
            .await?;
        }
        Cmd::MockRemote {
            store,
            listen,
            latency_ms,
        } => {
            mock_remote::run_mock_remote(store, listen, latency_ms).await?;
        }
        Cmd::Run {
            manifest,
            manifest_name,
            save_manifest,
            cache,
            max_cache_mb,
            remote,
            mount,
            cwd,
            locallocks,
            command,
        } => {
            let cfg = Config::load()?;
            let auth = resolve_auth(&cfg);
            let remote = remote.or_else(|| cfg.remote.clone());
            let cache = match cache.or_else(|| cfg.cache_dir.clone()) {
                Some(c) => c,
                None => Config::default_cache_dir()?,
            };
            let max_cache_mb = max_cache_mb.or(cfg.max_cache_mb).unwrap_or(20_480);

            let t_load = Instant::now();
            let tree = match (&manifest, &manifest_name) {
                (Some(p), _) => Manifest::read_from_file(p)?,
                (None, Some(name)) => {
                    let remote_url = remote
                        .as_deref()
                        .context("--manifest-name requires --remote or config `remote`")?;
                    push::fetch_remote_manifest(remote_url, &auth, name).await?
                }
                (None, None) => Manifest::empty_root(),
            };
            let load_ms = t_load.elapsed().as_secs_f64() * 1000.0;

            let blobs_dir = cache.join("blobs");
            let dirty_dir = cache
                .join("dirty")
                .join(format!("run-{}", std::process::id()));
            let blobs = Arc::new(BlobStore::new(
                blobs_dir,
                max_cache_mb * 1024 * 1024,
                remote,
                &auth,
            )?);

            let t_mount = Instant::now();
            let mounted =
                MountedTree::mount(tree, blobs.clone(), mount, dirty_dir, locallocks).await?;
            let mount_ms = t_mount.elapsed().as_secs_f64() * 1000.0;

            let t_cmd = Instant::now();
            let mut proc = Command::new(&command[0]);
            proc.args(&command[1..]);
            if let Some(dir) = &cwd {
                proc.current_dir(dir);
            }
            let status_res = proc.status();
            let cmd_secs = t_cmd.elapsed().as_secs_f64();

            if let Some(out_manifest) = &save_manifest {
                let committed = mounted.fs().commit_to_manifest().await?;
                committed.write_to_file(out_manifest)?;
            }

            let fs_stats = mounted.stats();
            let unmount_res = mounted.unmount();

            let cache_stats = blobs.stats.snapshot();
            let local_bytes = blobs.local_bytes();
            let local_blobs = blobs.local_blob_count();

            eprintln!("--- cloudcache stats ---");
            eprintln!(
                "  manifest_load: {:.1}ms | mount: {:.1}ms | command: {:.2}s",
                load_ms, mount_ms, cmd_secs
            );
            eprintln!(
                "  vfs ops: lookups={} getattrs={} readdirs={} readlinks={} reads={} writes={}",
                fs_stats.lookups,
                fs_stats.getattrs,
                fs_stats.readdirs,
                fs_stats.readlinks,
                fs_stats.reads,
                fs_stats.writes,
            );
            eprintln!(
                "  files opened: {} / {} ({:.1}%)",
                fs_stats.unique_files_read,
                fs_stats.total_files_in_tree,
                pct(
                    fs_stats.unique_files_read as u64,
                    fs_stats.total_files_in_tree
                ),
            );
            eprintln!(
                "  remote fetched: {} blobs, {:.2} MiB / {:.1} MiB logical ({:.1}%)",
                cache_stats.remote_fetches,
                mib(cache_stats.remote_bytes),
                mib(fs_stats.logical_tree_bytes),
                pct(cache_stats.remote_bytes, fs_stats.logical_tree_bytes),
            );
            eprintln!(
                "  local cache: {} blobs, {:.2} MiB (cap {} MiB) | hits={} evictions={} ({:.2} MiB)",
                local_blobs,
                mib(local_bytes),
                max_cache_mb,
                cache_stats.local_hits,
                cache_stats.evictions,
                mib(cache_stats.evicted_bytes),
            );

            unmount_res?;
            let status = status_res.context("failed to execute command")?;
            if !status.success() {
                bail!("command exited with status {status}");
            }
        }
    }
    Ok(())
}

fn mib(bytes: u64) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}

fn pct(part: u64, total: u64) -> f64 {
    if total == 0 {
        0.0
    } else {
        (part as f64 / total as f64) * 100.0
    }
}
