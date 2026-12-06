// Runs the real CloudCache Worker (with its R2 bucket and ledger Durable Object) in Miniflare.

import { join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import {
  Log,
  LogLevel,
  Miniflare,
  Response as MiniflareResponse,
  type Request as MiniflareRequest,
  type WorkerOptions as MiniflareWorkerOptions,
} from "miniflare";

/** A binding as Miniflare's worker config takes it. */
type Binding = NonNullable<MiniflareWorkerOptions["config"]["env"]>[string];

const ROOT = resolve(import.meta.dirname, "..");

export type WorkerOptions = {
  token?: string;
  authMode?: string;
  retentionDays?: number;
  maxStorageGb?: number;
  /** Access mode with real JWT verification; the issuer's certs are served to the Worker. */
  access?: { teamDomain: string; aud: string; jwks: object };
  /** Enables /api/admin/clock and shrinks the grace window to `graceMs`. */
  testClock?: { graceMs: number };
};

export type RunningWorker = { mf: Miniflare; origin: string; apiUrl: string };

export async function startWorker(workDir: string, opts: WorkerOptions): Promise<RunningWorker> {
  const outFile = join(workDir, `worker-${Math.random().toString(36).slice(2)}.mjs`);
  await build({
    entryPoints: [resolve(ROOT, "packages/cloudcache-cli/src/server/index.ts")],
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    target: "es2024",
    jsx: "automatic",
    external: ["cloudflare:*", "node:*"],
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "error",
  });
  const contents = await readFile(outFile, "utf8");
  const name = "cloudcache-test";
  const text = (value: string): Binding => ({ type: "text", value });
  const env: Record<string, Binding> = {
    BUCKET: { type: "r2" },
    LEDGER: { type: "durable-object", worker: name, exportName: "CloudCacheLedger" },
  };
  if (opts.token !== undefined) env.CLOUDCACHE_TOKEN = text(opts.token);
  if (opts.authMode !== undefined) env.AUTH_MODE = text(opts.authMode);
  if (opts.access !== undefined) {
    env.AUTH_MODE = text("access");
    env.ACCESS_TEAM_DOMAIN = text(opts.access.teamDomain);
    env.ACCESS_AUD = text(opts.access.aud);
  }
  if (opts.retentionDays !== undefined) env.RETENTION_DAYS = text(String(opts.retentionDays));
  if (opts.maxStorageGb !== undefined) env.MAX_STORAGE_GB = text(String(opts.maxStorageGb));
  if (opts.testClock !== undefined) {
    env.CLOUDCACHE_TEST_CLOCK = text("1");
    env.CLOUDCACHE_TEST_GRACE_MS = text(String(opts.testClock.graceMs));
  }
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    telemetry: { enabled: false },
    log: new Log(LogLevel.WARN),
    workers: [
      {
        config: {
          name,
          manifest: { mainModule: "index.mjs", modules: { "index.mjs": { type: "esm", contents } } },
          compatibilityDate: "2026-10-13",
          exports: { CloudCacheLedger: { type: "durable-object", storage: "sqlite" } },
          env,
        },
        ...(opts.access === undefined ? {} : { dev: { outboundService: { type: "fetcher", handler: accessCerts(opts.access) } } }),
      },
    ],
  });
  const origin = (await mf.ready).toString().replace(/\/$/, "");
  return { mf, origin, apiUrl: `${origin}/api` };
}

/** Answers the Worker's outbound fetches with the Access team's certs, and 404 for anything else. */
function accessCerts(access: { teamDomain: string; jwks: object }) {
  return (request: MiniflareRequest): MiniflareResponse =>
    request.url === `https://${access.teamDomain}/cdn-cgi/access/certs`
      ? MiniflareResponse.json(access.jwks)
      : new MiniflareResponse("unexpected outbound fetch", { status: 404 });
}
