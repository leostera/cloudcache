# CloudCache — Setup Guide

CloudCache is a cross-platform (macOS and Linux) content-addressed lazy filesystem backed by
Cloudflare Workers and R2. It mounts dependency trees (such as `node_modules`) over rootless
NFSv3 on macOS or FUSE on Linux, downloading only the 3–9% of files your tools actually open
while keeping local SSD usage under a hard LRU cap.

## 0. Ask before you start (agents: do this first)

If you are an agent following this guide, stop and ask the user before running anything:

1. **Is this for yourself or for your team?**
   - **Myself** → follow the *Personal / Bearer token* sections below.
   - **My team** → follow the *Team / Cloudflare Access* sections below.
2. **Which domain and Worker name should the backend use?** (e.g. `cache.example.com`, `my-cache`).
   The domain must be a zone on the user's Cloudflare account.

Do not pick an answer on the user's behalf; wait for their reply, then follow only the matching path.

## 1. Deploy your own backend (Cloudflare Workers + R2)

CloudCache deploys with the `cf` CLI (never `wrangler`).

### Personal / public instance (Bearer token auth)

```sh
npx cloudcache-cli create my-cache --domain cache.example.com
cd my-cache
bun install
bun run deploy

TOKEN=$(openssl rand -hex 32)
cf workers secrets update CLOUDCACHE_TOKEN --worker my-cache --type secret_text --text "$TOKEN"
```

### Team / internal instance behind Cloudflare Access

```sh
npx cloudcache-cli create team-cache --domain cache.internal.example.com --auth access
cd team-cache
bun install
bun run deploy
```

Attach a Cloudflare Access application to the domain allowing your team.

## 2. Install the CLI

```sh
cargo install cloudcache --locked
cloudcache --version
```

On Linux, make sure `/dev/fuse` and `fusermount3` are available for rootless FUSE mounts.

## 3. Configure this machine once

Each machine points at a single CloudCache backend stored in `~/.cloudcache/config.toml` (`0600`).

### Personal / Bearer token

```sh
cloudcache config set \
  --remote https://cache.example.com/api \
  --token "$TOKEN" \
  --max-cache-mb 51200
```

### Team / Cloudflare Access

```sh
cloudcache config set \
  --remote https://cache.internal.example.com/api \
  --access-app https://cache.internal.example.com \
  --max-cache-mb 51200
```

## 4. Install transparent shims

```sh
cloudcache shim install
export PATH="$HOME/.cloudcache/shims:$PATH"
```

Now run `pnpm install` or `bun install` normally:

- **Hit** (matching `HEAD /api/m/<tool>-<os>-<arch>-<lockhash>`): lazily mounts `./node_modules` via the shared background daemon in <2s without running the package manager.
- **Miss:** runs the real install once, packs + zstd-compresses `./node_modules`, and pushes it to R2 for every other worktree, machine, and teammate.

## 5. Inspect & troubleshoot

- `cloudcache status` — show active mounts, local LRU usage, and hit/miss counts.
- `cloudcache doctor --fix` — detect and clean up stale sockets or orphaned mounts after a crash/reboot.
- `cloudcache stop` — cleanly unmount all active mounts and stop the background daemon.
- Set `CLOUDCACHE_DISABLE=1` in any command to bypass shims temporarily.
