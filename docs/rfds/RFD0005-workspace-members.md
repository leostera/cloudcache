# RFD0005 - Workspace Members

- Feature Name: `workspace-members`
- Status: Implemented
- Author: `@leostera`
- Start Date: `2026-12-05`
- Updated: `2026-12-05`
- Mode: Proposal RFD

## Summary

A pnpm, npm or bun workspace install writes `node_modules` directories inside workspace members,
not only at the project root. Cache those directories with the root tree, under a reserved
directory, and copy them into place on a hit. Read the members from the lockfile, and change the
key schema so trees from 0.2 are never served to 0.3 clients.

## Motivation

[Issue #2](https://github.com/leostera/cloudcache/issues/2): on a clean checkout of a pnpm
workspace, a hit mounted the root `node_modules` and reported success, but members could not
resolve their own dependencies (`Cannot find module 'is-odd'`, `ERR_MODULE_NOT_FOUND` for
`zimmerframe` in Svelte). The install had looked complete; the failure surfaced later, in
whatever ran from inside a member.

All three Node package managers write into members:

| Tool | What lands in `<member>/node_modules` |
| --- | --- |
| pnpm (isolated, the default) | relative symlinks to the member's direct dependencies in `node_modules/.pnpm`, workspace sibling links, `.bin` |
| bun (isolated) | the same, into `node_modules/.bun` |
| npm | real copies of versions that conflict with the hoisted ones |

The npm case fails silently: the member resolves the hoisted version instead of the one it asked
for.

A second pnpm symptom from the same issue: `pnpm run` and `pnpm exec` check dependencies first
when `verifyDepsBeforeRun` is set, and start an install when they find them outdated, which over a
lazy mount took more than 90 seconds. Members without their `node_modules` are outdated. pnpm also
records every workspace project's absolute path, and when it last validated them, in
`node_modules/.pnpm-workspace-state-v1.json`; versions before 12 treat a checkout at another path
as outdated.

## Goals

- A hit gives every workspace member the same `node_modules` a native install would.
- `pnpm run`/`exec` from a member after a hit does not reinstall.
- One key, one tree, one lease and one retention record per install, as before.

## Non-goals

- Members outside the project directory (`../shared` in a lockfile): their directories belong to
  another checkout.
- Workspace support for bun's binary `bun.lockb`, which CloudCache cannot read.

## Guide-level explanation

Nothing changes for users: `pnpm install`, `bun install` and `npm ci` in a workspace now hit with
every member restored. The shim reports it:

```text
cloudcache: MISS pnpm-macos-aarch64-…
cloudcache: packing + pushing ./node_modules and 3 workspace members as pnpm-macos-aarch64-…
…
cloudcache: HIT pnpm-macos-aarch64-… -> lazy mounting ./node_modules
cloudcache: restored node_modules for 3 workspace members
```

## Reference-level explanation

**Members.** Read from the lockfile that keys the tree: pnpm's top-level `importers` keys, npm's
`packages` keys that have no `node_modules` component, and bun's `workspaces` keys (`bun.lock` is
JSON with comments and trailing commas). The root (`.` or `""`) and paths that are absolute or
contain `..` are skipped. The lockfile is exact: these are the directories this install writes,
whatever else the checkout contains (committed fixtures named `node_modules`, unrelated nested
projects).

**Miss.** After the real install, each member's `node_modules` that exists is grafted into the
tree at `.cloudcache-workspace/<member>/node_modules`, via `ingest_dir_with_grafts`. With
`bun.lockb`, a project whose members have `node_modules` is not published at all, since the tree
would be incomplete.

**Hit.** After mounting the root tree, each stored member directory is copied out of the mount
into `<member>/node_modules` (to a temporary sibling, then renamed over what was there). A copy,
not a symlink into the mount: the member's links are relative (`../../../node_modules/.pnpm/…`)
and must resolve from the member's location. Link-only members need no copy workers. For bulk
members, up to eight workers copy a batch of at most 256 regular files into a private stage;
a failed batch is never published. If a
stored member is missing from the checkout, or the copy fails, the mount is undone and the real
install runs.

**pnpm state.** If the root tree has `.pnpm-workspace-state-v1.json`, its project paths are
rewritten from the original root (the shortest recorded path, a prefix of all others) to this
checkout, and `lastValidatedTimestamp` is set to now. The file is in the mount's copy-on-write
layer. pnpm 12 recognises a relocated workspace on its own; earlier versions compare the recorded
paths and reinstall. Either way, what makes pnpm consider a hit outdated, and start an install
before `run` or `exec`, is a member without its `node_modules`, which the restore prevents. At
worst pnpm re-checks the lockfile's contents and refreshes the timestamp, which is quick.

**Key schema.** Keys now hash a schema version (`KEY_SCHEMA = "3"`) before the lockfile name. A
0.2 tree of a workspace has no member directories, so 0.3 must not find it: every existing tree
misses once.

## Drawbacks

- The reserved `node_modules/.cloudcache-workspace` directory is visible in the mounted tree. Node
  resolution never looks there, and package managers ignore unknown dot directories.
- npm members with many conflicting versions hold real packages, which are copied (and so fetched)
  in full on a hit rather than lazily.
- The key change costs one rebuild of every tree.

## Rationale and alternatives

- **Mount each member separately.** Correct, but one NFS or FUSE mount per member (dozens in a
  large monorepo), each with its own lease and retention record.
- **Separate tree for members.** Two roots per install that can expire independently; a hit would
  have to treat either missing as a miss.
- **Discover members by walking the checkout before and after the install.** Misses member
  directories that existed before (an earlier native install), publishing an incomplete tree to
  everyone, and captures unrelated directories.
- **Decline hits for workspaces.** Safe, but gives up the cache for exactly the repositories that
  benefit most.

## Unresolved questions

- pnpm also records the store directory in `node_modules/.modules.yaml`; a machine with a different
  store path has not shown problems, but is not tested.
