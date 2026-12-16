// Regression test for Bazel PUT /bazel/ac/:hash with an empty OutputDirectory Tree digest
// (size_bytes = 0, SHA-256 of empty bytes). Per REAPI, Bazel never uploads empty CAS blobs.

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const { default: app, CloudCacheLedger } = await import("../packages/cloudcache-cli/dist/server/index.js");

const EMPTY_SHA256 = createHash("sha256").update(new Uint8Array()).digest("hex");
const TOKEN = "test-bazel-empty-tree-token";

function encodeVarint(n: number): number[] {
  const out: number[] = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function encodeLenField(fieldNo: number, bytes: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNo << 3) | 2);
  const len = encodeVarint(bytes.length);
  const out = new Uint8Array(tag.length + len.length + bytes.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(bytes, tag.length + len.length);
  return out;
}

function encodeDigest(hash: string, sizeBytes: number): Uint8Array {
  const hashField = encodeLenField(1, new TextEncoder().encode(hash));
  if (sizeBytes === 0) return hashField;
  const sizeTag = encodeVarint((2 << 3) | 0);
  const sizeVal = encodeVarint(sizeBytes);
  const out = new Uint8Array(hashField.length + sizeTag.length + sizeVal.length);
  out.set(hashField, 0);
  out.set(sizeTag, hashField.length);
  out.set(sizeVal, hashField.length + sizeTag.length);
  return out;
}

function makeHarness() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      let rows: Record<string, unknown>[] = [];
      if (bindings.length === 0 && trimmed.replace(/;+\s*$/, "").includes(";")) {
        db.exec(trimmed);
      } else {
        const stmt = db.prepare(trimmed);
        const isRead = /^(SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
        rows = isRead ? (stmt.all(...(bindings as never[])) as Record<string, unknown>[]) : (stmt.run(...(bindings as never[])), []);
      }
      return {
        toArray: () => rows,
        one: () => rows[0],
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  let etagSeq = 1;
  const bucket = {
    async head(key: string) {
      const o = objects.get(key);
      return o ? { key, size: o.bytes.length, etag: o.etag } : null;
    },
    async get(key: string) {
      const o = objects.get(key);
      if (!o) return null;
      return {
        key,
        size: o.bytes.length,
        etag: o.etag,
        body: new ReadableStream({
          start(c) {
            c.enqueue(o.bytes);
            c.close();
          },
        }),
        arrayBuffer: async () => o.bytes.slice().buffer,
      };
    },
    async put(key: string, value: ArrayBuffer | Uint8Array | ReadableStream | string) {
      let bytes: Uint8Array;
      if (value instanceof Uint8Array) bytes = value.slice();
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value.slice(0));
      else if (typeof value === "string") bytes = new TextEncoder().encode(value);
      else bytes = new Uint8Array(await new Response(value).arrayBuffer());
      const etag = `etag-${etagSeq++}`;
      objects.set(key, { bytes, etag });
      return { key, size: bytes.length, etag };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    async list() {
      return { objects: [], truncated: false };
    },
  };
  const ctx = {
    storage: { sql, getAlarm: async () => null, setAlarm: async () => {}, transactionSync: <T>(fn: () => T) => fn() },
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
  };
  const env = {
    BUCKET: bucket,
    CLOUDCACHE_TOKEN: TOKEN,
    LEDGER: {
      idFromName: () => "singleton",
      get: () => ledger,
    },
  };
  const ledger = new CloudCacheLedger(ctx as never, env as never);
  return { env };
}

describe("Bazel ActionCache with empty output directory Tree", () => {
  test("PUT /bazel/ac/:hash accepts an empty OutputDirectory Tree without requiring a 0-byte CAS upload", async () => {
    const { env } = makeHarness();
    // OutputDirectory { path: "empty_dir", tree_digest: Digest { hash: EMPTY_SHA256, size_bytes: 0 } }
    const pathField = encodeLenField(1, new TextEncoder().encode("empty_dir"));
    const treeDigestField = encodeLenField(3, encodeDigest(EMPTY_SHA256, 0));
    const outputDir = new Uint8Array(pathField.length + treeDigestField.length);
    outputDir.set(pathField, 0);
    outputDir.set(treeDigestField, pathField.length);
    // ActionResult { output_directories: [outputDir] } (field 3)
    const actionResult = encodeLenField(3, outputDir);
    const actionHash = createHash("sha256").update(actionResult).digest("hex");

    const putRes = await app.fetch(
      new Request(`http://localhost/bazel/ac/${actionHash}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: Buffer.from(actionResult),
      }),
      env as never,
    );
    expect(putRes.status, await putRes.text()).toBe(200);

    const getRes = await app.fetch(
      new Request(`http://localhost/bazel/ac/${actionHash}`, {
        method: "GET",
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
      env as never,
    );
    expect(getRes.status).toBe(200);
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(actionResult);
  });
});
