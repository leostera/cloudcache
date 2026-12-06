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
3. **Where should the backend project live?** The backend is a small project you deploy and
   update over time, so keep it in Git rather than a throwaway directory:
   - **An existing infrastructure repo** (if you know of one, suggest it by path) → scaffold it
     into a subdirectory such as `cloudcache/` and commit it there.
   - **A new Git repo** → scaffold it into its own directory, `git init`, and commit.

Do not pick an answer on the user's behalf; wait for their reply, then follow only the matching path.

## 1. Deploy your own backend (Cloudflare Workers + R2)

CloudCache deploys with the `cf` CLI (never `wrangler`).

`cloudcache-cli create <directory>` scaffolds the backend into `<directory>`, and `--name` sets the
Worker name. Commit the scaffolded project before deploying, and redeploy from that repo later.

- **New repo:** run the commands below as shown, then `git init && git add -A && git commit -m "Add CloudCache backend"`
  inside the new directory.
- **Existing infrastructure repo:** run `create` from the repo root with a subdirectory and an
  explicit name, e.g. `npx cloudcache-cli create cloudcache --name my-cache --domain cache.example.com`,
  then commit that subdirectory.

### Personal / public instance (Bearer token auth)

```sh
npx cloudcache-cli create my-cache --domain cache.example.com
cd my-cache
bun install
bun run deploy

# Generate the cache token once and save it in your password manager: every machine uses it.
TOKEN=$(openssl rand -hex 32)
cf workers secrets update CLOUDCACHE_TOKEN --worker my-cache --type secret_text --text "$TOKEN"
```

Never print the token. Keep `$TOKEN` in the same shell for step 3, or save it in a password manager.

### Team / internal instance behind Cloudflare Access

```sh
First create a self-hosted Cloudflare Access application for the domain, allowing your team, plus
a service token for CI and Bazel. Note your team domain (`<team>.cloudflareaccess.com`) and the
application's **Application Audience (AUD) tag** from its Overview tab. Then:

```sh
npx cloudcache-cli create team-cache --domain cache.internal.example.com --auth access \
  --access-team <team>.cloudflareaccess.com --access-aud <AUD tag>
cd team-cache
bun install
bun run deploy
```

The Worker verifies the Access token on every request, so it stays closed even if someone reaches
it without going through Access. Without the two Access values the config refuses to deploy.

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

On another machine, run only this command with the saved token. Generating a new token replaces
the Worker's secret and disconnects every machine already set up.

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

Now install dependencies normally. The shims intercept installs that follow the lockfile exactly:

| Tool | Command | Lockfile | Cached directory |
| --- | --- | --- | --- |
| pnpm | `pnpm install` (`--frozen-lockfile`) | `pnpm-lock.yaml` | `node_modules` |
| bun | `bun install` (`--frozen-lockfile`) | `bun.lock` / `bun.lockb` | `node_modules` |
| npm | `npm ci` / `npm install` | `package-lock.json` | `node_modules` |
| uv | `uv sync` (`--frozen` / `--locked`) | `uv.lock` | `.venv` |

- **Hit:** lazily mounts the cached directory via the shared background daemon in under 2s without running the tool. For uv, CloudCache then points the venv at your local Python.
- **Miss:** runs the real install once, packs + zstd-compresses the directory, and pushes it to R2 for every other worktree, machine, and teammate.

Workspaces work too: members' own `node_modules` directories are cached with the root tree and
restored on a hit. The cache key covers the lockfile and the runtime (Node ABI, or Python version and platform), so a tree built for one runtime is never served to another.

## 5. Dashboard and retention

Open the instance's root URL (e.g. `https://cache.example.com/`) to see storage by tool and tree,
hit rates, and collection runs. Behind Cloudflare Access you are already signed in; with token
auth the browser asks for a password, which is the token (any username).

Trees unused for 30 days are deleted automatically, together with blobs no remaining tree uses.
To change that, set options in the backend's `cloudflare.config.ts` and redeploy:

```ts
worker: cloudcache({
  // ...
  retentionDays: 14,   // default 30
  maxStorageGb: 200,   // optional: least recently used trees go first past this,
                       // except trees used within the last day (mounted ones)
}),
```

## 6. Optional: Bazel remote cache

The same backend is a Bazel HTTP remote cache. Add to `.bazelrc`:

```sh
build --remote_cache=https://cache.example.com/bazel
build --remote_header=Authorization=Bearer <token>   # token auth
build --remote_download_minimal
```

Behind Cloudflare Access, use a service token instead:
`--remote_header=CF-Access-Client-Id=<id> --remote_header=CF-Access-Client-Secret=<secret>`.

## 7. Inspect & troubleshoot

- `cloudcache status` — show active mounts, local LRU usage, and hit/miss counts.
- `cloudcache doctor --fix` — detect and clean up stale sockets or orphaned mounts after a crash/reboot.
- `cloudcache stop` — cleanly unmount all active mounts and stop the background daemon.
- Set `CLOUDCACHE_DISABLE=1` in any command to bypass shims temporarily.
