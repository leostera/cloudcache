// Regression tests for root publish / GC expiry / reindex / lookup races in CloudCacheLedger
// and Worker root routes (serveRoot, publishRoot, runCollection, reindexStep).

import { DatabaseSync } from "node:sqlite";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import type {
  R2BucketLike,
  R2MultipartUploadLike,
  R2ObjectLike,
} from "../packages/cloudcache-cli/dist/server/types.js";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject<E = unknown> {
    ctx: unknown;
    env: E;
    constructor(ctx: unknown, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const { default: app, CloudCacheLedger } = await import("../packages/cloudcache-cli/dist/server/index.js");

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 2));
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for interleaving point");
    await new Promise((r) => setTimeout(r, 1));
  }
}

async function toBytes(value: ReadableStream | ArrayBuffer | ArrayBufferView | string): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) {
    const out = new Uint8Array(value.byteLength);
    out.set(value);
    return out;
  }
  if (ArrayBuffer.isView(value)) {
    const out = new Uint8Array(value.byteLength);
    out.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return out;
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  const chunks: Uint8Array[] = [];
  const reader = (value as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { value: chunk, done } = await reader.read();
    if (done) break;
    chunks.push(chunk);
  }
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Encodes a minimal valid CCFS0003 raw manifest containing one non-empty file referencing `blobHex`. */
function encodeManifest(blobHex: string, fileSize = 10): Uint8Array<ArrayBuffer> {
  const name = new TextEncoder().encode("index.js");
  const total = 16 + 28 + 4 + name.byteLength + 1 + 32 + 1 + 16;
  const buf = new ArrayBuffer(total);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  bytes.set(new TextEncoder().encode("CCFS0003"), 0);
  view.setBigUint64(8, 1n, true);
  let at = 16;
  view.setBigUint64(at, 2n, true);
  view.setBigUint64(at + 8, 1n, true);
  view.setUint32(at + 16, 0o644, true);
  at += 28;
  view.setUint32(at, name.byteLength, true);
  at += 4;
  bytes.set(name, at);
  at += name.byteLength;
  bytes[at++] = 1; // TAG_FILE
  for (let i = 0; i < 32; i++) {
    bytes[at + i] = parseInt(blobHex.slice(i * 2, i * 2 + 2), 16);
  }
  at += 32;
  bytes[at++] = 0; // raw encoding
  view.setBigUint64(at, 0n, true);
  view.setBigUint64(at + 8, BigInt(fileSize), true);
  return bytes;
}

/** Encodes a minimal Bazel ActionResult protobuf with stdout_digest = sha256Hex (field 6). */
function encodeActionResult(sha256Hex: string, size = 10): Uint8Array<ArrayBuffer> {
  const hashBytes = new TextEncoder().encode(sha256Hex);
  const digest = [0x0a, hashBytes.length, ...hashBytes, 0x10, size];
  return new Uint8Array([0x32, digest.length, ...digest]);
}

type PendingOp = { key: string; gate: Deferred<void> };

function createHarness(preseed?: Array<{ key: string; bytes: Uint8Array<ArrayBuffer> }>) {
  const db = new DatabaseSync(":memory:");
  const r2 = new Map<string, { bytes: Uint8Array<ArrayBuffer>; etag: string }>();
  let etagSeq = 1;
  if (preseed) {
    for (const item of preseed) {
      r2.set(item.key, { bytes: item.bytes, etag: `etag-${etagSeq++}` });
    }
  }

  let pauseRootDeletes = false;
  let pauseRootGets = false;
  const pendingRootDeletes: PendingOp[] = [];
  const pendingRootGets: PendingOp[] = [];

  const unusedMp = (): R2MultipartUploadLike => {
    throw new Error("unused");
  };

  const bucket: R2BucketLike = {
    async head(key: string) {
      const e = r2.get(key);
      return e ? { key, size: e.bytes.byteLength, etag: e.etag } : null;
    },
    async get(key: string) {
      const snapshot = r2.get(key);
      if (pauseRootGets && key.startsWith("m/")) {
        const gate = deferred<void>();
        pendingRootGets.push({ key, gate });
        await gate.promise;
      }
      if (!snapshot) return null;
      return {
        key,
        size: snapshot.bytes.byteLength,
        etag: snapshot.etag,
        body: new ReadableStream({
          start(c) {
            c.enqueue(snapshot.bytes);
            c.close();
          },
        }),
        async arrayBuffer() {
          return snapshot.bytes.buffer.slice(0);
        },
      };
    },
    async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string) {
      const bytes = await toBytes(value);
      const etag = `etag-${etagSeq++}`;
      r2.set(key, { bytes, etag });
      return { key, size: bytes.byteLength, etag } satisfies R2ObjectLike;
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      if (pauseRootDeletes && list.some((k) => k.startsWith("m/") || k.startsWith("bazel/ac/"))) {
        const gate = deferred<void>();
        pendingRootDeletes.push({ key: list.join(","), gate });
        await gate.promise;
      }
      for (const k of list) r2.delete(k);
    },
    async list(options: { prefix: string; limit?: number; cursor?: string }) {
      const objects = [...r2.entries()]
        .filter(([k]) => k.startsWith(options.prefix))
        .map(([key, e]) => ({ key, size: e.bytes.byteLength, etag: e.etag, uploaded: new Date() }));
      return { objects, truncated: false };
    },
    async createMultipartUpload() {
      return unusedMp();
    },
    resumeMultipartUpload() {
      return unusedMp();
    },
  };

  const sql = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      let rows: T[] = [];
      if (bindings.length === 0 && trimmed.replace(/;+\s*$/, "").includes(";")) {
        db.exec(trimmed);
      } else {
        const stmt = db.prepare(trimmed);
        const isSelect = /^(SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
        if (isSelect) rows = stmt.all(...(bindings as never[])) as T[];
        else stmt.run(...(bindings as never[]));
      }
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
          return rows[0]!;
        },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };

  let initPromise: Promise<void> = Promise.resolve();
  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        return fn();
      },
      async setAlarm() {},
      async getAlarm() {
        return null;
      },
    },
    blockConcurrencyWhile(fn: () => Promise<void>) {
      initPromise = fn();
    },
  };

  const TOKEN = "cc_root_race_token";
  const ledgerEnv = {
    BUCKET: bucket,
    CLOUDCACHE_TEST_CLOCK: "1",
    CLOUDCACHE_TEST_GRACE_MS: "1000",
    RETENTION_DAYS: "1",
  };
  const ledger = new CloudCacheLedger(ctx as never, ledgerEnv);
  const env = {
    ...ledgerEnv,
    CLOUDCACHE_TOKEN: TOKEN,
    LEDGER: {
      idFromName: (name: string) => name,
      get: () => ledger,
    },
  };

  const req = (path: string, init: RequestInit = {}) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        ...init,
        headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
      }),
      env as never,
    );

  return {
    ready: () => initPromise,
    db,
    r2,
    ledger,
    req,
    setPauseRootDeletes: (v: boolean) => {
      pauseRootDeletes = v;
    },
    setPauseRootGets: (v: boolean) => {
      pauseRootGets = v;
    },
    pendingRootDeletes,
    pendingRootGets,
    close: () => db.close(),
  };
}

