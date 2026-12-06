// Multipart uploads of large blobs are verified like single uploads: the parts are assembled under
// a staging key, hashed, and only copied to `b/<hash>` when the BLAKE3 matches.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { blake3 } from "@noble/hashes/blake3.js";
import { describe, expect, test } from "vitest";
import { MissingSchema, MultipartStartSchema, readJson } from "./api.js";
import { startWorker, type RunningWorker } from "./worker.js";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = resolve(ROOT, "target/release/cloudcache");
const TOKEN = "cc_multipart_test_token";
const auth = { authorization: `Bearer ${TOKEN}` };
const MiB = 1024 * 1024;

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function run(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ status: number; stderr: string }>((done, fail) => {
    const child = spawn(BIN, args, { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", fail);
    child.on("close", (code) => done({ status: code ?? -1, stderr }));
  });
}

async function stagedKeys(w: RunningWorker): Promise<string[]> {
  const listed = await (await w.mf.getR2Bucket("BUCKET")).list({ prefix: "upload/" });
  return listed.objects.map((o) => o.key);
}

async function withWorker(body: (w: RunningWorker, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "cc-mp-"));
  const w = await startWorker(dir, { token: TOKEN });
  try {
    await body(w, dir);
  } finally {
    await w.mf.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("multipart uploads", () => {
  test("the Rust client uploads a 40 MiB file in parts, and it serves verified", async () => {
    await withWorker(async (w, dir) => {
      const big = randomBytes(40 * MiB);
      const src = join(dir, "src", "pkg");
      await mkdir(src, { recursive: true });
      await writeFile(join(src, "big.bin"), big);
      const store = join(dir, "store");
      const manifest = join(dir, "tree.ccfs");
      expect((await run(["ingest", join(dir, "src"), "--store", store, "--manifest", manifest])).status).toBe(0);
      const pushed = await run(["push", "--manifest", manifest, "--store", store, "--remote", w.apiUrl, "--name", "big-tree"], {
        CLOUDCACHE_TOKEN: TOKEN,
      });
      expect(pushed.status, pushed.stderr).toBe(0);

      // The tree is published, and every blob under b/ matches its name.
      expect((await fetch(`${w.apiUrl}/m/big-tree`, { method: "HEAD", headers: auth })).status).toBe(200);
      const blobs = await (await w.mf.getR2Bucket("BUCKET")).list({ prefix: "b/" });
      const large = blobs.objects.filter((o) => o.size >= 32 * MiB);
      expect(large.length).toBeGreaterThanOrEqual(1);
      for (const o of large) {
        const res = await fetch(`${w.apiUrl}/${o.key}`, { headers: auth });
        expect(hex(blake3(new Uint8Array(await res.arrayBuffer())))).toBe(o.key.slice(2));
      }
      expect(await stagedKeys(w)).toEqual([]);
      expect(await readdir(store)).not.toHaveLength(0);
    });
  });

  test("an upload whose bytes do not match its hash is rejected and stored nowhere", async () => {
    await withWorker(async (w) => {
      const claimed = hex(blake3(new Uint8Array([1, 2, 3])));
      const start = await fetch(`${w.apiUrl}/mp/${claimed}/start`, { method: "POST", headers: auth });
      expect(start.status).toBe(200);
      const { uploadId } = await readJson(start, MultipartStartSchema);
      const id = encodeURIComponent(uploadId);

      const parts = [];
      for (const [n, body] of [[1, randomBytes(5 * MiB)], [2, randomBytes(1024)]] as const) {
        const res = await fetch(`${w.apiUrl}/mp/${claimed}/${id}/${n}`, { method: "PUT", headers: auth, body });
        expect(res.status).toBe(200);
        parts.push(await res.json());
      }
      const complete = await fetch(`${w.apiUrl}/mp/${claimed}/${id}/complete`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ parts }),
      });
      expect(complete.status).toBe(400);
      expect(await complete.text()).toContain("hash mismatch");

      expect(await (await w.mf.getR2Bucket("BUCKET")).head(`b/${claimed}`)).toBeNull();
      expect(await stagedKeys(w)).toEqual([]);
      const has = await fetch(`${w.apiUrl}/has`, { method: "POST", headers: auth, body: JSON.stringify([claimed]) });
      expect((await readJson(has, MissingSchema)).missing).toEqual([claimed]);
    });
  });

  test("staged uploads a crashed request left behind are collected after the grace window", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-mp-"));
    const w = await startWorker(dir, { token: TOKEN, testClock: { graceMs: 60_000 } });
    const admin = { ...auth, "x-cloudcache-request": "1" };
    try {
      await (await w.mf.getR2Bucket("BUCKET")).put(`upload/b/${"c".repeat(64)}/00000000-0000-0000-0000-000000000000`, "partial");
      const collect = () => fetch(`${w.apiUrl}/admin/collect`, { method: "POST", headers: admin });
      expect((await collect()).status).toBe(200);
      expect(await stagedKeys(w)).toHaveLength(1);
      const advanced = await fetch(`${w.apiUrl}/admin/clock`, {
        method: "POST",
        headers: { ...admin, "content-type": "application/json" },
        body: JSON.stringify({ advanceMs: 120_000 }),
      });
      expect(advanced.status).toBe(200);
      expect((await collect()).status).toBe(200);
      expect(await stagedKeys(w)).toEqual([]);
    } finally {
      await w.mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an upload ID without a staging nonce is refused", async () => {
    await withWorker(async (w) => {
      const hash = "a".repeat(64);
      const res = await fetch(`${w.apiUrl}/mp/${hash}/not-a-token/1`, { method: "PUT", headers: auth, body: "x" });
      expect(res.status).toBe(400);
    });
  });
});
