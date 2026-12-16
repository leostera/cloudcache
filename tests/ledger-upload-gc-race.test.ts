// Regression tests for upload-vs-GC races in CloudCacheLedger and Worker upload routes.
// Verifies the two core invariants of specs/ledger-retention.spock:
// 1. A blob reported `live` by the ledger exists in R2 (`ledger_live_implies_r2`).
// 2. A live root only references blobs that exist in R2 (`live_roots_reference_existing_blobs`).

import { DatabaseSync } from "node:sqlite";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import type {
  R2BucketLike,
  R2MultipartUploadLike,
  R2ObjectLike,
  R2UploadedPartLike,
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

if (typeof (globalThis as Record<string, unknown>).FixedLengthStream === "undefined") {
  (globalThis as Record<string, unknown>).FixedLengthStream = class FixedLengthStream extends TransformStream {
    constructor(_size: number) {
      super();
    }
  };
}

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

async function toBytes(value: ReadableStream | ArrayBuffer | ArrayBufferView | string): Promise<Uint8Array> {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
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

type PendingDelete = { keys: string[]; gate: Deferred<void> };
type PendingPut = { key: string; bytes: Uint8Array; gate: Deferred<void> };

function createHarness() {
  const db = new DatabaseSync(":memory:");
  const r2 = new Map<string, { bytes: Uint8Array; etag: string }>();
  const mpUploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  let etagSeq = 1;
  let mpSeq = 1;

  let pauseDeletes = false;
  let pausePuts = false;
  const pendingDeletes: PendingDelete[] = [];
  const pendingPuts: PendingPut[] = [];

  const makeMultipart = (key: string, uploadId: string): R2MultipartUploadLike => ({
    uploadId,
    async uploadPart(partNumber: number, value: ReadableStream | ArrayBuffer | ArrayBufferView | string): Promise<R2UploadedPartLike> {
      const entry = mpUploads.get(uploadId);
      if (!entry || entry.key !== key) throw new Error("unknown multipart upload");
      entry.parts.set(partNumber, await toBytes(value));
      return { partNumber, etag: `part-${partNumber}` };
    },
    async complete(parts: R2UploadedPartLike[]) {
      const entry = mpUploads.get(uploadId);
      if (!entry || entry.key !== key) throw new Error("unknown multipart upload");
      const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      const chunks = ordered.map((p) => {
        const b = entry.parts.get(p.partNumber);
        if (!b) throw new Error(`missing part ${p.partNumber}`);
        return b;
      });
      const total = chunks.reduce((n, c) => n + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      const etag = `etag-${etagSeq++}`;
      r2.set(key, { bytes: merged, etag });
      mpUploads.delete(uploadId);
      return { key, size: merged.byteLength, etag };
    },
  });

  const bucket: R2BucketLike = {
    async head(key: string) {
      const e = r2.get(key);
      return e ? { key, size: e.bytes.byteLength, etag: e.etag } : null;
    },
    async get(key: string) {
      const e = r2.get(key);
      if (!e) return null;
      return {
        key,
        size: e.bytes.byteLength,
        etag: e.etag,
        body: new ReadableStream({
          start(c) {
            c.enqueue(e.bytes);
            c.close();
          },
        }),
        async arrayBuffer() {
          const copy = new Uint8Array(e.bytes.byteLength);
          copy.set(e.bytes);
          return copy.buffer;
        },
      };
    },
    async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string) {
      const bytes = await toBytes(value);
      if (pausePuts && key.startsWith("b/")) {
        const gate = deferred<void>();
        pendingPuts.push({ key, bytes, gate });
        await gate.promise;
      }
      const etag = `etag-${etagSeq++}`;
      r2.set(key, { bytes, etag });
      return { key, size: bytes.byteLength, etag } satisfies R2ObjectLike;
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      if (pauseDeletes && list.some((k) => k.startsWith("b/"))) {
        const gate = deferred<void>();
        pendingDeletes.push({ keys: list, gate });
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
    async createMultipartUpload(key: string) {
      const uploadId = `mp-${mpSeq++}`;
      mpUploads.set(uploadId, { key, parts: new Map() });
      return makeMultipart(key, uploadId);
    },
    resumeMultipartUpload(key: string, uploadId: string) {
      return makeMultipart(key, uploadId);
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

  const TOKEN = "cc_race_test_token";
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
    setPauseDeletes: (v: boolean) => {
      pauseDeletes = v;
    },
    setPausePuts: (v: boolean) => {
      pausePuts = v;
    },
    pendingDeletes,
    pendingPuts,
    close: () => db.close(),
  };
}

let activeClose: (() => void) | null = null;
afterEach(() => {
  activeClose?.();
  activeClose = null;
});

describe("ledger upload vs GC races", () => {
  test("slow single-PUT completing while sweepBlobs deletes the blob must not leave a deleted blob marked live", async () => {
    const h = createHarness();
    activeClose = h.close;
    await h.ready();

    const body = new TextEncoder().encode("slow-upload-payload");
    const hash = bytesToHex(blake3(body));

    // Start PUT /api/b/:hash and pause its R2 put mid-flight (after beginUpload).
    h.setPausePuts(true);
    const putPromise = h.req(`/api/b/${hash}`, { method: "PUT", body });
    await waitUntil(() => h.pendingPuts.length === 1);

    // Grace window elapses while the upload is still in flight; collector starts deleting it.
    h.ledger.advanceClock(5000);
    h.setPauseDeletes(true);
    const collectPromise = h.ledger.collect();
    await waitUntil(() => h.pendingDeletes.length === 1);

    // Upload's R2 put lands FIRST and calls finishUpload; collector's R2 delete lands SECOND.
    h.pendingPuts.shift()!.gate.resolve();
    const putResp = await putPromise;
    await settle();

    h.pendingDeletes.shift()!.gate.resolve();
    await collectPromise;

    // Invariant (specs/ledger-retention.spock): if the ledger reports the blob live (or accepts
    // a publish referencing it), the blob MUST exist in R2.
    const missing = await h.ledger.has("b", [hash]);
    if (!missing.includes(hash)) {
      expect(h.r2.has(`b/${hash}`)).toBe(true);
    } else {
      expect(putResp.status).toBe(409);
    }
    const pub = await h.ledger.publish("tree", "t1", 64, [{ ns: "b", hash }], "etag-root");
    if (pub.ok) {
      expect(h.r2.has(`b/${hash}`)).toBe(true);
    }
  });

  test("multipart /complete racing with an active sweep deletion must not leave a deleted blob marked live", async () => {
    const h = createHarness();
    activeClose = h.close;
    await h.ready();

    const body = new TextEncoder().encode("multipart-payload-racing-gc");
    const hash = bytesToHex(blake3(body));

    // Start multipart upload and upload its single part.
    const startResp = await h.req(`/api/mp/${hash}/start`, { method: "POST" });
    expect(startResp.status).toBe(200);
    const { uploadId } = (await startResp.json()) as { uploadId: string };

    const partResp = await h.req(`/api/mp/${hash}/${encodeURIComponent(uploadId)}/1`, { method: "PUT", body });
    expect(partResp.status).toBe(200);
    const part = (await partResp.json()) as R2UploadedPartLike;

    // Before /complete runs, grace window passes and collector starts deleting b/<hash>.
    h.ledger.advanceClock(5000);
    h.setPauseDeletes(true);
    const collectPromise = h.ledger.collect();
    await waitUntil(() => h.pendingDeletes.length === 1);

    // Now /complete runs while collector's R2 delete is in flight.
    const completePromise = h.req(`/api/mp/${hash}/${encodeURIComponent(uploadId)}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [part] }),
    });
    await settle();

    // Release collector's R2 delete after /complete has had a chance to interleave.
    h.pendingDeletes.shift()!.gate.resolve();
    const [completeResp] = await Promise.all([completePromise, collectPromise]);

    expect(completeResp.status).toBe(200);
    const missing = await h.ledger.has("b", [hash]);
    expect(missing).toEqual([]);
    expect(h.r2.has(`b/${hash}`)).toBe(true);
  });

  test("stale finishUpload after sweep + fresh beginUpload must not mark an un-uploaded blob live", async () => {
    const h = createHarness();
    activeClose = h.close;
    await h.ready();

    const body = new TextEncoder().encode("stale-finish-after-sweep");
    const hash = bytesToHex(blake3(body));

    // Client 1 begins upload and writes to R2, but its finishUpload RPC is delayed.
    const token1: unknown = await h.ledger.beginUpload("b", hash);
    h.r2.set(`b/${hash}`, { bytes: body, etag: "etag-c1" });

    // Grace window passes and collector sweeps the unreferenced blob out of R2 and SQLite.
    h.ledger.advanceClock(5000);
    await h.ledger.collect();
    expect(h.r2.has(`b/${hash}`)).toBe(false);

    // Client 2 starts a fresh upload (beginUpload creates a new uploading row), but its R2 put
    // has NOT landed yet.
    await h.ledger.beginUpload("b", hash);
    expect(h.r2.has(`b/${hash}`)).toBe(false);

    // Client 1's stale finishUpload arrives late! Without an upload fencing token, it marks the
    // blob live even though Client 2 has not written anything to R2 yet.
    (h.ledger.finishUpload as (ns: "b", hash: string, bytes: number, token?: unknown) => unknown)(
      "b",
      hash,
      body.byteLength,
      token1,
    );

    const missing = await h.ledger.has("b", [hash]);
    if (!missing.includes(hash)) {
      expect(h.r2.has(`b/${hash}`)).toBe(true);
    }
  });

  test("beginUpload must not return while a deleting row still has an active or failed sweep", async () => {
    const h = createHarness();
    activeClose = h.close;
    await h.ready();

    const body = new TextEncoder().encode("retry-delete-race-payload");
    const hash = bytesToHex(blake3(body));

    // Seed a live blob and age it past grace.
    expect((await h.req(`/api/b/${hash}`, { method: "PUT", body })).status).toBe(200);
    h.ledger.advanceClock(5000);

    // Sweep #1 marks the blob deleting and pauses on BUCKET.delete.
    h.setPauseDeletes(true);
    const collect1 = h.ledger.collect().catch(() => null);
    await waitUntil(() => h.pendingDeletes.length === 1);

    // Uploader calls beginUpload and awaits Sweep #1's in-flight deletion.
    const beginPromise = h.ledger.beginUpload("b", hash);
    await settle();

    // Sweep #1 fails transiently; wait for the retry delete and fail it too.
    h.pendingDeletes.shift()!.gate.reject(new Error("transient R2 503 #1"));
    await collect1;
    await waitUntil(() => h.pendingDeletes.length === 1);

    h.pendingDeletes.shift()!.gate.reject(new Error("transient R2 503 #2"));
    let beginSucceeded = false;
    try {
      await beginPromise;
      beginSucceeded = true;
    } catch {
      // Expected: failed deletion must not silently transition into upload.
    }
    if (beginSucceeded) {
      const row = h.db.prepare("SELECT state FROM blobs WHERE ns = 'b' AND hash = ?").get(hash) as { state: string } | undefined;
      expect(row?.state).not.toBe("deleting");
    }
  });
});
