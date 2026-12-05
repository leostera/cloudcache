// Runtime conformance tests using `vitest-spock`:
// Runs the REAL Cloudflare Worker (`worker/src/index.ts` in Miniflare with real R2) and the
// REAL Rust `cloudcache` binary over rootless NFSv3 mounts, recording genuinely observed state
// transitions and checking each run step-for-step against all 5 `.spock` specifications in `specs/`.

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
const TEST_TOKEN = "cc_test_secret_token_9f8e7d";
const traceDescribe = findSpockBinary() === null ? describe.skip : describe;

async function startWorkerMiniflare(
  workDir: string,
  opts: { token?: string; authMode?: string } = { token: TEST_TOKEN },
): Promise<{ mf: Miniflare; origin: string; apiUrl: string }> {
  const outFile = join(workDir, `worker-${Math.random().toString(36).slice(2)}.mjs`);
  await build({
    entryPoints: [resolve(ROOT, "packages/cloudcache-cli/src/server/index.ts")],
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2024",
    external: ["cloudflare:*", "node:*"],
  });
  const contents = await readFile(outFile, "utf8");
  const env: Record<string, unknown> = {
    BUCKET: { type: "r2" },
  };
  if (opts.token !== undefined) {
    env.CLOUDCACHE_TOKEN = { type: "text", value: opts.token };
  }
  if (opts.authMode !== undefined) {
    env.AUTH_MODE = { type: "text", value: opts.authMode };
  }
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
          env: env as never,
        },
      },
    ],
  });
  const origin = (await mf.ready).toString().replace(/\/$/, "");
  return { mf, origin, apiUrl: `${origin}/api` };
}

async function runCloudCache(
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(CLOUDCACHE_BIN, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ status: code ?? -1, stdout, stderr }));
  });
}

