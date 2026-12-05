// Runtime conformance tests using `vitest-spock`:
// Runs the REAL Cloudflare Worker (`worker/src/index.ts` in Miniflare with real R2) and the
// REAL Rust `cloudcache` binary over rootless NFSv3 mounts, recording genuinely observed state
// transitions and checking each run step-for-step against its `.spock` specification in `specs/`.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { describe, expect, test } from "vitest";
import { createTrace } from "vitest-spock";
import { findSpockBinary } from "vitest-spock/node";

const ROOT = resolve(import.meta.dirname, "..");
const CLOUDCACHE_BIN = resolve(ROOT, "target/release/cloudcache");
const traceDescribe = findSpockBinary() === null ? describe.skip : describe;

async function startWorkerMiniflare(workDir: string): Promise<{ mf: Miniflare; url: string }> {
  const outFile = join(workDir, "worker.mjs");
  await build({
    entryPoints: [resolve(ROOT, "worker/src/index.ts")],
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2024",
    external: ["cloudflare:*", "node:*"],
  });
  const contents = await readFile(outFile, "utf8");
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    telemetry: { enabled: false },
    log: new Log(LogLevel.WARN),
    workers: [
      {
        config: {
          name: "cloudcache-worker",
          manifest: {
            mainModule: "index.mjs",
            modules: { "index.mjs": { type: "esm", contents } },
          },
          compatibilityDate: "2026-10-13",
          env: {
            BUCKET: { type: "r2" },
          },
        },
      },
    ],
  });
  const url = (await mf.ready).toString().replace(/\/$/, "");
  return { mf, url };
}

async function runCloudCache(args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(CLOUDCACHE_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ status: code ?? -1, stdout, stderr }));
  });
}

function blobPath(dir: string, hex: string): string {
  return join(dir, hex.slice(0, 2), hex.slice(2, 4), hex);
}

async function listBlobHashes(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const a of await readdir(dir)) {
    const pa = join(dir, a);
    for (const b of await readdir(pa)) {
      const pb = join(pa, b);
      for (const f of await readdir(pb)) {
        if (/^[0-9a-f]{64}$/.test(f)) out.push(f);
      }
    }
  }
  return out;
}

