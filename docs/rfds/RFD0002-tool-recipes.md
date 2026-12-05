# RFD0002 - Built-in Tool Recipes

- Feature Name: `tool-recipes`
- Status: Implemented
- Author: `@leostera`
- Start Date: `2026-12-05`
- Updated: `2026-12-05`
- Mode: Proposal RFD

## Summary

Replace the hardcoded Node handling in `crates/cloudcache/src/shim.rs` with a small, closed set
of built-in **recipes**. A recipe says which command to intercept, which files and environment
probes determine the result, which directory to cache, and what to fix up after mounting. Ship
recipes for `pnpm`, `bun`, `npm`, and `uv`, and include environment probes (Node ABI, Python tag
and platform) in every cache key.

## Motivation

`lockfile_manifest_name` maps a tool to lockfiles, `sync_node_modules` always caches
`./node_modules`, and `install_shims` writes shims only for `pnpm` and `bun` (the map lists `npm`
and `cargo`, but neither gets a caching shim). Adding a tool means touching all three places.

The cache key is also incomplete: `<tool>-<os>-<arch>-<blake3(lockfile)>` ignores the runtime. A
`node_modules` with native add-ons built for Node 22 is served to Node 24, and a Python venv built
for 3.12 would be served to 3.13.

## Goals

- One place that defines each supported tool.
- Keys that change whenever the cached directory would differ.
- `uv` support, including venvs shared across machines.

## Non-goals

- User-defined recipes or a configuration file. The set is compiled in.
- Bazel (RFD0004) and Cargo `target/` (RFD0001 explains why it stays on native disk).

## Guide-level explanation

| Recipe | Intercepts | Key files | Probes | Cached dir | After mount |
| --- | --- | --- | --- | --- | --- |
| `pnpm` | `pnpm install`/`i` with `--frozen-lockfile`, `--prefer-offline`, `--ignore-scripts` | `pnpm-lock.yaml` | Node ABI | `node_modules` | — |
| `bun` | `bun install`/`i` with the same flags | `bun.lock`, `bun.lockb` | Node ABI | `node_modules` | — |
| `npm` | `npm ci`, `npm install`/`i` with `--ignore-scripts`, `--prefer-offline` | `package-lock.json` | Node ABI | `node_modules` | — |
| `uv` | `uv sync` with `--frozen`, `--locked` | `uv.lock` | Python cache tag and platform | `.venv` | relink the interpreter |

`cloudcache shim install` writes a shim for every recipe. The key keeps its shape,
`<tool>-<os>-<arch>-<hash16>`, but the hash now covers the key files and the probe output.

### uv

On a miss, CloudCache creates the venv with `uv venv --relocatable` before running the real
`uv sync`, so console scripts use relative paths. On a hit, it mounts `.venv` and runs
`uv venv --allow-existing --relocatable --python <version> .venv`, which rewrites `pyvenv.cfg`
and the `bin/python` links to the local interpreter (into the mount's copy-on-write layer) while
keeping `site-packages`. A teammate whose interpreter lives under a different home directory
still gets a working venv.

## Reference-level explanation

```rust
pub struct Recipe {
    pub tool: &'static str,
    pub intercept: Intercept,          // subcommands + flags that keep it a "bare" install
    pub key_files: &'static [&'static str],
    pub probe: Probe,                  // Probe::NodeAbi | Probe::Python
    pub output_dir: &'static str,
    pub prepare: Prepare,              // before the real install on a miss
    pub after_mount: AfterMount,       // after a hit
}
pub const RECIPES: &[Recipe] = &[PNPM, BUN, NPM, UV];
```

- `Probe::NodeAbi` runs `node -p process.versions.modules`; without Node the probe value is
  `no-node`, so machines with and without Node never share a tree.
- `Probe::Python` runs `uv python find`, then that interpreter with
  `import sys, sysconfig; print(sys.implementation.cache_tag, sysconfig.get_platform())`.
- Key hash: `blake3(key_file_name \0 key_file_bytes \0 probe_value)`, first 16 hex characters.
- The shim script is generated from `intercept`; anything not matching runs the real tool.
- `cloudcache sync --tool <tool>` looks the recipe up and fails with the list of known tools if
  it does not exist.

Changing the key invalidates every existing tree once; old trees expire under RFD0003.

If a hit cannot be used (the mount fails, or the fixup fails), the mount is undone and the
install runs for real. A venv that already exists and was not created relocatable is used but not
published.

## Drawbacks

- Probes add one short subprocess per install.
- On Linux the FUSE layer does not implement `symlink` or `rename` yet, so the `uv` fixup fails
  there and every `uv` hit falls back to a real install. macOS (NFSv3) supports both.
- The `uv` fixup depends on `uv venv --allow-existing` keeping installed packages, which is uv's
  documented behaviour but not something CloudCache controls.

## Rationale and alternatives

- **Config-defined recipes.** More flexible, but every recipe needs code-level care (fixups,
  relocatability), and a closed set keeps keys correct.
- **Cache uv's global cache instead of `.venv`.** uv hardlinks or clones out of its cache, which
  fails across filesystems and falls back to copying every file, losing laziness.
- **Key on the interpreter path.** Simple, but teammates would never share; the fixup makes the
  path irrelevant.

## Unresolved questions

- Whether `yarn` deserves a recipe; Plug'n'Play changes what "the cached directory" is.
