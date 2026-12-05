import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { cloudcache, createInstance, main, workerNameFor } from "../packages/cloudcache-cli/dist/index.js";

const ROOT = resolve(import.meta.dirname, "..");

describe("cloudcache npm package (create CLI + cloudcache/cloudflare helper)", () => {
  test("cloudcache() builds valid token and access cf/config Worker definitions", () => {
    const tokenWorker = cloudcache({
      name: "my-cache",
      entrypoint: "./index.ts",
    });
    expect(tokenWorker.name).toBe("my-cache");
    expect(tokenWorker.workersDev).toBe(true);
    expect(tokenWorker.domains).toBeUndefined();
    expect(tokenWorker.env.BUCKET).toEqual({ type: "r2", name: "my-cache-blobs" });
    expect(tokenWorker.env.CLOUDCACHE_TOKEN).toEqual({ type: "secret" });
    expect(tokenWorker.env.AUTH_MODE).toBeUndefined();

    const accessWorker = cloudcache({
      name: "team-cache",
      entrypoint: "./index.ts",
      domain: "cloudcache.example.com",
      auth: "access",
      bucket: "shared-team-cache",
    });
    expect(accessWorker.workersDev).toBe(false);
    expect(accessWorker.domains).toEqual(["cloudcache.example.com"]);
    expect(accessWorker.env.BUCKET).toEqual({ type: "r2", name: "shared-team-cache" });
    expect(accessWorker.env.AUTH_MODE).toEqual({ type: "text", value: "access" });
    expect(accessWorker.env.CLOUDCACHE_TOKEN).toBeUndefined();

    expect(() => cloudcache({ name: "BAD_NAME", entrypoint: "./index.ts" })).toThrow(RangeError);
    expect(() => cloudcache({ name: "ok", entrypoint: "./index.ts", domain: "not a domain" })).toThrow(RangeError);
  });

  test("workerNameFor normalizes directory names", () => {
    expect(workerNameFor("/tmp/My_Cache")).toBe("my-cache");
    expect(workerNameFor("personal.cache")).toBe("personal-cache");
  });

  test("`cloudcache create` scaffolds a project that actually builds with `cf build`", async () => {
    const parent = await mkdtemp(join(tmpdir(), "cc-create-test-"));
    const target = join(parent, "my_cache");
    try {
      const code = main(["create", target, "--domain", "cloudcache.example.com", "--auth", "token"], "bun/1.4.5");
      expect(code).toBe(0);

      expect(existsSync(join(target, "package.json"))).toBe(true);
      expect(existsSync(join(target, "index.ts"))).toBe(true);
      expect(existsSync(join(target, "cloudflare.config.ts"))).toBe(true);
      expect(existsSync(join(target, "vite.config.ts"))).toBe(true);
      expect(existsSync(join(target, "README.md"))).toBe(true);

      const cfg = await readFile(join(target, "cloudflare.config.ts"), "utf8");
      expect(cfg).toContain('name: "my-cache"');
      expect(cfg).toContain('domain: "cloudcache.example.com"');
      expect(cfg).toContain('auth: "token"');

      // Refuses to overwrite a non-empty directory.
      expect(() => createInstance({ directory: target })).toThrow(RangeError);

      // Symlink workspace node_modules (which resolves `cloudcache`, `cf`, `vite`, `@cloudflare/vite-plugin`)
      // and run real `cf build` inside the scaffolded project!
      await symlink(join(ROOT, "node_modules"), join(target, "node_modules"));
      const build = await new Promise<{ status: number; stdout: string; stderr: string }>((resolvePromise, reject) => {
        const child = spawn(join(ROOT, "node_modules/.bin/cf"), ["build"], {
          cwd: target,
          stdio: ["ignore", "pipe", "pipe"],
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
        child.on("close", (status) => resolvePromise({ status: status ?? -1, stdout, stderr }));
      });
      expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
      expect(existsSync(join(target, ".cloudflare/output/v1/workers/default/bundle/index.js"))).toBe(true);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
