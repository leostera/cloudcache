import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { cloudcache, createInstance, main, workerNameFor } from "../packages/cloudcache-cli/dist/index.js";

const ROOT = resolve(import.meta.dirname, "..");
const AUD = "0123456789abcdef".repeat(4);

describe("cloudcache npm package (create CLI + cloudcache/cloudflare helper)", () => {
  test("cloudcache() builds valid token and access cf/config Worker definitions", () => {
    const tokenWorker = cloudcache({
      name: "my-cache",
      entrypoint: "./index.ts",
      domain: "cache.example.com",
    });
    expect(tokenWorker.name).toBe("my-cache");
    expect(tokenWorker.workersDev).toBe(false);
    expect(tokenWorker.previewUrls).toBe(false);
    expect(tokenWorker.domains).toEqual(["cache.example.com"]);
    expect(tokenWorker.env.BUCKET).toEqual({ type: "r2", name: "my-cache-blobs" });
    expect(tokenWorker.env.CLOUDCACHE_TOKEN).toEqual({ type: "secret" });
    expect(tokenWorker.env.AUTH_MODE).toBeUndefined();

    const accessWorker = cloudcache({
      name: "team-cache",
      entrypoint: "./index.ts",
      domain: "cloudcache.example.com",
      auth: "access",
      access: { teamDomain: "example.cloudflareaccess.com", aud: AUD },
      bucket: "shared-team-cache",
    });
    expect(accessWorker.workersDev).toBe(false);
    expect(accessWorker.domains).toEqual(["cloudcache.example.com"]);
    expect(accessWorker.env.BUCKET).toEqual({ type: "r2", name: "shared-team-cache" });
    expect(accessWorker.env.AUTH_MODE).toEqual({ type: "text", value: "access" });
    expect(accessWorker.env.CLOUDCACHE_TOKEN).toBeUndefined();
    expect(accessWorker.env.ACCESS_TEAM_DOMAIN).toEqual({ type: "text", value: "example.cloudflareaccess.com" });
    expect(accessWorker.env.ACCESS_AUD).toEqual({ type: "text", value: AUD });

    const domain = "cache.example.com";
    expect(() => cloudcache({ name: "BAD_NAME", entrypoint: "./index.ts", domain })).toThrow(RangeError);
    expect(() => cloudcache({ name: "ok", entrypoint: "./index.ts", domain: "not a domain" })).toThrow(RangeError);
  });

  test("cloudcache() refuses to deploy publicly or with half-configured Access", () => {
    // No domain: workers.dev must be asked for explicitly.
    expect(() => cloudcache({ name: "ok", entrypoint: "./index.ts" })).toThrow(/workersDev: true/);
    expect(cloudcache({ name: "ok", entrypoint: "./index.ts", workersDev: true }).workersDev).toBe(true);

    const base = { name: "ok", entrypoint: "./index.ts", domain: "cache.example.com", auth: "access" as const };
    expect(() => cloudcache(base)).toThrow(/access.teamDomain/);
    expect(() => cloudcache({ ...base, access: { teamDomain: "example.com", aud: AUD } })).toThrow(/teamDomain/);
    expect(() => cloudcache({ ...base, access: { teamDomain: "example.cloudflareaccess.com", aud: "nope" } })).toThrow(/AUD tag/);
    // The scaffold's placeholders fail the same way, so an unfinished project never deploys open.
    expect(() =>
      cloudcache({ ...base, access: { teamDomain: "<team>.cloudflareaccess.com", aud: "<Access application AUD tag>" } }),
    ).toThrow(RangeError);
  });

  test("`cloudcache create` needs a domain or an explicit --workers-dev", async () => {
    const parent = await mkdtemp(join(tmpdir(), "cc-create-test-"));
    try {
      expect(main(["create", join(parent, "a")], "bun/1.4.5")).toBe(2);
      expect(main(["create", join(parent, "b"), "--domain", "c.example.com", "--workers-dev"], "bun/1.4.5")).toBe(2);
      expect(main(["create", join(parent, "c"), "--workers-dev"], "bun/1.4.5")).toBe(0);
      expect(await readFile(join(parent, "c", "cloudflare.config.ts"), "utf8")).toContain("workersDev: true");
      expect(main(["create", join(parent, "d"), "--domain", "c.example.com", "--auth", "access", "--access-team", "example.cloudflareaccess.com", "--access-aud", AUD], "bun/1.4.5")).toBe(0);
      const cfg = await readFile(join(parent, "d", "cloudflare.config.ts"), "utf8");
      expect(cfg).toContain('teamDomain: "example.cloudflareaccess.com"');
      expect(cfg).toContain(`aud: "${AUD}"`);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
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
      expect(() => createInstance({ directory: target, hosting: { domain: "c.example.com" } })).toThrow(RangeError);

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
