# RFD0001 - CloudCache: Content-Addressed Lazy Build & Dependency VFS on Cloudflare R2

- Feature Name: `cloudcache-architecture`
- Status: Implemented (Snapshot RFD)
- Author: `@leostera`
- Start Date: `2026-04-12`
- Updated: `2026-04-12`
- Mode: Snapshot RFD (records the implemented architecture, wire protocol, formal invariants, and measured tradeoffs)

## Summary

CloudCache is a cross-platform (macOS and Linux) content-addressed lazy filesystem backed by Cloudflare Workers and R2. Instead of storing gigabytes of duplicated `node_modules` trees across dozens of Git worktrees and repositories—or re-running slow installs on every checkout—CloudCache packs and zstd-compresses dependency trees into deterministic package-aligned blobs in R2, serves them lazily over a rootless user-space VFS (loopback NFSv3 on macOS, FUSE on Linux), and bounds local SSD usage via a shared daemon LRU cache. All five core safety invariants (publish ordering, LRU eviction pinning, copy-on-write isolation, end-to-end BLAKE3 integrity, and fail-closed API authentication) are formally specified in Spock, proved inductively with Z3 and cvc5, and checked at runtime against real Miniflare R2 and real OS mounts via `vitest-spock`.

## Motivation

Modern multi-repo and multi-worktree development routinely wastes tens to hundreds of gigabytes of local SSD on identical dependency trees and build artifacts:

1. **Disk exhaustion on developer machines:** A single large TypeScript monorepo can allocate 2.5 GB of APFS blocks for ~194,000 files in `node_modules`. Multiplying that across 5–20 active worktrees or repositories rapidly fills local disks, triggers OS metadata indexing churn (`fseventsd`), and slows the entire machine.
2. **Cold install latency across checkouts and teammates:** Running `pnpm install` on a 200-workspace monorepo takes ~90 seconds and downloads thousands of files, even when another machine or teammate has already materialized the exact same lockfile.
3. **Working-set sparsity:** In real engineering tasks (running `tsc`, `oxlint`, `oxfmt`, `knip`, or targeted tests), tools open only **3%–9%** of the files in `node_modules`. Materializing 100% of the tree eagerly wastes both bandwidth and local disk.

Existing local package-manager stores (`pnpm` hardlink store, `cargo gc`) reduce duplication across checkouts on a single machine, but they still require full local materialization of every package ever touched and provide no shared remote cache across machines or teammates.

## Goals

- **Zero-privilege, cross-platform transparent interception:** Works for any tool (`node`, `tsc`, `oxlint`, `vitest`, `workerd`, etc.) without `DYLD_INSERT_LIBRARIES` (blocked by SIP on macOS) or tool-specific plugins.
- **Bounded local disk usage:** One shared background daemon enforces a hard local LRU cap (`max_cache_mb`) across all mounted workspaces.
- **Sub-2-second cold checkout mount:** Mounting a 194,000-file dependency tree downloads only a compact compressed manifest (~1–4 MiB) and fetches package packs strictly on first file read.
- **Easy self-hosting in a personal or team Cloudflare account:** `npx cloudcache create my-cache` scaffolds a minimal `cf` CLI (`cloudflare.config.ts`) deployment with fail-closed Bearer token or Cloudflare Access auth.
- **Machine-checked safety guarantees:** Formal invariants checked by model checking, SMT induction (Z3 and cvc5), and runtime trace conformance (`vitest-spock`).

## Non-goals

- **Replacing native APFS/ext4 for high-churn Rust `target/` directories:** Empirical benchmarking showed that `rustc` relies on `link(2)` hardlinks into `target/debug/incremental/` (unsupported by `nfsserve`) and exhibits ~10× warm incremental overhead over NFSv3. CloudCache keeps Rust `target/` on native disk (delegating through `cargo gc` in the `cargo` shim) and targets read-mostly trees (`node_modules`, package registries).
- **Client-side envelope encryption in v1:** Each deployment runs inside the user's or organization's own Cloudflare account and R2 bucket.
- **Multi-tenant user accounts or fine-grained ACLs:** Each developer machine configures a single backend in `~/.cloudcache/config.toml` (`0600`).

## Guide-level explanation

CloudCache has two halves:

1. **A tiny Cloudflare Worker + R2 bucket** (`packages/cloudcache-cli`) deployed to your own Cloudflare account via `cf deploy`.
2. **A native Rust CLI and background daemon** (`crates/cloudcache/src/` + `crates/cloudcache-core/`) that manages per-machine configuration, packs and pushes trees, mounts them lazily via NFSv3/FUSE, and exposes optional `pnpm`/`bun`/`cargo` PATH shims.

### Operator flow: deploy your own backend