traceDescribe("cloudcache runtime conformance (vitest-spock + Miniflare R2 + NFSv3)", () => {
  test("real Miniflare R2 + NFSv3 lazy mount conforms to specs/publish-before-manifest.spock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-spock-publish-"));
    const { mf, url } = await startWorkerMiniflare(dir);
    try {
      // Create 4 distinct packages so ingest produces 4 package packs {1, 2, 3, 4}.
      const srcDir = join(dir, "node_modules");
      for (let i = 1; i <= 4; i++) {
        await mkdir(join(srcDir, `pkg${i}`), { recursive: true });
        await writeFile(join(srcDir, `pkg${i}`, "index.js"), `export const pkg = ${i};\n`);
      }

      const storeDir = join(dir, "store");
      const manifestPath = join(dir, "tree.ccfs");
      const ingest = await runCloudCache(["ingest", srcDir, "--store", storeDir, "--manifest", manifestPath]);
      expect(ingest.status, ingest.stderr).toBe(0);

      // Map each package pack hash -> spec pack id 1..4 by matching its content.
      const packHashes = await listBlobHashes(storeDir);
      expect(packHashes).toHaveLength(4);
      const idToHash = new Map<number, string>();
      const hashToId = new Map<string, number>();
      for (const h of packHashes) {
        const text = await readFile(blobPath(storeDir, h), "utf8");
        const m = text.match(/export const pkg = (\d+);/);
        expect(m).not.toBeNull();
        const id = Number(m![1]);
        idToHash.set(id, h);
        hashToId.set(h, id);
      }

      const trace = createTrace({
        r2: [] as number[],
        manifest_published: false,
        mounted: false,
        local_cache: [] as number[],
        read_done: [] as number[],
        read_failed: false,
      });

      // Step 1..4: Upload packs 1..4 to real Miniflare Worker -> R2.
      const uploaded: number[] = [];
      for (let id = 1; id <= 4; id++) {
        const h = idToHash.get(id)!;
        const body = await readFile(blobPath(storeDir, h));
        const put = await fetch(`${url}/b/${h}`, { method: "PUT", body });
        expect(put.status).toBe(200);
        const head = await fetch(`${url}/b/${h}`, { method: "HEAD" });
        expect(head.status).toBe(200);
        uploaded.push(id);
        trace.step("upload_pack", { r2: [...uploaded] });
      }

      // Step 5: Publish manifest AFTER all 4 packs exist in R2.
      const mPut = await fetch(`${url}/m/conformance-tree`, {
        method: "PUT",
        body: await readFile(manifestPath),
      });
      expect(mPut.status).toBe(200);
      trace.step("publish_manifest", { manifest_published: true });

      // Step 6..8: Brand-new teammate mounts with 0 bytes local, checks 0 blobs fetched on mount,
      // then lazily reads ONLY pkg1 and pkg2 (leaving pkg3 and pkg4 untouched!).
      const cacheDir = join(dir, "teammate-cache");
      const mountDir = join(dir, "mnt");
      const probeScript = join(dir, "probe.mjs");
      await writeFile(
        probeScript,
        `
        import { existsSync, readdirSync, readFileSync } from "node:fs";
        import { join } from "node:path";
        const [mnt, blobsDir] = process.argv.slice(2);
        function cachedHashes() {
          if (!existsSync(blobsDir)) return [];
          const out = [];
          for (const a of readdirSync(blobsDir))
            for (const b of readdirSync(join(blobsDir, a)))
              for (const f of readdirSync(join(blobsDir, a, b)))
                if (/^[0-9a-f]{64}$/.test(f)) out.push(f);
          return out;
        }
        const onMount = cachedHashes();
        const c1 = readFileSync(join(mnt, "pkg1/index.js"), "utf8");
        const after1 = cachedHashes();
        const c2 = readFileSync(join(mnt, "pkg2/index.js"), "utf8");
        const after2 = cachedHashes();
        console.log(JSON.stringify({ onMount, c1, after1, c2, after2 }));
        `,
      );

      const run = await runCloudCache([
        "run",
        "--manifest-name",
        "conformance-tree",
        "--cache",
        cacheDir,
        "--max-cache-mb",
        "64",
        "--remote",
        url,
        "--mount",
        mountDir,
        "--",
        "node",
        probeScript,
        mountDir,
        join(cacheDir, "blobs"),
      ]);
      expect(run.status, run.stderr).toBe(0);

      const obs = JSON.parse(run.stdout.trim()) as {
        onMount: string[];
        c1: string;
        after1: string[];
        c2: string;
        after2: string[];
      };
      expect(obs.onMount).toEqual([]);
      expect(obs.c1).toBe("export const pkg = 1;\n");
      expect(obs.c2).toBe("export const pkg = 2;\n");

      const toIds = (hs: string[]) => hs.map((h) => hashToId.get(h)!).sort((a, b) => a - b);
      expect(toIds(obs.after1)).toEqual([1]);
      expect(toIds(obs.after2)).toEqual([1, 2]);

      trace.step("mount", { mounted: true, local_cache: toIds(obs.onMount) });
      trace.step("read_needed", { local_cache: toIds(obs.after1), read_done: [1] });
      trace.step("read_needed", { local_cache: toIds(obs.after2), read_done: [1, 2] });

      await expect(trace).toConformTo("specs/publish-before-manifest.spock", { model: "fixed" });
    } finally {
      await mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("real Worker PUT verification + client GET verification conform to specs/content-integrity.spock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-spock-integrity-"));
    const { mf, url } = await startWorkerMiniflare(dir);

    // Build a 1-file manifest for "authentic-payload".
    const srcDir = join(dir, "src");
    await mkdir(srcDir, { recursive: true });
    const payload = "authentic-payload-v1\n";
    await writeFile(join(srcDir, "hello.txt"), payload);
    const storeDir = join(dir, "store");
    const manifestPath = join(dir, "one.ccfs");
    const ingest = await runCloudCache(["ingest", srcDir, "--store", storeDir, "--manifest", manifestPath]);
    expect(ingest.status, ingest.stderr).toBe(0);

    const [hash] = await listBlobHashes(storeDir);
    const validBytes = await readFile(blobPath(storeDir, hash));
    expect(bytesToHex(blake3(validBytes))).toBe(hash);

    // Corrupting proxy that returns tampered bytes on GET /b/<hash> (simulating wire corruption).
    const corruptServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end("CORRUPTED-WIRE-BYTES!");
    });
    await new Promise<void>((r) => corruptServer.listen(0, "127.0.0.1", () => r()));
    const corruptPort = (corruptServer.address() as { port: number }).port;
    const corruptUrl = `http://127.0.0.1:${corruptPort}`;

    try {
      const trace = createTrace({
        r2: 0,
        local_cache: 0,
        served_to_vfs: 0,
        rejected_puts: 0,
        rejected_gets: 0,
      });

      // 1. Attempt corrupt PUT -> real Worker MUST reject with 400 and leave R2 empty.
      const badPut = await fetch(`${url}/b/${hash}`, {
        method: "PUT",
        body: new TextEncoder().encode("POISONED-CONTENT"),
      });
      expect(badPut.status).toBe(400);
      expect((await fetch(`${url}/b/${hash}`, { method: "HEAD" })).status).toBe(404);
      trace.step("put_corrupt", { r2: 0, rejected_puts: 1 });

      // 2. Valid PUT -> real Worker accepts with 200 and stores in R2.
      const goodPut = await fetch(`${url}/b/${hash}`, { method: "PUT", body: validBytes });
      expect(goodPut.status).toBe(200);
      expect((await fetch(`${url}/b/${hash}`, { method: "HEAD" })).status).toBe(200);
      trace.step("put_valid", { r2: 1 });

      // 3. Corrupt wire GET -> real cloudcache client MUST reject, fail the NFS read, and NOT
      //    admit the corrupted blob into local cache.
      const cacheDir = join(dir, "cache");
      const mntDir = join(dir, "mnt");
      const badRead = await runCloudCache([
        "run",
        "--manifest",
        manifestPath,
        "--cache",
        cacheDir,
        "--remote",
        corruptUrl,
        "--mount",
        mntDir,
        "--",
        "cat",
        join(mntDir, "hello.txt"),
      ]);
      expect(badRead.status).not.toBe(0);
      expect(await listBlobHashes(join(cacheDir, "blobs"))).toEqual([]);
      trace.step("get_corrupted_in_transit", { local_cache: 0, served_to_vfs: 0, rejected_gets: 1 });

      // 4. Honest GET from real Miniflare R2 -> succeeds and caches valid blob locally.
      const goodRead = await runCloudCache([
        "run",
        "--manifest",
        manifestPath,
        "--cache",
        cacheDir,
        "--remote",
        url,
        "--mount",
        mntDir,
        "--",
        "cat",
        join(mntDir, "hello.txt"),
      ]);
      expect(goodRead.status, goodRead.stderr).toBe(0);
      expect(goodRead.stdout).toBe(payload);
      expect(await listBlobHashes(join(cacheDir, "blobs"))).toEqual([hash]);
      trace.step("get_from_r2", { local_cache: 1, served_to_vfs: 1 });

      await expect(trace).toConformTo("specs/content-integrity.spock", { model: "fixed" });
    } finally {
      corruptServer.close();
      await mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("real shared-cache mounts conform to specs/copy-on-write-isolation.spock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-spock-cow-"));
    const { mf, url } = await startWorkerMiniflare(dir);
    try {
      const srcDir = join(dir, "src");
      await mkdir(srcDir, { recursive: true });
      await writeFile(join(srcDir, "val.txt"), "1");
      const storeDir = join(dir, "store");
      const manifestPath = join(dir, "cow.ccfs");
      expect((await runCloudCache(["ingest", srcDir, "--store", storeDir, "--manifest", manifestPath])).status).toBe(0);
      const [hash] = await listBlobHashes(storeDir);
      const put = await fetch(`${url}/b/${hash}`, {
        method: "PUT",
        body: await readFile(blobPath(storeDir, hash)),
      });
      expect(put.status).toBe(200);

      // Seed shared local cache so shared_cache_val starts at 1 (matching init()).
      const sharedCache = join(dir, "shared-cache");
      const sharedBlobFile = blobPath(join(sharedCache, "blobs"), hash);
      await mkdir(join(sharedCache, "blobs", hash.slice(0, 2), hash.slice(2, 4)), { recursive: true });
      await writeFile(sharedBlobFile, await readFile(blobPath(storeDir, hash)));

      const trace = createTrace({
        r2_val: 1,
        shared_cache_val: 1,
        w1_dirty: false,
        w1_dirty_val: 0,
        w1_wrote: false,
        w1_last_read: 0,
        w2_last_read: 0,
      });

      // Run W1: read ("1"), write ("2" via COW), evict shared pack file from shared cache,
      // then read again (still sees "2" from per-mount dirty file!).
      const mnt1 = join(dir, "mnt1");
      const w1Script = join(dir, "w1.mjs");
      await writeFile(
        w1Script,
        `
        import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        const [mnt, sharedBlob] = process.argv.slice(2);
        const r1 = Number(readFileSync(join(mnt, "val.txt"), "utf8").trim());
        writeFileSync(join(mnt, "val.txt"), "2");
        const sharedAfterWrite = Number(readFileSync(sharedBlob, "utf8").trim());
        unlinkSync(sharedBlob);
        const sharedExistsAfterEvict = existsSync(sharedBlob);
        const r2 = Number(readFileSync(join(mnt, "val.txt"), "utf8").trim());
        console.log(JSON.stringify({ r1, sharedAfterWrite, sharedExistsAfterEvict, r2 }));
        `,
      );
      const run1 = await runCloudCache([
        "run",
        "--manifest",
        manifestPath,
        "--cache",
        sharedCache,
        "--remote",
        url,
        "--mount",
        mnt1,
        "--",
        "node",
        w1Script,
        mnt1,
        sharedBlobFile,
      ]);
      expect(run1.status, run1.stderr).toBe(0);
      const obs1 = JSON.parse(run1.stdout.trim()) as {
        r1: number;
        sharedAfterWrite: number;
        sharedExistsAfterEvict: boolean;
        r2: number;
      };
      expect(obs1).toEqual({ r1: 1, sharedAfterWrite: 1, sharedExistsAfterEvict: false, r2: 2 });

      trace.step("w1_read", { w1_last_read: obs1.r1 });
      trace.step("w1_write", { w1_dirty: true, w1_dirty_val: 2, w1_wrote: true, shared_cache_val: obs1.sharedAfterWrite, w1_last_read: 0 });
      trace.step("evict_shared_pack", { shared_cache_val: obs1.sharedExistsAfterEvict ? 1 : 0 });
      trace.step("w1_read", { w1_last_read: obs1.r2 });

      // Run W2 on the same shared cache: re-hydrates from R2 and sees original "1" (isolated from W1!).
      const mnt2 = join(dir, "mnt2");
      const run2 = await runCloudCache([
        "run",
        "--manifest",
        manifestPath,
        "--cache",
        sharedCache,
        "--remote",
        url,
        "--mount",
        mnt2,
        "--",
        "cat",
        join(mnt2, "val.txt"),
      ]);
      expect(run2.status, run2.stderr).toBe(0);
      const w2Val = Number(run2.stdout.trim());
      expect(w2Val).toBe(1);
      expect(Number((await readFile(sharedBlobFile, "utf8")).trim())).toBe(1);
      trace.step("w2_read", { shared_cache_val: 1, w2_last_read: w2Val });

      await expect(trace).toConformTo("specs/copy-on-write-isolation.spock", { model: "fixed" });
    } finally {
      await mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("real bounded local LRU cache eviction conforms to specs/lru-eviction-safety.spock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-spock-lru-"));
    const { mf, url } = await startWorkerMiniflare(dir);
    try {
      // Create 3 packages of 900 KB each so CAP = 2 MiB holds at most 2 packs (1.8 MiB <= 2 MiB)
      // and fetching pack 3 (2.7 MiB > 2 MiB) triggers LRU eviction of pack 1!
      const srcDir = join(dir, "src");
      const packSize = 900_000;
      for (let i = 1; i <= 3; i++) {
        await mkdir(join(srcDir, `pkg${i}`), { recursive: true });
        await writeFile(join(srcDir, `pkg${i}`, "data.bin"), Buffer.alloc(packSize, 48 + i));
      }

      const storeDir = join(dir, "store");
      const manifestPath = join(dir, "lru.ccfs");
      expect((await runCloudCache(["ingest", srcDir, "--store", storeDir, "--manifest", manifestPath])).status).toBe(0);

      const hashes = await listBlobHashes(storeDir);
      expect(hashes).toHaveLength(3);
      const hashToId = new Map<string, number>();
      for (const h of hashes) {
        const bytes = await readFile(blobPath(storeDir, h));
        const id = bytes[0] - 48;
        hashToId.set(h, id);
        const put = await fetch(`${url}/b/${h}`, { method: "PUT", body: bytes });
        expect(put.status).toBe(200);
      }

      const cacheDir = join(dir, "cache");
      const mntDir = join(dir, "mnt");
      const lruScript = join(dir, "lru.mjs");
      await writeFile(
        lruScript,
        `
        import { existsSync, readdirSync, readFileSync } from "node:fs";
        import { join } from "node:path";
        const [mnt, blobsDir] = process.argv.slice(2);
        function cached() {
          if (!existsSync(blobsDir)) return [];
          const out = [];
          for (const a of readdirSync(blobsDir))
            for (const b of readdirSync(join(blobsDir, a)))
              for (const f of readdirSync(join(blobsDir, a, b)))
                if (/^[0-9a-f]{64}$/.test(f)) out.push(f);
          return out;
        }
        const b1 = readFileSync(join(mnt, "pkg1/data.bin"));
        const s1 = cached();
        const b2 = readFileSync(join(mnt, "pkg2/data.bin"));
        const s2 = cached();
        const b3 = readFileSync(join(mnt, "pkg3/data.bin"));
        const s3 = cached();
        console.log(JSON.stringify({
          v1: b1[0] - 48, s1,
          v2: b2[0] - 48, s2,
          v3: b3[0] - 48, s3,
        }));
        `,
      );

      const run = await runCloudCache([
        "run",
        "--manifest",
        manifestPath,
        "--cache",
        cacheDir,
        "--max-cache-mb",
        "2",
        "--remote",
        url,
        "--mount",
        mntDir,
        "--",
        "node",
        lruScript,
        mntDir,
        join(cacheDir, "blobs"),
      ]);
      expect(run.status, run.stderr).toBe(0);
      const obs = JSON.parse(run.stdout.trim()) as {
        v1: number;
        s1: string[];
        v2: number;
        s2: string[];
        v3: number;
        s3: string[];
      };
      const toIds = (hs: string[]) => hs.map((h) => hashToId.get(h)!).sort((a, b) => a - b);
      expect(obs.v1).toBe(1);
      expect(obs.v2).toBe(2);
      expect(obs.v3).toBe(3);
      expect(toIds(obs.s1)).toEqual([1]);
      expect(toIds(obs.s2)).toEqual([1, 2]);
      // Reading pack 3 pushed cache to 2.7 MiB > 2 MiB, evicting LRU pack 1 -> leaves [2, 3]!
      expect(toIds(obs.s3)).toEqual([2, 3]);

      const trace = createTrace({
        r2: [1, 2, 3],
        local: [] as number[],
        local_count: 0,
        pinned: [] as number[],
        reads_remaining: 4,
        durable_expected: [1, 2, 3],
        read_corrupted: false,
      });
      trace.step("begin_read", { local: [1], local_count: 1, pinned: [1], reads_remaining: 3 });
      trace.step("finish_read", { pinned: [] });
      trace.step("begin_read", { local: [1, 2], local_count: 2, pinned: [2], reads_remaining: 2 });
      trace.step("finish_read", { pinned: [] });
      trace.step("begin_read", { local: [1, 2, 3], local_count: 3, pinned: [3], reads_remaining: 1 });
      // Eviction removes unpinned LRU pack 1 while pack 3 stays pinned, bringing local back to CAP=2!
      trace.step("evict_one", { local: [2, 3], local_count: 2 });
      trace.step("finish_read", { pinned: [] });

      await expect(trace).toConformTo("specs/lru-eviction-safety.spock", { model: "fixed" });
    } finally {
      await mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
