# RFD0003 - Usage Ledger, Retention, and Dashboard

- Feature Name: `ledger-retention-dashboard`
- Status: Implemented
- Author: `@leostera`
- Start Date: `2026-12-05`
- Updated: `2026-12-05`
- Mode: Proposal RFD

## Summary

Every CloudCache instance gets a single SQLite-backed Durable Object, the **ledger**, that records
which trees exist, which blobs each tree references, and when each tree was last used. The ledger
becomes the commit point for publishing and the source of truth for liveness: a tree that the
ledger does not know is a cache miss, even if its manifest object is still in R2. An hourly alarm
expires trees that have not been used for `retentionDays` (default 30), or the least recently used
trees when the bucket exceeds an optional `maxStorageGb` budget, and then deletes blobs that no
live tree references. The same ledger feeds a small dashboard served by the Worker at `/` that
shows how much space the instance uses, on which tools and trees, how often they hit, and what
the last collection freed.

## Motivation

Today nothing in R2 is ever deleted (`packages/cloudcache-cli/src/server/index.ts` has no delete
path). Each lockfile change publishes a new tree; most of its packs are shared with the previous
tree, but every upgraded package adds new packs, and old trees stay forever. A team that bumps
dependencies weekly grows the bucket without bound, pays for storage nobody reads, and has no way
to see what is in it.

Deleting is harder than it looks, because blobs are content-addressed and shared:

- A pack for `react@19.2.0` is referenced by every tree whose lockfile pins it. Deleting blobs by
  age would break live trees. R2 lifecycle rules count age from upload, not from last read, so
  they cannot be used for `b/`.
- `specs/publish-before-manifest.spock` proves that every blob named by a published manifest
  exists in R2. Any collector must keep that true while clients concurrently push, mount, and read.
- R2 has no conditional delete, so "delete this blob unless someone just uploaded it" cannot be
  expressed against R2 alone.

Operators also want to answer "what is using my bucket?" without listing R2 by hand.

## Goals

- Bounded storage: unused trees expire after a configurable retention window, optionally capped
  by a storage budget.
- Never break a live tree: the referential-integrity invariant holds under concurrent publishes,
  `/has` checks, uploads, mounts, and collection.
- A dashboard on the instance itself showing usage by tool and tree, hit rates, and collection
  history.
- No new infrastructure for operators to provision: the ledger ships inside the same Worker.

## Non-goals

- Per-user quotas or multi-tenant isolation inside one instance.
- Collecting the client's local LRU cache (already bounded, `specs/lru-eviction-safety.spock`).
- Making collection policy pluggable beyond the two knobs below.

## Guide-level explanation

### Mental model

- A **tree** is a published manifest (`m/<name>`), for example `pnpm-macos-aarch64-3f2a…`. It is
  a *root*: it keeps the blobs it references alive.
- A **blob** is a content-addressed pack or standalone file (`b/<blake3>`). It is alive while any
  live root references it, or while it is *fresh* (seen within the last 24 hours), which covers
  pushes that have uploaded blobs but not yet published their manifest.
- **Using** a tree means a client asked for it (`HEAD`/`GET /api/m/<name>`) and got it. The
  daemon re-asks every 6 hours for each tree it has mounted, so a mount that stays up for weeks
  keeps its tree alive.
- **Collection** runs every hour: expire stale roots, then delete blobs that are neither
  referenced nor fresh.

### Operator flow

```ts
// cloudflare.config.ts in the scaffolded project
worker: cloudcache({
  name: "team-cache",
  entrypoint,
  domain: "cache.example.com",
  auth: "access",
  retentionDays: 30,   // default
  maxStorageGb: 500,   // optional budget; LRU trees expire first when exceeded
}),
```

Open `https://cache.example.com/` to see the dashboard. Behind Cloudflare Access the browser is
already signed in; with token auth the browser asks for a password, which is the instance token
(any username).

### What the dashboard shows

- Stored bytes (packs, Bazel CAS, manifests), the policy, and the last collection run.
- Per tool (`pnpm`, `bun`, `npm`, `uv`, `bazel`): trees, bytes, hits and misses over 7 days.
- Per tree: size, bytes only that tree holds (what deleting it would free), hits, last used, and
  when it expires.
- Recent collection runs: roots expired, blobs deleted, bytes freed.

## Reference-level explanation

### Components

- `CloudCacheLedger` (`packages/cloudcache-cli/src/server/ledger.ts`): a SQLite Durable Object,
  one instance per Worker (`idFromName("ledger")`). It holds only metadata; bytes stay in R2.
- The Worker (`server/index.ts`) calls the ledger over RPC on publish, manifest reads, `/has`,
  and blob uploads. Blob `GET`s do not touch the ledger.
- `server/manifest.ts` decodes `CCFS0003` manifests (zstd via `fzstd`, workerd has no native
  zstd) so the Worker derives a tree's references from the authoritative artifact instead of
  trusting a client-supplied list.

### Schema