```sh
npx cloudcache-cli create my-cache --domain cloudcache.example.com
cd my-cache
bun install
bun run deploy

TOKEN=$(openssl rand -hex 32)
cf workers secrets update CLOUDCACHE_TOKEN --worker my-cache --type secret_text --text "$TOKEN"
```

For an internal team deployment protected by Cloudflare Access, pass `--auth access`:

```sh
npx cloudcache-cli create team-cache --domain cloudcache.internal.example.com --auth access \
  --access-team <team>.cloudflareaccess.com --access-aud <AUD tag>
```

### Developer flow: configure once, install transparently

```sh
cloudcache config set \
  --remote https://cloudcache.example.com/api \
  --token "$TOKEN" \
  --max-cache-mb 51200

cloudcache shim install
export PATH="$HOME/.cloudcache/shims:$PATH"
```

On the first `pnpm install --frozen-lockfile` for a lockfile hash:
- `cloudcache` checks `HEAD /api/m/pnpm-<os>-<arch>-<lockhash>`.
- On a **miss**, it runs the real `pnpm install`, packs and zstd-compresses `node_modules` into deterministic package packs, uploads missing blobs (`POST /api/has` + concurrent `PUT /api/b/<hash>`), and publishes the manifest last (`PUT /api/m/<name>`).
- On a **hit** (another worktree, another laptop, or a teammate), `cloudcache` skips `pnpm install` completely and tells the background daemon to lazily mount the manifest onto `./node_modules` in <2 seconds.

Inspect active mounts and cache residency at any time:

```sh
cloudcache status
```

### Architecture diagram

```mermaid
flowchart LR
  subgraph Machine["Developer Machine (macOS / Linux)"]
    Shim["pnpm / bun / cargo shim"] -->|Unix RPC| Daemon["cloudcache daemon"]
    Tools["node / tsc / oxlint / workerd"] -->|POSIX read/stat/write| VFS["Loopback NFSv3 (macOS)\nor FUSE (Linux)"]
    VFS --> Daemon
    Daemon --> LRU["Bounded Local SSD LRU\n(decompressed packs)"]
    Daemon --> CoW["Per-Mount Dirty Overlay\n(copy-on-write files)"]
  end

  subgraph CF["User / Team Cloudflare Account"]
    Worker["CloudCache Worker\n/ (landing)  /api/* (auth + BLAKE3)"] --> R2["R2 Bucket\nb/<blake3>  m/<name>"]
  end

  Daemon -->|HTTPS + Bearer / Access JWT| Worker
```

## Reference-level explanation

### Package-aligned packing & zstd compression (`crates/cloudcache/src/manifest.rs`)

Storing every file in `node_modules` as an individual R2 object creates severe fanout (~194,000 `HEAD`/`PUT`/`GET` operations on a large monorepo). CloudCache solves this with deterministic **package-aligned packs** in binary format `CCFS0003`:

- **Grouping key:** `.pnpm/<pkg@ver>` for pnpm stores, `@scope/<pkg>` for scoped packages, `<pkg>` for unscoped packages.
- **Pack sizing:** Regular files `<= 2 MiB` within a package group are sorted by relative path, deduplicated in-pack by BLAKE3, and concatenated into packs up to `4 MiB` uncompressed.
- **Standalone large blobs:** Files `> 2 MiB` (such as the ~130 MiB `workerd` binary) stay standalone so opening a package's `package.json` never downloads a native executable.
- **Wire compression (`BlobEncoding`):** Every pack and standalone blob `>= 256` bytes is zstd-compressed (level 3) when compression saves `>= 8%`. The content address `blob_hash` is always `blake3(wire_bytes)`—the exact bytes stored in R2—so the Worker verifies integrity without decompressing.
- **Manifest compression:** The `CCFS0003` binary manifest itself is zstd-compressed on disk and over the wire.

