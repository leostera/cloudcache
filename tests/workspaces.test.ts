// Workspace installs (RFD0005, issue #2), with the real package managers: a cache hit must restore
// what a native install writes inside workspace members, not just the root `node_modules`. Each
// case installs in one clean checkout (a miss that publishes), then in a second clean checkout
// (a hit), and runs real commands from inside a member there.

import { spawn, spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { startWorker } from "./worker.js";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = resolve(ROOT, "target/release/cloudcache");
const TOKEN = "cc_workspace_test_token";

const which = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout.toString().trim();

type Result = { status: number; stdout: string; stderr: string };

function run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<Result> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", fail);
    child.on("close", (code) => done({ status: code ?? -1, stdout, stderr }));
  });
}

type Files = Record<string, string>;

type Case = {
  tool: "pnpm" | "npm" | "bun";
  lockfile: string;
  /** Writes only the lockfile, in a scratch copy of the sources. */
  lock: string[];
  install: string[];
  files: Files;
};

const app = (deps: Record<string, string>) =>
  JSON.stringify({
    name: "app",
    version: "1.0.0",
    private: true,
    dependencies: deps,
    scripts: { check: "node check.js" },
  });

// Runs from packages/app: its own dependency, a workspace sibling, and (npm) a version that
// conflicts with the hoisted one, so it must come from the member's node_modules.
const CHECK = `const odd = require("is-odd");
const lib = require("lib");
const num = require("is-number/package.json").version;
console.log(JSON.stringify({ odd: odd(3), lib, num }));
`;

const shared: Files = {
  "packages/lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0", main: "index.js" }),
  "packages/lib/index.js": "module.exports = 'lib';\n",
  "packages/app/check.js": CHECK,
};

const CASES: Case[] = [
  {
    tool: "pnpm",
    lockfile: "pnpm-lock.yaml",
    lock: ["install", "--lockfile-only"],
    install: ["install", "--frozen-lockfile"],
    files: {
      ...shared,
      "package.json": JSON.stringify({ name: "root", private: true, devDependencies: { "is-number": "7.0.0" } }),
      // `pnpm run` checks dependencies first; `error` fails the run if it thinks they are stale,
      // where the default (`install`) would quietly start an install over the mount.
      "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\nverifyDepsBeforeRun: error\n',
      "packages/app/package.json": app({ "is-odd": "3.0.1", "is-number": "6.0.0", lib: "workspace:*" }),
    },
  },
  {
    tool: "npm",
    lockfile: "package-lock.json",
    lock: ["install", "--package-lock-only", "--no-audit", "--no-fund"],
    install: ["ci"],
    files: {
      ...shared,
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], devDependencies: { "is-number": "7.0.0" } }),
      "packages/app/package.json": app({ "is-odd": "3.0.1", "is-number": "6.0.0", lib: "1.0.0" }),
    },
  },
  {
    tool: "bun",
    lockfile: "bun.lock",
    lock: ["install", "--lockfile-only"],
    install: ["install", "--frozen-lockfile"],
    files: {
      ...shared,
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], devDependencies: { "is-number": "7.0.0" } }),
      "packages/app/package.json": app({ "is-odd": "3.0.1", "is-number": "6.0.0", lib: "workspace:*" }),
    },
  },
];

async function writeTree(root: string, files: Files) {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), contents);
  }
}

/** A sandbox with a Worker, configured shims, and a logging wrapper around the real `tool`. */
async function sandbox(tool: string, real: string) {
  const dir = await mkdtemp(join(tmpdir(), `cc-ws-${tool}-`));
  const worker = await startWorker(dir, { token: TOKEN });
  const env: Record<string, string> = {
    CLOUDCACHE_SOCKET: join(dir, "daemon.sock"),
    CLOUDCACHE_CONFIG: join(dir, "config.toml"),
  };
  const configured = await run(BIN, ["config", "set", "--remote", worker.apiUrl, "--token", TOKEN, "--cache-dir", join(dir, "cache")], { env });
  expect(configured.status, configured.stderr).toBe(0);
  const shims = join(dir, "shims");
  expect((await run(BIN, ["shim", "install", "--dir", shims], { env })).status).toBe(0);
  const wrappers = join(dir, "bin");
  const log = join(dir, "calls.log");
  await mkdir(wrappers, { recursive: true });
  await writeFile(join(wrappers, tool), `#!/bin/sh\necho "$PWD $*" >> "${log}"\nexec "${real}" "$@"\n`);
  await chmod(join(wrappers, tool), 0o755);
  env.PATH = `${shims}:${wrappers}:${process.env.PATH ?? ""}`;
  const calls = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  const dispose = async () => {
    await run(BIN, ["stop"], { env }).catch(() => {});
    await worker.mf.dispose();
    await rm(dir, { recursive: true, force: true });
  };
  return { dir, env, shims, calls, dispose };
}

