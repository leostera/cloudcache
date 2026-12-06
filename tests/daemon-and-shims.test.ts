import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { startWorker } from "./worker.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLOUDCACHE_BIN = resolve(ROOT, "target/release/cloudcache");
const TEST_TOKEN = "cc_daemon_test_token";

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
    const { mf, apiUrl } = await startWorker(dir, { token: TEST_TOKEN });
    const sockPath = join(dir, "daemon.sock");
    const cfgPath = join(dir, "config.toml");
    const cacheDir = join(dir, "cache");
    const shimDir = join(dir, "shims");
    const fakeBinDir = join(dir, "fake-bin");
    const fakeInvocations = join(dir, "fake-pnpm-runs.log");

    const baseEnv = {
      CLOUDCACHE_SOCKET: sockPath,
      CLOUDCACHE_CONFIG: cfgPath,
      // Refresh mounted trees' leases every second instead of every 6 hours.
      CLOUDCACHE_LEASE_SECS: "1",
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
if [ -n "$FAKE_PNPM_FAIL" ]; then exit "$FAKE_PNPM_FAIL"; fi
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

      // While Repo B stays mounted, the daemon keeps looking its tree up, so retention keeps it.
      const hitsOf = async () => {
        const res = await fetch(`${apiUrl}/stats`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
        const stats = (await res.json()) as { trees: { hits: number }[] };
        return stats.trees[0]?.hits ?? 0;
      };
      const hitsAfterMount = await hitsOf();
      await expect.poll(hitsOf, { timeout: 15_000, interval: 200 }).toBeGreaterThan(hitsAfterMount);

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

      // The tree is republished under the same name with other contents (a racing publisher won).
      // A new mount serves the remote's current version, never a manifest cached on this machine.
      const treeName = ((await (await fetch(`${apiUrl}/stats`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } })).json()) as {
        trees: { name: string }[];
      }).trees[0]?.name;
      expect(treeName).toBeDefined();
      const republished = join(dir, "republished");
      await mkdir(join(republished, "demo-pkg"), { recursive: true });
      await writeFile(join(republished, "demo-pkg/index.js"), 'export const greeting = "republished";\n');
      const ingest = await runBin(CLOUDCACHE_BIN, ["ingest", republished, "--store", join(dir, "republished-store"), "--manifest", join(dir, "republished.ccfs")], { env: baseEnv });
      expect(ingest.status, ingest.stderr).toBe(0);
      const pushed = await runBin(
        CLOUDCACHE_BIN,
        ["push", "--manifest", join(dir, "republished.ccfs"), "--store", join(dir, "republished-store"), "--remote", apiUrl, "--name", String(treeName)],
        { env: { ...baseEnv, CLOUDCACHE_TOKEN: TEST_TOKEN } },
      );
      expect(pushed.status, pushed.stderr).toBe(0);
      const repoC = join(dir, "repo-c");
      await mkdir(repoC, { recursive: true });
      await writeFile(join(repoC, "pnpm-lock.yaml"), lockfileBody);
      const installC = await runBin(join(shimDir, "pnpm"), ["install", "--frozen-lockfile"], {
        cwd: repoC,
        env: { ...baseEnv, PATH: pathWithShims },
      });
      expect(installC.status, `${installC.stdout}\n${installC.stderr}`).toBe(0);
      expect(await readFile(join(repoC, "node_modules/demo-pkg/index.js"), "utf8")).toBe('export const greeting = "republished";\n');

      // A failing install exits with the tool's own status, and leaves no staging behind.
      const repoD = join(dir, "repo-d");
      await mkdir(repoD, { recursive: true });
      await writeFile(join(repoD, "pnpm-lock.yaml"), `${lockfileBody}  other-pkg@1.0.0: {}\n`);
      const installD = await runBin(join(shimDir, "pnpm"), ["install", "--frozen-lockfile"], {
        cwd: repoD,
        env: { ...baseEnv, PATH: pathWithShims, FAKE_PNPM_FAIL: "3" },
      });
      expect(installD.status, `${installD.stdout}\n${installD.stderr}`).toBe(3);
      expect((await readdir(cacheDir)).filter((e) => e.startsWith("stage"))).toEqual([]);

      // The install succeeds even when it cannot be shared: the cache never fails the build.
      const repoE = join(dir, "repo-e");
      await mkdir(repoE, { recursive: true });
      await writeFile(join(repoE, "pnpm-lock.yaml"), `${lockfileBody}  unshared-pkg@1.0.0: {}\n`);
      const installE = await runBin(join(shimDir, "pnpm"), ["install", "--frozen-lockfile"], {
        cwd: repoE,
        env: { ...baseEnv, PATH: pathWithShims, CLOUDCACHE_TOKEN: "wrong-token" },
      });
      expect(installE.status, `${installE.stdout}\n${installE.stderr}`).toBe(0);
      expect(installE.stderr).toContain("installed, but could not share");
      expect(await readFile(join(repoE, "node_modules/demo-pkg/index.js"), "utf8")).toContain("hello from cloudcache");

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