### Worker HTTP API & fail-closed auth (`packages/cloudcache-cli/src/server/index.ts`)

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /` | Public | Plain landing route (website root). |
| `GET /api/health` | Public | Liveness check (`200 ok`). |
| `POST /api/has` | Required | Batch existence check (`<= 200` hashes -> `{ missing }`). |
| `GET / HEAD /api/b/:hash` | Required | Immutable content-addressed blob fetch/existence (`Cache-Control: immutable`). |
| `PUT /api/b/:hash` | Required | Verifies `blake3(body) === hash` (`400` on mismatch) before writing to R2. |
| `POST/PUT /api/mp/:hash/...` | Required | R2 multipart upload for standalone blobs `> 32 MiB`. Parts are assembled under `upload/`, BLAKE3-verified as a stream, and only then copied to `b/<hash>`. |
| `GET / HEAD / PUT /api/m/:name` | Required | Named tree manifests (e.g. lockfile keys). |

Authentication fails closed:
- If `CLOUDCACHE_TOKEN` is set, `/api/*` (except `/api/health`) requires `Authorization: Bearer <token>` checked via constant-time SHA-256 digest comparison (`401` otherwise).
- Else if `AUTH_MODE="access"`, every route except `/api/health` requires a valid Cloudflare Access JWT in `cf-access-jwt-assertion`: RS256-signed by a key from `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`, with `aud` containing `ACCESS_AUD`, `iss` equal to the team domain, and within `nbf`/`exp` (60 s skew). Anything else is `401`; Access mode without both settings is `503`.
- Else if `AUTH_MODE="none"` (local testing only), requests are allowed.
- Otherwise every `/api/*` data route returns **`503`** so a misconfigured deployment never exposes R2.

### Local LRU, singleflight, and active-read pinning (`crates/cloudcache/src/blob_store.rs`, `crates/cloudcache-core/`)

- **Singleflight:** Concurrent VFS reads targeting the same cold pack hash share one in-flight HTTPS `GET`.
- **Integrity before decode:** On remote fetch, the client verifies `blake3(wire_bytes) == hash` *before* passing bytes to the zstd decoder.
- **Decompressed local residency:** Packs are decompressed once on fetch and written atomically (temp file + `rename`) into `cache_dir/blobs/aa/bb/<hash>`, making every subsequent `read_slice(offset, len)` an O(1) `pread`.
- **Active-read pinning & durability gate:** `read_slice` holds an RAII pin refcount in `LruState` so eviction can never unlink a blob while a read is in flight. Locally written blobs cannot be evicted until confirmed uploaded to R2.

### Cross-platform VFS & background daemon (`crates/cloudcache/src/mount.rs`, `vfs.rs`, `fuse_vfs.rs`, `daemon.rs`)

- **macOS:** Rootless loopback NFSv3 (`nfsserve` bound on `127.0.0.1:0` + `/sbin/mount_nfs -o locallocks,vers=3,tcp,port=...,mountport=...`). Writes copy-on-write into a per-mount dirty directory without mutating shared packs.
- **Linux:** Rootless FUSE (`fuser` over `/dev/fuse` with `AutoUnmount`), falling back to loopback NFSv3 if `/dev/fuse` is unavailable.
- **Shared daemon (`~/.cloudcache/daemon.sock`):** Manages one shared `BlobStore` LRU across all mounted workspaces, auto-starts detached on first `mount`/`sync`, and unmounts every active mount cleanly on `stop` or `SIGINT`.

### Formal invariants and verification (`specs/`, `tests/`)

Every critical safety property is specified in Spock (`specs/`), checked exhaustively by model checking, proved inductively on both **Z3** and **cvc5** (179 SMT obligations across 5 `fixed` models), verified at runtime against real Miniflare R2 and real OS mounts via `vitest-spock`, and stress-tested across all thread/future interleavings via **Loom** (`RUSTFLAGS="--cfg loom" cargo gc test -p cloudcache-core --lib`) over the I/O-free `crates/cloudcache-core` crate with Loom-instrumented `tokio::sync` primitives:

| Spec | Core invariants | Runtime conformance |
| --- | --- | --- |
| [`specs/publish-before-manifest.spock`](../../specs/publish-before-manifest.spock) | Every blob referenced by a published manifest exists in R2; unused packs are never fetched on mount. | `tests/spock-conformance.test.ts` |
| [`specs/lru-eviction-safety.spock`](../../specs/lru-eviction-safety.spock) | Active-read blobs are never evicted mid-read; evicted blobs are always recoverable from R2. | `tests/spock-conformance.test.ts` |
| [`specs/copy-on-write-isolation.spock`](../../specs/copy-on-write-isolation.spock) | Shared cached packs remain immutable across concurrent workspaces; dirty writes stay isolated. | `tests/spock-conformance.test.ts` |
| [`specs/content-integrity.spock`](../../specs/content-integrity.spock) | Corrupt `PUT`s never enter R2; wire-corrupted `GET`s never enter the local cache or VFS. | `tests/spock-conformance.test.ts` |
| [`specs/api-auth.spock`](../../specs/api-auth.spock) | Unconfigured deployments fail closed (`503`); unauthorized requests never read or write R2. | `tests/spock-conformance.test.ts` |

### Measured empirical benchmarks

Measured against a live Cloudflare Worker + R2 bucket (WEUR) from an Apple Silicon laptop across three real repositories:

| Repository | Logical `node_modules` | Packed R2 Objects | Cold mount vs `pnpm install` | Cold task fetch (% of logical) | Warm run vs native APFS |
| --- | --- | --- | --- | --- | --- |
| Small Workers library | 660.8 MiB (38,218 files) | 231 objects (**113.2 MiB zstd** / 520.9 MiB raw, **17.1%** of logical; **0.78 MiB** manifest) | ~0.2s | `tsc` cold 10.8s; `workerd` tests 16/16 pass | `tsc` 0.96s vs 1.21s native |
| Medium monorepo | 2,952 MiB (88,914 files) | 409 objects (uncompressed baseline) | ~0.8s | `knip` fetched 206.7 MiB (**7.0%**); `test:lint-rules` cold 7.28s | `test:lint-rules` 0.83s vs 1.56s native; `knip` 2.38s vs 3.98s native |
| Large monorepo (203 workspaces) | 2,027 MiB logical / 2.5 GB APFS (193,946 files) | 3,183 objects (vs 193,946 unpacked) | **2.0s** vs **91.8s** `pnpm install` | `oxlint` + `oxfmt` + `tsc` fetched 183.1 MiB (**9.0%** bytes / **3.0%** files) | 0.15s–0.90s (faster than cold APFS) |

Adding zstd pack compression on the small Workers library reduced R2 storage and wire bytes from `520.9 MiB` raw to **`113.2 MiB` (`4.6×` smaller than raw packs, `5.8×` smaller than logical)** and shrank the binary manifest to **`0.78 MiB`**.

## Drawbacks

- **Local NFSv3 limitations on macOS:** `nfsserve` does not implement `NFSPROC3_LINK` (hardlinks), which prevents mounting active Rust `target/` directories that use incremental compilation.
- **Network dependency on cold reads:** First-time reads of uncached packages require connectivity to the configured Worker unless already resident in the local LRU.
- **Mount lifecycle hygiene:** Abrupt `SIGKILL` of the daemon can leave stale NFS mounts until `umount -f` is run (normal `cloudcache stop` and `SIGINT` unmount cleanly).

## Rationale and alternatives

### Proposed design

Package-aligned zstd packs over a rootless user-space VFS (loopback NFSv3 on macOS, FUSE on Linux) backed directly by Workers + R2 strikes the best balance between zero-privilege portability, low R2 Class A/B operation counts, fast cold mounts, and native-speed warm reads.

### Simpler or narrower approach

- **Local-only content stores (`pnpm` store, `cargo gc`):** Zero network complexity, but cannot share materialized dependency trees across machines or teammates and still require full local downloads on fresh environments.
- **Downloading compressed tarballs of `node_modules`:** Simple HTTP fetch, but forces eagerly downloading and extracting 100% of a 2.5 GB tree even when a task only touches 3%–9% of files.

### Other alternatives considered

- **`DYLD_INSERT_LIBRARIES` / `LD_PRELOAD` syscall interposition:** Blocked by macOS System Integrity Protection (SIP) for system binaries and bypassed by statically linked Go/Rust executables.
- **macFUSE / FUSE-T on macOS:** Requires kernel extensions or third-party installers; loopback NFSv3 works out of the box with zero system modifications on stock macOS.
- **Workers Cache API in front of R2:** Adds cache-key complexity and extra latency compared to direct R2 reads paired with a local SSD LRU.

## Prior art

- **`mozilla/sccache`:** Content-addressed compiler cache with multi-level (local disk + remote object store) backends; targets individual compiler invocations rather than whole dependency trees.
- **Remote Execution / Bazel Virtual Filesystems (e.g. Buildbarn / remote-output-service):** Demonstrate that lazy virtual materialization of CAS trees yields dramatic bandwidth savings when working sets are sparse; CloudCache brings this model to standard `pnpm`/`bun` repos without adopting Bazel.
- **`@leostera/poneglyph`:** Established the `npx <pkg> create` + `cf/config` self-hosted Cloudflare deployment pattern adopted by `packages/cloudcache`.

## Unresolved questions

- **Pre-v1:** Whether to validate Cloudflare Access JWT signatures directly inside the Worker (JWKS verification against `teamDomain` + `aud`) in addition to relying on Access edge enforcement and header presence.
- **Implementation-time:** Adding optional background prefetching of common tool packs (e.g. TypeScript/linter entrypoints) right after mount, and adding a `cloudcache doctor` command to detect and clean stale mounts after a hard crash.
- **Out-of-scope for v1:** Client-side encryption for untrusted storage backends; implementing `NFSPROC3_LINK` and write-back batching for Rust `target/` trees.

## Future possibilities

- Mounting `~/.cargo/registry/src` lazily via the daemon so Rust crate source trees are shared across machines without storing hundreds of unpacked crate versions locally.
- Publish prebuilt release binaries via Homebrew tap and `cargo install cloudcache` alongside `npx cloudcache create` on npm.
- Per-project `.cloudcache.toml` overrides (e.g., extra paths to cache beyond `node_modules`).