for (const c of CASES) {
  const real = which(c.tool);
  describe.skipIf(real === "")(`${c.tool} workspace`, () => {
    test(
      "a hit restores member node_modules, and member commands work without reinstalling",
      async () => {
        const box = await sandbox(c.tool, real);
        try {
          // Generate the lockfile once, outside the checkouts.
          const seed = join(box.dir, "seed");
          await writeTree(seed, c.files);
          const locked = await run(real, c.lock, { cwd: seed });
          expect(locked.status, locked.stderr).toBe(0);
          const checkouts = [join(box.dir, "repo-a"), join(box.dir, "repo-b")];
          for (const repo of checkouts) {
            await writeTree(repo, c.files);
            await copyFile(join(seed, c.lockfile), join(repo, c.lockfile));
          }
          const [repoA, repoB] = checkouts as [string, string];
          const install = (cwd: string) => run(join(box.shims, c.tool), c.install, { cwd, env: box.env });

          const a = await install(repoA);
          expect(a.status, a.stderr).toBe(0);
          expect(a.stderr).toContain(`MISS ${c.tool}-`);
          expect(a.stderr).toMatch(/and 1 workspace member/);
          const native = await run("node", ["check.js"], { cwd: join(repoA, "packages/app") });
          expect(native.status, native.stderr).toBe(0);

          const b = await install(repoB);
          expect(b.status, b.stderr).toBe(0);
          expect(b.stderr).toContain(`HIT ${c.tool}-`);
          expect(b.stderr).toContain("restored node_modules for 1 workspace member");
          const installs = (await box.calls()).filter((l) => l.includes(` ${c.install[0]}`) && !l.includes("--lockfile-only") && !l.includes("--package-lock-only"));
          expect(installs).toHaveLength(1);
          expect(installs[0]).toContain("repo-a");

          // Inside the member, on the hit: the same result as the native install.
          const member = join(repoB, "packages/app");
          const hit = await run("node", ["check.js"], { cwd: member });
          expect(hit.status, hit.stderr).toBe(0);
          expect(JSON.parse(hit.stdout)).toEqual(JSON.parse(native.stdout));
          expect(JSON.parse(hit.stdout)).toEqual({ odd: true, lib: "lib", num: "6.0.0" });

          // The package manager's own run path, from the member. For pnpm this also proves it
          // considers the restored dependencies up to date.
          const script = await run(real, ["run", "check"], { cwd: member, env: box.env });
          expect(script.status, `${script.stdout}\n${script.stderr}`).toBe(0);
          expect(script.stdout).toContain('"num":"6.0.0"');
        } finally {
          await box.dispose();
        }
      },
      240_000,
    );
  });
}

describe.skipIf(which("pnpm") === "")("pnpm single package (control)", () => {
  test("a project without workspace members still hits and resolves", async () => {
    const real = which("pnpm");
    const box = await sandbox("pnpm", real);
    try {
      const files = {
        "package.json": JSON.stringify({ name: "solo", private: true, dependencies: { "is-odd": "3.0.1" } }),
        "check.js": "console.log(require('is-odd')(3));\n",
      };
      const seed = join(box.dir, "seed");
      await writeTree(seed, files);
      expect((await run(real, ["install", "--lockfile-only"], { cwd: seed })).status).toBe(0);
      for (const repo of ["repo-a", "repo-b"]) {
        await writeTree(join(box.dir, repo), files);
        await copyFile(join(seed, "pnpm-lock.yaml"), join(box.dir, repo, "pnpm-lock.yaml"));
      }
      const a = await run(join(box.shims, "pnpm"), ["install", "--frozen-lockfile"], { cwd: join(box.dir, "repo-a"), env: box.env });
      expect(a.stderr).toContain("MISS pnpm-");
      expect(a.stderr).not.toContain("workspace member");
      const b = await run(join(box.shims, "pnpm"), ["install", "--frozen-lockfile"], { cwd: join(box.dir, "repo-b"), env: box.env });
      expect(b.stderr).toContain("HIT pnpm-");
      const check = await run("node", ["check.js"], { cwd: join(box.dir, "repo-b") });
      expect(check.stdout.trim()).toBe("true");
    } finally {
      await box.dispose();
    }
  }, 180_000);
});
