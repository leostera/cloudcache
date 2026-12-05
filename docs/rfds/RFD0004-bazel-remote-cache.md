# RFD0004 - Bazel Remote Cache

- Feature Name: `bazel-remote-cache`
- Status: Implemented
- Author: `@leostera`
- Start Date: `2026-12-05`
- Updated: `2026-12-05`
- Mode: Proposal RFD

## Summary

The CloudCache Worker also speaks Bazel's HTTP remote cache protocol under `/bazel/`. A team
points Bazel at `--remote_cache=https://cache.example.com/bazel` and gets a shared action cache
and CAS in the same R2 bucket, behind the same auth, collected by the same ledger (RFD0003):
action-cache entries are roots, CAS blobs are referenced blobs.

## Motivation

Bazel already knows exactly which outputs an action needs and addresses them by digest, so it
does not need CloudCache's lazy mounts. What teams lack is somewhere cheap and private to put a
remote cache. An instance they already deploy for `node_modules` can be that place, with
retention and a usage view included.

## Goals

- Unmodified Bazel works with `--remote_cache` pointed at the instance.
- CAS integrity is verified before anything is stored.
- Action results never reference outputs that were collected.

## Non-goals

- gRPC Remote Execution API or remote execution. A Worker cannot serve gRPC, and the HTTP cache
  covers the caching use case.
- Digest functions other than SHA-256.

## Guide-level explanation

```sh
# .bazelrc
build --remote_cache=https://cache.example.com/bazel
build --remote_header=Authorization=Bearer <token>   # token auth
build --remote_download_minimal                      # only download what is needed
```

Embedding credentials in the URL (`https://bazel:<token>@cache.example.com/bazel`) also works,
because Bazel sends them as Basic auth. Behind Cloudflare Access, use a service token with
`--remote_header=CF-Access-Client-Id=…` and `--remote_header=CF-Access-Client-Secret=…`.

## Reference-level explanation

### Protocol, as implemented by Bazel

From `src/main/java/com/google/devtools/build/lib/remote/http/` in Bazel:

- `GET` and `PUT` `<base>/ac/<hash>` and `<base>/cas/<hash>` (`AbstractHttpHandler.constructPath`).
- No `HEAD`: `HttpCacheClient.findMissingDigests` reports every digest missing, so Bazel uploads
  every output after every executed action.
- Uploads succeed on `200`, `201`, `202`, or `204`; downloads succeed only on `200`, and `404` is
  a miss.
- URL user info is sent as `Authorization: Basic`.

### Storage and verification

- `PUT /bazel/cas/<sha256>` streams the body to R2 at `bazel/cas/<sha256>` with R2's `sha256`
  put option; R2 rejects a mismatch and stores nothing, which the Worker turns into `400`. Bodies
  are never buffered. Size is limited by the plan's request body limit (100 MB on Free and Pro).
  The upload goes through `beginUpload`/`finishUpload` exactly like `b/` blobs.
- `GET /bazel/cas/<sha256>` reads R2 directly. Content is self-verifying, so the ledger is not
  consulted.
- `PUT /bazel/ac/<sha256>` decodes the body as an `ActionResult` (minimal protobuf decoder in
  `server/reapi.ts`) and collects its references: `output_files[].digest` (field 2 → 2),
  `stdout_digest` (6), `stderr_digest` (8), and every `FileNode.digest` inside the `Tree` named
  by `output_directories[].tree_digest` (3 → 3), plus the tree blob itself. Zero-size digests are
  skipped; Bazel never uploads empty blobs. The object is stored at `bazel/ac/<sha256>` and
  published as a root of kind `action`. An undecodable body is `400`. A result referencing CAS
  blobs that are not live is `409`, which Bazel logs as an upload warning.
- `GET /bazel/ac/<sha256>` calls `use(action)`; a live root is served, anything else is `404`.

Because an action root pins every output it references, collection can never leave an action
result pointing at a deleted output, so `--remote_download_minimal` builds do not hit "lost
inputs" from this cache.

### Retention

Action roots expire after `retentionDays` without a hit, like trees. CAS blobs are deleted when no
live action references them and they are not fresh. On the dashboard, actions appear under the
tool `bazel`.

## Drawbacks

- Bazel re-uploads every output after each executed action, so the ledger sees two RPCs per
  output. That is the price of not having `HEAD` in Bazel's HTTP client.
- Decoding trees on action upload costs one extra R2 read per output directory.

## Rationale and alternatives

- **Separate Worker or bucket for Bazel.** More to deploy and no shared retention or dashboard.
- **Trust action results without tracking references.** Simpler, but collection would then need
  Bazel's eviction retries to cope with missing outputs. Tracking references makes the cache
  correct without relying on client retries.

## Prior art

- `bazel-remote` validates action results against the CAS before serving them and uses an LRU
  size budget.
- Bazel's own disk cache GC (`--experimental_disk_cache_gc_max_size`) is LRU by size.

## Unresolved questions

- Whether to support `--digest_function=blake3`, which Bazel supports and which would match
  CloudCache's own hashing; R2 cannot verify BLAKE3 on put, so it would need buffering.
