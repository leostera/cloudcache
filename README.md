# cloudcache

Content-addressed lazy dependency & build cache backed by **Cloudflare Workers + R2**, mounted transparently over rootless **NFSv3** (macOS) or **FUSE** (Linux) with a bounded local SSD LRU cache.

Instead of storing gigabytes of duplicated `node_modules` across every worktree and re-running 90-second installs, `cloudcache` mounts a 194,000-file dependency tree in **2 seconds** and fetches only the **3%–9%** of files your tools actually open—packed and zstd-compressed in your own Cloudflare account.

## Quick start

### 1. Deploy your backend (Workers + R2 via `cf` CLI)

```sh
npx cloudcache-cli create my-cache --domain cloudcache.example.com
cd my-cache
bun install
bun run deploy

TOKEN=$(openssl rand -hex 32)
cf workers secrets update CLOUDCACHE_TOKEN --worker my-cache --type secret_text --text "$TOKEN"
```

For an internal team cache behind Cloudflare Access, pass `--auth access`:

```sh
npx cloudcache-cli create team-cache --domain cloudcache.internal.example.com --auth access \
  --access-team <team>.cloudflareaccess.com --access-aud <AUD tag>
```

### 2. Install the CLI & point your machine at your backend

```sh
cargo install cloudcache --locked

cloudcache config set \
  --remote https://cloudcache.example.com/api \
  --token "$TOKEN" \
  --max-cache-mb 51200

cloudcache shim install
export PATH="$HOME/.cloudcache/shims:$PATH"
```

Now run `pnpm install`, `bun install`, `npm ci`, or `uv sync` normally:
- **Miss:** runs the real install once, packs + zstd-compresses `node_modules` (or `.venv`), and pushes it to R2 keyed by lockfile and runtime.
- **Hit** (another worktree, laptop, or teammate): lazily mounts it in <2s without running the install.

Open your instance's root URL for a dashboard of storage by tool and tree, hit rates, and collection runs. Trees unused for 30 days expire automatically (`retentionDays`, `maxStorageGb`), and the same backend works as a Bazel remote cache (`--remote_cache=https://cloudcache.example.com/bazel`).

Inspect active mounts and cache residency with `cloudcache status`, or clean up stale mounts after a reboot with `cloudcache doctor --fix`.

## Benchmarks

Measured against a live Cloudflare Worker + R2 bucket (WEUR) from an Apple Silicon laptop:

| Repository | Logical `node_modules` | Packed Objects | Cold mount vs `pnpm install` | Cold task bytes fetched | Warm run vs native APFS |
| --- | --- | --- | --- | --- | --- |
| Small Workers library | 660.8 MiB (38,218 files) | 231 (**113.2 MiB zstd** / 17.1% of logical; 0.78 MiB manifest) | ~0.2s | `tsc` cold 10.8s; `workerd` tests 16/16 pass | `tsc` 0.96s vs 1.21s native |
| Medium monorepo | 2,952 MiB (88,914 files) | 409 | ~0.8s | `knip` fetched 206.7 MiB (**7.0%**) | `knip` 2.38s vs 3.98s native |
| Large monorepo (203 workspaces) | 2,027 MiB / 2.5 GB APFS (193,946 files) | 3,183 | **2.0s** vs **91.8s** (`46×`) | `oxlint`+`oxfmt`+`tsc` fetched 183.1 MiB (**9.0%**) | 0.15s–0.90s |

## Verification

`cloudcache` is verified across three complementary layers (run all with `bun run check`):

- **Spock + Z3/cvc5 (`specs/`):** 17 state-machine models and 6 inductive SMT proofs (215 obligations) covering publish ordering, LRU pinning & durability, copy-on-write isolation, BLAKE3 integrity, and fail-closed API auth.
- **Loom (`crates/cloudcache-core/`):** Exhaustive thread & future interleaving checks with Loom-instrumented `tokio::sync` (`RUSTFLAGS="--cfg loom" cargo test -p cloudcache-core --lib`).
- **Runtime conformance (`tests/`):** End-to-end `vitest-spock` suite running the real Worker in Miniflare (real R2) and the real Rust binary over real OS mounts.

See [docs/setup.md](docs/setup.md) for the full onboarding guide (also served at `https://cloudcache.leostera.dev/setup.md`; `https://cloudcache.leostera.dev/llms.txt` describes the project for LLMs) and [RFD 0001](docs/rfds/RFD0001-cloudcache.md) for the architecture, wire format (`CCFS0003`), and tradeoffs. [RFD 0002](docs/rfds/RFD0002-tool-recipes.md) covers tool recipes, [RFD 0003](docs/rfds/RFD0003-ledger-retention-and-dashboard.md) retention and the dashboard, [RFD 0004](docs/rfds/RFD0004-bazel-remote-cache.md) the Bazel cache, and [RFD 0005](docs/rfds/RFD0005-workspace-members.md) workspaces.

## License

MIT
