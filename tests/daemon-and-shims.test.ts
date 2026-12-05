import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { describe, expect, test } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const CLOUDCACHE_BIN = resolve(ROOT, "target/release/cloudcache");
const TEST_TOKEN = "cc_daemon_test_token";

async function startWorker(dir: string): Promise<{ mf: Miniflare; apiUrl: string }> {
  const outFile = join(dir, "worker.mjs");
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
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    telemetry: { enabled: false },
    log: new Log(LogLevel.WARN),
    workers: [
      {
        config: {
          name: "cloudcache-daemon-test",
          manifest: {
            mainModule: "index.mjs",
            modules: { "index.mjs": { type: "esm", contents } },
          },
          compatibilityDate: "2026-10-13",
          env: {
            BUCKET: { type: "r2" },
            CLOUDCACHE_TOKEN: { type: "text", value: TEST_TOKEN },
          } as never,
        },
      },
    ],
  });
  const origin = (await mf.ready).toString().replace(/\/$/, "");
  return { mf, apiUrl: `${origin}/api` };
}

async function runBin(
  bin: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...opts.env },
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

describe("cloudcache background daemon + lockfile-keyed shims", () => {
  test("daemon auto-starts, shares LRU across mounts, and pnpm shim turns 2nd repo install into instant lazy mount", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-daemon-"));
    const { mf, apiUrl } = await startWorker(dir);
    const sockPath = join(dir, "daemon.sock");
    const cfgPath = join(dir, "config.toml");
    const cacheDir = join(dir, "cache");
    const shimDir = join(dir, "shims");
    const fakeBinDir = join(dir, "fake-bin");
    const fakeInvocations = join(dir, "fake-pnpm-runs.log");

    const baseEnv = {
      CLOUDCACHE_SOCKET: sockPath,
      CLOUDCACHE_CONFIG: cfgPath,
    };

    try {
      // Configure per-machine config.toml pointing at Miniflare R2.
      const cfgRes = await runBin(
        CLOUDCACHE_BIN,
        ["config", "set", "--remote", apiUrl, "--token", TEST_TOKEN, "--cache-dir", cacheDir, "--max-cache-mb", "64"],
        { env: baseEnv },
      );
      expect(cfgRes.status, cfgRes.stderr).toBe(0);

      // Install shims into isolated shimDir.
      const shimRes = await runBin(CLOUDCACHE_BIN, ["shim", "install", "--dir", shimDir], { env: baseEnv });
      expect(shimRes.status, shimRes.stderr).toBe(0);

      // Create a fake `pnpm` that records every invocation and writes a synthetic node_modules.
      await mkdir(fakeBinDir, { recursive: true });
      const fakePnpm = join(fakeBinDir, "pnpm");
      await writeFile(
        fakePnpm,
        `#!/bin/sh
echo "ran:$PWD:$*" >> "${fakeInvocations}"
mkdir -p node_modules/demo-pkg
echo 'export const greeting = "hello from cloudcache";' > node_modules/demo-pkg/index.js
`,
      );
      await chmod(fakePnpm, 0o755);

      const lockfileBody = "lockfileVersion: '9.0'\npackages:\n  demo-pkg@1.0.0: {}\n";
      const pathWithShims = `${shimDir}:${fakeBinDir}:${process.env.PATH ?? ""}`;

      // Repo A: cache MISS -> runs fake pnpm, ingests + pushes node_modules to Miniflare R2.
      const repoA = join(dir, "repo-a");
      await mkdir(repoA, { recursive: true });
      await writeFile(join(repoA, "pnpm-lock.yaml"), lockfileBody);

      const installA = await runBin(join(shimDir, "pnpm"), ["install", "--frozen-lockfile"], {
        cwd: repoA,
        env: { ...baseEnv, PATH: pathWithShims },
      });
      expect(installA.status, `${installA.stdout}\n${installA.stderr}`).toBe(0);
      expect(installA.stderr).toContain("MISS");

      // Repo B (brand new checkout with identical lockfile): cache HIT -> lazy NFSv3 mount, fake pnpm NEVER runs!
      const repoB = join(dir, "repo-b");
      await mkdir(repoB, { recursive: true });
      await writeFile(join(repoB, "pnpm-lock.yaml"), lockfileBody);

      const installB = await runBin(join(shimDir, "pnpm"), ["install", "--frozen-lockfile"], {
        cwd: repoB,
        env: { ...baseEnv, PATH: pathWithShims },
      });
      expect(installB.status, `${installB.stdout}\n${installB.stderr}`).toBe(0);
      expect(installB.stderr).toContain("HIT");

      // Fake pnpm ran ONLY ONCE (for Repo A), never for Repo B!
      const runs = (await readFile(fakeInvocations, "utf8")).trim().split("\n");
      expect(runs).toHaveLength(1);
      expect(runs[0]).toContain("repo-a");

      // Reading from Repo B's mounted node_modules lazily fetches + serves exact bytes!
      const content = await readFile(join(repoB, "node_modules/demo-pkg/index.js"), "utf8");
      expect(content).toBe('export const greeting = "hello from cloudcache";\n');

      // Daemon status reports active mount + shared cache stats.
      const statusRes = await runBin(CLOUDCACHE_BIN, ["status", "--json"], { env: baseEnv });
      expect(statusRes.status, statusRes.stderr).toBe(0);
      const status = JSON.parse(statusRes.stdout) as {
        mounts: Array<{ mountpoint: string; unique_files_read: number }>;
        stats: { remote_fetches: number };
      };
      expect(status.mounts).toHaveLength(1);
      expect(status.mounts[0].mountpoint).toContain("repo-b/node_modules");
      expect(status.mounts[0].unique_files_read).toBeGreaterThanOrEqual(1);
      expect(status.stats.remote_fetches).toBeGreaterThanOrEqual(1);

      // Cleanly unmount & stop daemon.
      const stopRes = await runBin(CLOUDCACHE_BIN, ["stop"], { env: baseEnv });
      expect(stopRes.status, stopRes.stderr).toBe(0);
    } finally {
      await runBin(CLOUDCACHE_BIN, ["stop"], { env: baseEnv }).catch(() => {});
      await mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