```sql
CREATE TABLE roots (
  kind TEXT NOT NULL,            -- 'tree' | 'action' (RFD0004)
  name TEXT NOT NULL,
  tool TEXT NOT NULL,            -- 'pnpm', 'uv', 'bazel', … (prefix of the tree name)
  bytes INTEGER NOT NULL,        -- manifest / action-result object size
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, name)
);
CREATE TABLE refs (
  kind TEXT NOT NULL, name TEXT NOT NULL,
  ns TEXT NOT NULL, hash TEXT NOT NULL,   -- ns: 'b' (blake3 packs) | 'cas' (Bazel sha256)
  PRIMARY KEY (kind, name, ns, hash)
) WITHOUT ROWID;
CREATE INDEX refs_by_blob ON refs (ns, hash);
CREATE TABLE blobs (
  ns TEXT NOT NULL, hash TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  state TEXT NOT NULL,           -- 'uploading' | 'live' | 'deleting'
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL,      -- last upload or /has confirmation
  PRIMARY KEY (ns, hash)
) WITHOUT ROWID;
CREATE TABLE daily (day TEXT, tool TEXT, hits INTEGER, misses INTEGER, PRIMARY KEY (day, tool));
CREATE TABLE gc_runs (started_at INTEGER PRIMARY KEY, finished_at INTEGER,
                      roots_expired INTEGER, blobs_deleted INTEGER, bytes_freed INTEGER);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
```

### Protocol

| Request | Ledger call | Behaviour |
| --- | --- | --- |
| `POST /api/has` | `has(ns, hashes)` | `live` blobs are reported present and their `seen_at` refreshed; `uploading`, `deleting`, and unknown blobs are reported missing. |
| `PUT /api/b/<h>` | `beginUpload` → R2 put → `finishUpload` | `beginUpload` waits for any in-flight deletion of `h`, then marks it `uploading` (or refreshes it if `live`). `finishUpload` marks it `live`. |
| `PUT /api/m/<name>` | R2 put → `publish(tree, refs)` | The Worker decodes the manifest into refs. `publish` atomically checks every ref is `live`, refreshes them, and upserts the root and its refs. Missing refs → `409` listing them. |
| `HEAD`/`GET /api/m/<name>` | `use(tree)` | Live root → refresh `last_used_at`, count a hit, serve from R2. Unknown root → count a miss, `404`. |

The ledger is the commit point: an R2 manifest without a ledger root is invisible, so a crash
between the R2 put and `publish` is a harmless miss.

### Collection (DO alarm, hourly)

1. Skip unless the ledger is *complete* (see Migration).
2. Expire roots with `last_used_at < now - retentionDays`. If `maxStorageGb` is set and live bytes
   exceed it, expire least recently used roots until under budget (at most 200 per run), skipping
   roots used within the last day: a mounted tree is always inside that window, so the budget can
   stay exceeded rather than break a mount. For each:
   delete the root and its refs in one synchronous SQL transaction, then delete the R2 object.
3. Select up to 1,000 blobs with no refs, `state != 'deleting'`, and `seen_at < now - 24h`. Mark
   them `deleting` synchronously, record an in-memory completion promise per hash, issue one batch
   R2 delete, then remove their rows and resolve the promises.
4. Record the run in `gc_runs`. Reschedule in one hour, or in one minute if a batch was full.

### Why the races are closed

The DO runs one JavaScript event at a time, so every state change below is a synchronous SQL
transaction; only R2 I/O interleaves.

- **Push in progress.** Uploaded-but-unpublished blobs are `seen_at`-fresh for 24 hours, and
  `publish` refreshes them. A push slower than 24 hours between upload and publish fails with
  `409` and is retried; it never publishes a broken tree.
- **`/has` then delete.** `/has` only reports `live` blobs present, and refreshes them, so a blob
  it reports present cannot be selected for 24 hours.
- **Delete then re-upload.** Once a blob is `deleting`, `/has` reports it missing. The re-upload's
  `beginUpload` awaits the deletion promise, so the client's R2 put lands after the R2 delete,
  never before. If the DO restarted mid-deletion (promise lost), `beginUpload` re-issues the
  delete itself before proceeding.
- **Expire then re-publish.** Root deletion is synchronous; a concurrent re-publish either lands
  before (and the condition `last_used_at < cutoff` no longer holds) or after (and recreates the
  root). If the collector's R2 delete of the manifest lands after a re-publish's R2 put, the root
  exists without its object: `GET` returns `404`, the client reinstalls and republishes.
- **Concurrent publishes of one name.** Each publish puts the object, then commits its references,
  so two clients with different contents (non-hermetic Bazel actions, non-reproducible installs)
  can leave one's object in R2 and the other's references in the ledger, and collection would
  delete blobs the served object references. The ledger binds a root's references to the R2 etag
  of the object they came from, and a lookup serves only that object; anything else is a miss.
  `specs/root-publish-race.spock` proves it, and its bug model is the unbound ledger.