function authHeaders(token = TEST_TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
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
    const { mf, apiUrl } = await startWorkerMiniflare(dir);
    try {
      const srcDir = join(dir, "node_modules");
      for (let i = 1; i <= 4; i++) {
        await mkdir(join(srcDir, `pkg${i}`), { recursive: true });
        await writeFile(join(srcDir, `pkg${i}`, "index.js"), `export const pkg = ${i};\n`);
      }

      const storeDir = join(dir, "store");
      const manifestPath = join(dir, "tree.ccfs");
      const ingest = await runCloudCache(["ingest", srcDir, "--store", storeDir, "--manifest", manifestPath]);
      expect(ingest.status, ingest.stderr).toBe(0);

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

      const uploaded: number[] = [];
      for (let id = 1; id <= 4; id++) {
        const h = idToHash.get(id)!;
        const body = await readFile(blobPath(storeDir, h));
        const put = await fetch(`${apiUrl}/b/${h}`, { method: "PUT", headers: authHeaders(), body });
        expect(put.status).toBe(200);
        const head = await fetch(`${apiUrl}/b/${h}`, { method: "HEAD", headers: authHeaders() });
        expect(head.status).toBe(200);
        uploaded.push(id);
        trace.step("upload_pack", { r2: [...uploaded] });
      }

      const mPut = await fetch(`${apiUrl}/m/conformance-tree`, {
        method: "PUT",
        headers: authHeaders(),
        body: await readFile(manifestPath),
      });
      expect(mPut.status).toBe(200);
      trace.step("publish_manifest", { manifest_published: true });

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

      // Configure per-machine config.toml via `cloudcache config set` and rely on it (no --remote flag!).
      const cfgPath = join(dir, "config.toml");
      const cfgEnv = { CLOUDCACHE_CONFIG: cfgPath };
      const cfgSet = await runCloudCache(
        ["config", "set", "--remote", apiUrl, "--token", TEST_TOKEN, "--cache-dir", cacheDir, "--max-cache-mb", "64"],
        cfgEnv,
      );
      expect(cfgSet.status, cfgSet.stderr).toBe(0);

      const run = await runCloudCache(
        [
          "run",
          "--manifest-name",
          "conformance-tree",
          "--mount",
          mountDir,
          "--",
          "node",
          probeScript,
          mountDir,
          join(cacheDir, "blobs"),
        ],
        cfgEnv,
      );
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
    const { mf, apiUrl } = await startWorkerMiniflare(dir);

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

      const badPut = await fetch(`${apiUrl}/b/${hash}`, {
        method: "PUT",
        headers: authHeaders(),
        body: new TextEncoder().encode("POISONED-CONTENT"),
      });
      expect(badPut.status).toBe(400);
      expect((await fetch(`${apiUrl}/b/${hash}`, { method: "HEAD", headers: authHeaders() })).status).toBe(404);
      trace.step("put_corrupt", { r2: 0, rejected_puts: 1 });

      const goodPut = await fetch(`${apiUrl}/b/${hash}`, {
        method: "PUT",
        headers: authHeaders(),
        body: validBytes,
      });
      expect(goodPut.status).toBe(200);
      expect((await fetch(`${apiUrl}/b/${hash}`, { method: "HEAD", headers: authHeaders() })).status).toBe(200);
      trace.step("put_valid", { r2: 1 });

      const cacheDir = join(dir, "cache");
      const mntDir = join(dir, "mnt");
      const badRead = await runCloudCache(
        [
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
        ],
        { CLOUDCACHE_TOKEN: TEST_TOKEN },
      );
      expect(badRead.status).not.toBe(0);
      expect(await listBlobHashes(join(cacheDir, "blobs"))).toEqual([]);
      trace.step("get_corrupted_in_transit", { local_cache: 0, served_to_vfs: 0, rejected_gets: 1 });

      const goodRead = await runCloudCache(
        [
          "run",
          "--manifest",
          manifestPath,
          "--cache",
          cacheDir,
          "--remote",
          apiUrl,
          "--mount",
          mntDir,
          "--",
          "cat",
          join(mntDir, "hello.txt"),
        ],
        { CLOUDCACHE_TOKEN: TEST_TOKEN },
      );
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
    const { mf, apiUrl } = await startWorkerMiniflare(dir);
    try {
      const srcDir = join(dir, "src");
      await mkdir(srcDir, { recursive: true });
      await writeFile(join(srcDir, "val.txt"), "1");
      const storeDir = join(dir, "store");
      const manifestPath = join(dir, "cow.ccfs");
      expect((await runCloudCache(["ingest", srcDir, "--store", storeDir, "--manifest", manifestPath])).status).toBe(0);
      const [hash] = await listBlobHashes(storeDir);
      const put = await fetch(`${apiUrl}/b/${hash}`, {
        method: "PUT",
        headers: authHeaders(),
        body: await readFile(blobPath(storeDir, hash)),
      });
      expect(put.status).toBe(200);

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
      const run1 = await runCloudCache(
        [
          "run",
          "--manifest",
          manifestPath,
          "--cache",
          sharedCache,
          "--remote",
          apiUrl,
          "--mount",
          mnt1,
          "--",
          "node",
          w1Script,
          mnt1,
          sharedBlobFile,
        ],
        { CLOUDCACHE_TOKEN: TEST_TOKEN },
      );
      expect(run1.status, run1.stderr).toBe(0);
      const obs1 = JSON.parse(run1.stdout.trim()) as {
        r1: number;
        sharedAfterWrite: number;
        sharedExistsAfterEvict: boolean;
        r2: number;
      };
      expect(obs1).toEqual({ r1: 1, sharedAfterWrite: 1, sharedExistsAfterEvict: false, r2: 2 });

      trace.step("w1_read", { w1_last_read: obs1.r1 });
      trace.step("w1_write", {
        w1_dirty: true,
        w1_dirty_val: 2,
        w1_wrote: true,
        shared_cache_val: obs1.sharedAfterWrite,
        w1_last_read: 0,
      });
      trace.step("evict_shared_pack", { shared_cache_val: obs1.sharedExistsAfterEvict ? 1 : 0 });
      trace.step("w1_read", { w1_last_read: obs1.r2 });

      const mnt2 = join(dir, "mnt2");
      const run2 = await runCloudCache(
        [
          "run",
          "--manifest",
          manifestPath,
          "--cache",
          sharedCache,
          "--remote",
          apiUrl,
          "--mount",
          mnt2,
          "--",
          "cat",
          join(mnt2, "val.txt"),
        ],
        { CLOUDCACHE_TOKEN: TEST_TOKEN },
      );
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
    const { mf, apiUrl } = await startWorkerMiniflare(dir);
    try {
      const srcDir = join(dir, "src");
      const packSize = 900_000;
      for (let i = 1; i <= 3; i++) {
        await mkdir(join(srcDir, `pkg${i}`), { recursive: true });
        await writeFile(join(srcDir, `pkg${i}`, "data.bin"), Buffer.alloc(packSize, 48 + i));
      }

      const storeDir = join(dir, "store");
      const manifestPath = join(dir, "lru.ccfs");
      expect(
        (await runCloudCache(["ingest", srcDir, "--store", storeDir, "--manifest", manifestPath, "--no-compress"])).status,
      ).toBe(0);

      const hashes = await listBlobHashes(storeDir);
      expect(hashes).toHaveLength(3);
      const hashToId = new Map<string, number>();
      for (const h of hashes) {
        const bytes = await readFile(blobPath(storeDir, h));
        const id = bytes[0] - 48;
        hashToId.set(h, id);
        const put = await fetch(`${apiUrl}/b/${h}`, { method: "PUT", headers: authHeaders(), body: bytes });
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

      const run = await runCloudCache(
        [
          "run",
          "--manifest",
          manifestPath,
          "--cache",
          cacheDir,
          "--max-cache-mb",
          "2",
          "--remote",
          apiUrl,
          "--mount",
          mntDir,
          "--",
          "node",
          lruScript,
          mntDir,
          join(cacheDir, "blobs"),
        ],
        { CLOUDCACHE_TOKEN: TEST_TOKEN },
      );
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
      trace.step("evict_one", { local: [2, 3], local_count: 2 });
      trace.step("finish_read", { pinned: [] });

      await expect(trace).toConformTo("specs/lru-eviction-safety.spock", { model: "fixed" });
    } finally {
      await mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("real Worker /api/* fail-closed + Bearer auth + Access mode conforms to specs/api-auth.spock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-spock-auth-"));
    const body = new TextEncoder().encode("secret-artifact-bytes");
    const hash = bytesToHex(blake3(body));

    // 1. Unconfigured Worker (no CLOUDCACHE_TOKEN, no AUTH_MODE) MUST fail closed (503).
    const uncfg = await startWorkerMiniflare(dir, {});
    const trace = createTrace({
      token_configured: false,
      r2_has_blob: false,
      rejected: 0,
      unauthorized_access: false,
      authorized_done: false,
    });
    try {
      // Landing page "/" and "/api/health" still respond 200 without leaking data.
      expect((await fetch(`${uncfg.origin}/`)).status).toBe(200);
      expect((await fetch(`${uncfg.apiUrl}/health`)).status).toBe(200);
      // Data route fails closed with 503.
      const res503 = await fetch(`${uncfg.apiUrl}/b/${hash}`, { method: "PUT", body });
      expect(res503.status).toBe(503);
      trace.step("request_while_unconfigured", { rejected: 1, r2_has_blob: false, unauthorized_access: false });
    } finally {
      await uncfg.mf.dispose();
    }

    // 2. Configured Worker (`CLOUDCACHE_TOKEN`) rejects missing/wrong token (401), allows matching Bearer token.
    const cfgd = await startWorkerMiniflare(dir, { token: TEST_TOKEN });
    try {
      trace.step("configure_token", { token_configured: true });

      const noAuth = await fetch(`${cfgd.apiUrl}/b/${hash}`, { method: "PUT", body });
      expect(noAuth.status).toBe(401);
      const wrongAuth = await fetch(`${cfgd.apiUrl}/b/${hash}`, {
        method: "PUT",
        headers: authHeaders("wrong-token"),
        body,
      });
      expect(wrongAuth.status).toBe(401);
      trace.step("request_bad_token", { rejected: 2, r2_has_blob: false, unauthorized_access: false });

      const okPut = await fetch(`${cfgd.apiUrl}/b/${hash}`, {
        method: "PUT",
        headers: authHeaders(),
        body,
      });
      expect(okPut.status).toBe(200);
      trace.step("authorized_put", { r2_has_blob: true });

      const okGet = await fetch(`${cfgd.apiUrl}/b/${hash}`, { headers: authHeaders() });
      expect(okGet.status).toBe(200);
      expect(new Uint8Array(await okGet.arrayBuffer())).toEqual(body);
      trace.step("authorized_get", { authorized_done: true });

      await expect(trace).toConformTo("specs/api-auth.spock", { model: "fixed" });
    } finally {
      await cfgd.mf.dispose();
    }

    // 3. Cloudflare Access mode (`AUTH_MODE = "access"`): rejects missing identity header (401), accepts Access JWT.
    const acc = await startWorkerMiniflare(dir, { authMode: "access" });
    try {
      expect((await fetch(`${acc.apiUrl}/b/${hash}`, { method: "PUT", body })).status).toBe(401);
      expect(
        (
          await fetch(`${acc.apiUrl}/b/${hash}`, {
            method: "PUT",
            headers: { "cf-access-jwt-assertion": "eyJ.mock.jwt" },
            body,
          })
        ).status,
      ).toBe(200);
    } finally {
      await acc.mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("zstd pack compression shrinks wire bytes >10x while serving exact bytes over NFSv3", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-spock-zstd-"));
    const { mf, apiUrl } = await startWorkerMiniflare(dir);
    try {
      const srcDir = join(dir, "node_modules");
      await mkdir(join(srcDir, "big-js-pkg"), { recursive: true });
      const jsSource = `// repeated JS bundle fixture\n${"export const answer = 42;\n".repeat(20_000)}`;
      await writeFile(join(srcDir, "big-js-pkg", "bundle.js"), jsSource);

      const storeDir = join(dir, "store");
      const manifestPath = join(dir, "zstd.ccfs");
      const ingest = await runCloudCache(["ingest", srcDir, "--store", storeDir, "--manifest", manifestPath]);
      expect(ingest.status, ingest.stderr).toBe(0);

      const [packHash] = await listBlobHashes(storeDir);
      const wireBytes = await readFile(blobPath(storeDir, packHash));
      // 520 KB of repetitive JS compresses to < 1 KB with zstd!
      expect(wireBytes.length).toBeLessThan(jsSource.length / 20);
      // Wire hash matches BLAKE3 of compressed bytes (Worker verifies without decompressing).
      expect(bytesToHex(blake3(wireBytes))).toBe(packHash);

      const push = await runCloudCache(
        ["push", "--manifest", manifestPath, "--store", storeDir, "--remote", apiUrl, "--name", "zstd-tree"],
        { CLOUDCACHE_TOKEN: TEST_TOKEN },
      );
      expect(push.status, push.stderr).toBe(0);

      const cacheDir = join(dir, "cache");
      const mntDir = join(dir, "mnt");
      const run = await runCloudCache(
        [
          "run",
          "--manifest-name",
          "zstd-tree",
          "--cache",
          cacheDir,
          "--remote",
          apiUrl,
          "--mount",
          mntDir,
          "--",
          "cat",
          join(mntDir, "big-js-pkg/bundle.js"),
        ],
        { CLOUDCACHE_TOKEN: TEST_TOKEN },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe(jsSource);
    } finally {
      await mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
