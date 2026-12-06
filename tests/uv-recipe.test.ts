// The uv recipe (RFD0002) with the real `uv`: the first checkout installs and publishes a
// relocatable `.venv`; a second checkout mounts it lazily, relinks the interpreter, and imports
// from it without `uv sync` ever running there.

import { spawn, spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { startWorker } from "./worker.js";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = resolve(ROOT, "target/release/cloudcache");
const TOKEN = "cc_uv_test_token";
const realUv = spawnSync("sh", ["-c", "command -v uv"]).stdout.toString().trim();

function run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  return new Promise<{ status: number; stdout: string; stderr: string }>((done, fail) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", fail);
    child.on("close", (code) => done({ status: code ?? -1, stdout, stderr }));
  });
}

describe.skipIf(realUv === "")("uv recipe", () => {
  test(
    "a second checkout mounts the first checkout's venv and imports from it",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "cc-uv-"));
      const { mf, apiUrl } = await startWorker(dir, { token: TOKEN });
      const env = { CLOUDCACHE_SOCKET: join(dir, "daemon.sock"), CLOUDCACHE_CONFIG: join(dir, "config.toml") };
      try {
        expect((await run(BIN, ["config", "set", "--remote", apiUrl, "--token", TOKEN, "--cache-dir", join(dir, "cache")], { env })).status).toBe(0);
        const shims = join(dir, "shims");
        expect((await run(BIN, ["shim", "install", "--dir", shims], { env })).status).toBe(0);

        // A uv wrapper that records every invocation, then runs the real uv.
        const fakeBin = join(dir, "bin");
        const log = join(dir, "uv-calls.log");
        await mkdir(fakeBin, { recursive: true });
        await writeFile(join(fakeBin, "uv"), `#!/bin/sh\necho "$PWD $*" >> "${log}"\nexec "${realUv}" "$@"\n`);
        await chmod(join(fakeBin, "uv"), 0o755);
        const PATH = `${shims}:${fakeBin}:${process.env.PATH ?? ""}`;

        const project = `[project]\nname = "demo"\nversion = "0.1.0"\nrequires-python = ">=3.9"\ndependencies = ["six==1.17.0"]\n\n[tool.uv]\npackage = false\n`;
        const repoA = join(dir, "repo-a");
        const repoB = join(dir, "repo-b");
        for (const repo of [repoA, repoB]) {
          await mkdir(repo, { recursive: true });
          await writeFile(join(repo, "pyproject.toml"), project);
        }
        const lock = await run(realUv, ["lock", "--quiet"], { cwd: repoA });
        expect(lock.status, lock.stderr).toBe(0);
        await copyFile(join(repoA, "uv.lock"), join(repoB, "uv.lock"));

        const a = await run(join(shims, "uv"), ["sync", "--frozen"], { cwd: repoA, env: { ...env, PATH } });
        expect(a.status, a.stderr).toBe(0);
        expect(a.stderr).toContain("MISS uv-");
        expect(await readFile(join(repoA, ".venv/pyvenv.cfg"), "utf8")).toContain("relocatable = true");

        const b = await run(join(shims, "uv"), ["sync", "--frozen"], { cwd: repoB, env: { ...env, PATH } });
        expect(b.status, b.stderr).toBe(0);
        expect(b.stderr).toContain("HIT uv-");

        const py = await run(join(repoB, ".venv/bin/python"), ["-c", "import six, sys; print(six.__version__, sys.prefix)"]);
        expect(py.status, py.stderr).toBe(0);
        const [version, prefix = ""] = py.stdout.trim().split(" ");
        expect(version).toBe("1.17.0");
        expect(await realpath(prefix)).toBe(await realpath(join(repoB, ".venv")));

        const syncs = (await readFile(log, "utf8")).split("\n").filter((l) => / sync( |$)/.test(l));
        expect(syncs).toHaveLength(1);
        expect(syncs[0]).toContain("repo-a");
      } finally {
        await run(BIN, ["stop"], { env }).catch(() => {});
        await mf.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    },
    180_000,
  );
});

async function realpath(p: string): Promise<string> {
  return (await import("node:fs/promises")).realpath(p);
}