- **Long-lived mounts.** The daemon refreshes mounted trees every 6 hours. Neither retention
  (at least one day) nor the budget (which skips roots used within the last day) can expire a
  tree in between. `specs/mount-retention.spock` proves this, and its bug models show that a
  plain-LRU budget and a retention shorter than the heartbeat each break a mount.

`specs/ledger-retention.spock` models `/has`, the split upload, publish, time passing, expiry,
and the split deletion, and proves `live_roots_reference_existing_blobs` and
`ledger_live_implies_r2` inductively. Its bug models show that uploads skipping the deletion
wait, and publishes that trust the client's `/has` results instead of re-checking the ledger,
each break an invariant. The grace period is not needed for safety, because `publish` re-checks;
it is what lets a normal push make progress while the collector runs.

### Migration of existing buckets

A new ledger records when it was created. On an empty bucket it is complete at once. Otherwise it
is *incomplete* until it has indexed the bucket. While incomplete, the alarm lists
`b/` and `m/` in pages of 1,000 (resuming from a cursor in `meta`), records blobs as `live`, and
decodes each manifest into a root with its refs. Requests during indexing fall back to R2: `/has`
and `publish` `HEAD` unknown blobs and record them, `use` `HEAD`s unknown manifests and accepts only those uploaded before the ledger was created
(anything newer went through `publish`, so a rejected publish never becomes visible). Collection
never runs while incomplete.

### Dashboard and auth

The Worker routes with Hono. `GET /` server-renders a React dashboard (`src/ui/Dashboard.tsx`)
from `ledger.stats()` with ui-sdk parts (Tabs, Meter, Segmented Control, Input, Button) and
hydrates it in the browser, so the tabs, the tree filter, and "Collect now" work without a page
reload. The hydration bundle and stylesheet (ui-sdk's `web.css` plus ours) are built into the
package as strings (`scripts/build-ui.mjs`) and served from `/_ui/app-<hash>.{js,css}` with
immutable caching, so a scaffolded instance needs no static-assets binding.

- `/` requires the same auth as `/api/*`. With token auth, the Worker also accepts
  `Authorization: Basic` with the token as the password, and answers unauthenticated requests to
  `/` and `/bazel/*` with a `Basic` challenge, so a browser prompts for it. `/api/health` and the
  static `/_ui/*` assets stay public.
- `GET /api/stats` returns the same data as JSON for monitoring.
- `POST /api/admin/collect` finishes indexing and runs a collection now. Admin requests must carry
  `x-cloudcache-request: 1`; browsers cannot add that header cross-site without a CORS preflight,
  so automatically attached Basic credentials cannot be used for cross-site request forgery.

### Load

Ledger traffic is one RPC per `/has` batch (150 hashes), two per uploaded blob, one per publish,
and one per manifest read. A cold push of the 194k-file monorepo tree is about 3,200 blob uploads,
roughly 6,400 small SQLite writes; a warm install is one call. Blob reads, the hot path, never
reach the ledger. Decoding a 4 MiB manifest costs on the order of 100 ms of CPU, which requires
the Workers Paid plan; the existing BLAKE3 verification of 4 MiB packs already does.

## Drawbacks

- One more moving part on the publish and lookup path; if the ledger is unavailable, publishes
  and lookups fail (clients fall back to running the real install).
- Every manifest lookup now costs a DO round trip.
- The Worker now depends on `fzstd` and on decoding `CCFS0003`, so the manifest format is shared
  between Rust and TypeScript.

## Rationale and alternatives

- **R2 lifecycle rules only.** Safe for `m/`, unsafe for shared `b/`, and they expire by upload
  age, not use. Rejected for blobs.
- **D1 instead of a DO.** Needs a separate resource and migrations, and D1 queries are not
  serialized with the collector, so the deletion races need extra locking. A DO gives
  single-threaded transactions for free.
- **Client-supplied reference lists.** Saves decoding manifests, but a client bug would silently
  delete live blobs. Deriving refs from the manifest keeps the server authoritative.
- **Reference counts instead of mark and sweep.** Cheaper per sweep, but every bug that misses a
  decrement leaks forever or deletes early. The ref table is small enough to query directly.
- **Do nothing.** Storage grows without bound and operators cannot see why.

## Prior art

- Bazel's disk cache GC and `bazel-remote` expire by least recent access with a size budget.
- Git's `gc` uses a grace period (`gc.pruneExpire`, two weeks) so objects from in-flight
  operations are not pruned; the 24-hour freshness window is the same idea.
- Nix's store GC marks from roots and protects paths of running builds with temporary roots,
  which is what the daemon heartbeat does for mounts.

## Unresolved questions

- A mount keeps its tree's *name* alive, not the version it mounted. If two publishes of one name
  with different contents commit around a mount, the mounted version's exclusive blobs are no
  longer referenced, and are collected after the grace window. Fixing it needs versioned roots
  (references keyed by etag, refreshed by heartbeats that send the version they mounted).
- Whether to expose the dashboard data as JSON for external monitoring.

## Future possibilities

- Per-tool retention windows.
- A "pin" action in the dashboard to keep a tree regardless of use.