let activeClose: (() => void) | null = null;
afterEach(() => {
  activeClose?.();
  activeClose = null;
});

describe("ledger root lifecycle races", () => {
  test("serveRoot returning 404 (etag mismatch or missing object) must not record a hit or refresh last_used_at", async () => {
    const h = createHarness();
    activeClose = h.close;
    await h.ready();

    const blob = new TextEncoder().encode("cas-blob-v1");
    const blobHash = bytesToHex(blake3(blob));
    const acHash = "a".repeat(64);
    const acBody = encodeActionResult(blobHash, blob.byteLength);

    h.r2.set(`bazel/cas/${blobHash}`, { bytes: blob, etag: "cas-1" });
    { const gen = await h.ledger.beginUpload("cas", blobHash); h.ledger.finishUpload("cas", blobHash, blob.byteLength, gen); }
    expect((await h.req(`/bazel/ac/${acHash}`, { method: "PUT", body: acBody })).status).toBe(200);

    const before = h.db
      .prepare("SELECT last_used_at, hits FROM roots WHERE kind = 'action' AND name = ?")
      .get(acHash) as { last_used_at: number; hits: number };
    h.ledger.advanceClock(12 * 60 * 60 * 1000);
    h.r2.set(`bazel/ac/${acHash}`, { bytes: acBody, etag: "different-etag" });

    // GET returns 404 because R2's etag does not match the committed root's etag.
    expect((await h.req(`/bazel/ac/${acHash}`, { method: "GET" })).status).toBe(404);

    // A 404 miss MUST NOT count as a hit or refresh last_used_at.
    const after = h.db
      .prepare("SELECT last_used_at, hits FROM roots WHERE kind = 'action' AND name = ?")
      .get(acHash) as { last_used_at: number; hits: number };
    expect(after.hits).toBe(before.hits);
    expect(after.last_used_at).toBe(before.last_used_at);
  });

  test("re-publishing a root while GC is deleting its expired R2 object must not lose the new root", async () => {
    const h = createHarness();
    activeClose = h.close;
    await h.ready();

    const blob = new TextEncoder().encode("cas-blob-gc");
    const blobHash = bytesToHex(blake3(blob));
    const acHash = "b".repeat(64);
    const acBody = encodeActionResult(blobHash, blob.byteLength);

    h.r2.set(`bazel/cas/${blobHash}`, { bytes: blob, etag: "cas-1" });
    { const gen = await h.ledger.beginUpload("cas", blobHash); h.ledger.finishUpload("cas", blobHash, blob.byteLength, gen); }
    expect((await h.req(`/bazel/ac/${acHash}`, { method: "PUT", body: acBody })).status).toBe(200);

    // Age past retention so collect() expires the root, and pause its R2 delete.
    h.ledger.advanceClock(2 * 24 * 60 * 60 * 1000);
    h.setPauseRootDeletes(true);
    const collectPromise = h.ledger.collect();
    await waitUntil(() => h.pendingRootDeletes.length === 1);

    // Re-publish the same root name while GC's R2 delete is in flight.
    h.r2.set(`bazel/cas/${blobHash}`, { bytes: blob, etag: "cas-2" });
    { const gen = await h.ledger.beginUpload("cas", blobHash); h.ledger.finishUpload("cas", blobHash, blob.byteLength, gen); }
    const republishPromise = h.req(`/bazel/ac/${acHash}`, { method: "PUT", body: acBody });
    await settle();

    // Release GC's R2 delete and let both finish.
    h.pendingRootDeletes.shift()!.gate.resolve();
    const [republishResp] = await Promise.all([republishPromise, collectPromise]);
    expect(republishResp.status).toBe(200);

    // The newly published root MUST still serve 200.
    expect((await h.req(`/bazel/ac/${acHash}`, { method: "HEAD" })).status).toBe(200);
  });

  test("a 409-rejected publish rollback must not delete a concurrently committed valid root", async () => {
    const h = createHarness();
    activeClose = h.close;
    await h.ready();

    const validBlob = "1".repeat(64);
    const missingBlob = "f".repeat(64);
    const acHash = "c".repeat(64);

    h.r2.set(`bazel/cas/${validBlob}`, { bytes: new TextEncoder().encode("ok"), etag: "cas-valid" });
    { const gen = await h.ledger.beginUpload("cas", validBlob); h.ledger.finishUpload("cas", validBlob, 2, gen); }

    const invalidBody = encodeActionResult(missingBlob, 10);
    const validBody = encodeActionResult(validBlob, 2);

    // Publisher 1 writes an invalid ActionResult (missingBlob -> will 409) and pauses on rollback delete.
    h.setPauseRootDeletes(true);
    const pub1Promise = h.req(`/bazel/ac/${acHash}`, { method: "PUT", body: invalidBody });
    await waitUntil(() => h.pendingRootDeletes.length === 1);

    // While Publisher 1's rollback delete is in flight, Publisher 2 publishes a valid ActionResult.
    const pub2Promise = h.req(`/bazel/ac/${acHash}`, { method: "PUT", body: validBody });
    await settle();

    // Release Publisher 1's rollback delete and wait for both publishes.
    h.pendingRootDeletes.shift()!.gate.resolve();
    const [pub1Resp, pub2Resp] = await Promise.all([pub1Promise, pub2Promise]);
    expect(pub1Resp.status).toBe(409);
    expect(pub2Resp.status).toBe(200);

    // Publisher 2's committed root MUST still exist and serve 200.
    expect((await h.req(`/bazel/ac/${acHash}`, { method: "GET" })).status).toBe(200);
  });

  test("reindexStep must not clobber a concurrently published newer root with a stale manifest", async () => {
    const oldBlob = new TextEncoder().encode("old-blob-v1");
    const oldBlobHash = bytesToHex(blake3(oldBlob));
    const oldManifest = encodeManifest(oldBlobHash, oldBlob.byteLength);

    const newBlob = new TextEncoder().encode("new-blob-v2");
    const newBlobHash = bytesToHex(blake3(newBlob));
    const newManifest = encodeManifest(newBlobHash, newBlob.byteLength);

    // Pre-existing bucket (so ledger starts incomplete and needs reindexing).
    const h = createHarness([
      { key: `b/${oldBlobHash}`, bytes: oldBlob },
      { key: "m/pnpm-app", bytes: oldManifest },
    ]);
    activeClose = h.close;
    await h.ready();

    // First alarm() indexes blobs ("b" phase).
    await h.ledger.alarm();

    // Second alarm() starts indexing manifests ("m" phase); pause BUCKET.get("m/pnpm-app")
    // after it has snapshotted the OLD manifest.
    h.setPauseRootGets(true);
    const reindexPromise = h.ledger.alarm();
    await waitUntil(() => h.pendingRootGets.length === 1);

    // While reindex is mid-fetch, a live client uploads newBlob and publishes the NEW manifest!
    expect((await h.req(`/api/b/${newBlobHash}`, { method: "PUT", body: newBlob })).status).toBe(200);
    expect((await h.req("/api/m/pnpm-app", { method: "PUT", body: newManifest })).status).toBe(200);

    // Now reindex resumes with the stale oldManifest snapshot!
    h.setPauseRootGets(false);
    h.pendingRootGets.shift()!.gate.resolve();
    await reindexPromise;

    // The newer live root MUST still serve 200 (not 404 from stale etag clobber!) and reference newBlob!
    expect((await h.req("/api/m/pnpm-app", { method: "GET" })).status).toBe(200);
    const refs = h.db
      .prepare("SELECT hash FROM refs WHERE kind = 'tree' AND name = 'pnpm-app'")
      .all() as { hash: string }[];
    expect(refs.map((r) => r.hash)).toEqual([newBlobHash]);
  });
});
