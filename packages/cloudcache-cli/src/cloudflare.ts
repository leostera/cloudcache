/**
 * Builds the Cloudflare Worker configuration for a CloudCache instance inside `cloudflare.config.ts`.
 *
 * Runs in Node when the `cf` CLI loads the config: nothing here may runtime-import
 * `cloudflare:workers`. The returned Worker config is plain data, typed so `cf`'s `defineConfig`
 * accepts it directly.
 */

import type { WorkerConfig } from "cf/config";
import { AUD_TAG, TEAM_DOMAIN } from "./server/access.js";
import { COMPATIBILITY_DATE } from "./version.js";

export { COMPATIBILITY_DATE } from "./version.js";

type Entrypoint = NonNullable<WorkerConfig["entrypoint"]>;

/**
 * How `/api/*` endpoints authenticate callers:
 * - `"token"` (default): Bearer token set via `cf workers secrets update CLOUDCACHE_TOKEN`.
 * - `"access"`: Cloudflare Access; the Worker verifies the Access JWT on every request.
 */
export type CloudCacheAuth = "token" | "access";

/** An auth mode named on the command line, or null when it is not one. */
export function parseAuth(value: string | undefined): CloudCacheAuth | null {
  return value === "token" || value === "access" ? value : null;
}

export type CloudCacheOptions<E extends Entrypoint = Entrypoint> = Readonly<{
  /**
   * The Worker's name. Also defaults the R2 bucket to `<name>-blobs` unless `bucket` is set.
   * Never change the bucket name once there is data.
   */
  name: string;
  /** The instance's entry module: `import * as entrypoint from "./index.ts" with { type: "cf-worker" }`. */
  entrypoint: E;
  /** R2 bucket name holding content-addressed packs and manifests. Defaults to `<name>-blobs`. */
  bucket?: string;
  /**
   * Custom domain on one of your Cloudflare zones (e.g. `"cloudcache.example.com"`). Required
   * unless `workersDev` is explicitly `true`.
   */
  domain?: string;
  /**
   * Serve on `<name>.<subdomain>.workers.dev`. Off by default: the public workers.dev URL bypasses
   * anything you put in front of your domain, such as Cloudflare Access or WAF rules.
   */
  workersDev?: boolean;
  /**
   * Authentication for every route except `/api/health`:
   * - `"token"` (default): binds `CLOUDCACHE_TOKEN` secret (set via `cf workers secrets update`).
   * - `"access"`: requires `access`; the Worker verifies each request's Cloudflare Access JWT.
   */
  auth?: CloudCacheAuth;
  /** Required with `auth: "access"`: which Access application's tokens to accept. */
  access?: Readonly<{
    /** Zero Trust team domain, e.g. `"example.cloudflareaccess.com"`. */
    teamDomain: string;
    /** The Access application's Application Audience (AUD) tag (Overview tab in Zero Trust). */
    aud: string;
  }>;
  /** Days a tree or Bazel action may go unused before collection expires it. Defaults to 30; at least 1. */
  retentionDays?: number;
  /**
   * Optional storage budget: least recently used roots expire first while the bucket exceeds it.
   * Roots used within the last day (every mounted tree) never do, so the bucket may stay over it.
   */
  maxStorageGb?: number;
  /** Workers compatibility date. Defaults to the date this release is tested with. */
  compatibilityDate?: string;
  observability?: WorkerConfig["observability"];
}>;

type R2BucketBinding = { type: "r2"; name: string };
type SecretBinding = { type: "secret" };
type TextBinding = { type: "text"; value: string };
type DurableObjectBinding = { type: "durable-object"; worker: string; exportName: "CloudCacheLedger" };
type SqliteDurableObjectExport = { type: "durable-object"; storage: "sqlite" };

export type InstanceWorker<E extends Entrypoint = Entrypoint> = {
  name: string;
  entrypoint: E;
  compatibilityDate: string;
  workersDev: boolean;
  previewUrls: false;
  domains?: string[];
  observability: NonNullable<WorkerConfig["observability"]>;
  exports: { CloudCacheLedger: SqliteDurableObjectExport };
  env: {
    BUCKET: R2BucketBinding;
    LEDGER: DurableObjectBinding;
    CLOUDCACHE_TOKEN?: SecretBinding;
    AUTH_MODE?: TextBinding;
    ACCESS_TEAM_DOMAIN?: TextBinding;
    ACCESS_AUD?: TextBinding;
    RETENTION_DAYS?: TextBinding;
    MAX_STORAGE_GB?: TextBinding;
  };
};

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BUCKET_NAME = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

export function cloudcache<E extends Entrypoint>(options: CloudCacheOptions<E>): InstanceWorker<E> {
  const { name, entrypoint } = options;
  if (!WORKER_NAME.test(name)) {
    throw new RangeError(
      `cloudcache: name ${JSON.stringify(name)} must be 1 to 63 lowercase letters, digits and hyphens, not starting or ending with a hyphen`,
    );
  }
  const bucket = options.bucket ?? `${name}-blobs`;
  if (!BUCKET_NAME.test(bucket)) {
    throw new RangeError(
      `cloudcache: bucket ${JSON.stringify(bucket)} must be 3 to 63 lowercase letters, digits and hyphens${options.bucket === undefined ? "; pass a shorter name or an explicit bucket" : ""}`,
    );
  }
  if (options.domain !== undefined && !HOSTNAME.test(options.domain)) {
    throw new RangeError(
      `cloudcache: domain ${JSON.stringify(options.domain)} must be a hostname such as cloudcache.example.com`,
    );
  }
  const workersDev = options.workersDev ?? false;
  if (options.domain === undefined && !workersDev) {
    throw new RangeError(
      "cloudcache: set domain (a hostname on one of your zones), or set workersDev: true to serve on the public workers.dev URL",
    );
  }
  const auth: CloudCacheAuth = options.auth ?? "token";
  if (auth !== "token" && auth !== "access") {
    throw new RangeError(`cloudcache: auth must be "token" or "access", got ${JSON.stringify(auth)}`);
  }
  if (auth === "access") {
    if (options.access === undefined || !TEAM_DOMAIN.test(options.access.teamDomain)) {
      throw new RangeError(
        `cloudcache: auth "access" needs access.teamDomain, your Zero Trust team domain such as example.cloudflareaccess.com${options.access === undefined ? "" : `, got ${JSON.stringify(options.access.teamDomain)}`}`,
      );
    }
    if (!AUD_TAG.test(options.access.aud)) {
      throw new RangeError(
        `cloudcache: access.aud must be the Access application's 64-character AUD tag, got ${JSON.stringify(options.access.aud)}`,
      );
    }
  }

  if (options.retentionDays !== undefined && !(Number.isFinite(options.retentionDays) && options.retentionDays >= 1)) {
    // A shorter window would expire mounted trees between two daemon heartbeats (RFD0003).
    throw new RangeError(`cloudcache: retentionDays must be at least 1, got ${String(options.retentionDays)}`);
  }
  if (options.maxStorageGb !== undefined && !(Number.isFinite(options.maxStorageGb) && options.maxStorageGb > 0)) {
    throw new RangeError(`cloudcache: maxStorageGb must be a positive number, got ${String(options.maxStorageGb)}`);
  }

  const env: InstanceWorker<E>["env"] = {
    BUCKET: { type: "r2", name: bucket },
    // The usage ledger (RFD0003): retention, collection, and the dashboard's statistics.
    LEDGER: { type: "durable-object", worker: name, exportName: "CloudCacheLedger" },
  };
  if (options.retentionDays !== undefined) {
    env.RETENTION_DAYS = { type: "text", value: String(options.retentionDays) };
  }
  if (options.maxStorageGb !== undefined) {
    env.MAX_STORAGE_GB = { type: "text", value: String(options.maxStorageGb) };
  }
  if (auth === "token") {
    env.CLOUDCACHE_TOKEN = { type: "secret" };
  } else if (options.access !== undefined) {
    env.AUTH_MODE = { type: "text", value: "access" };
    env.ACCESS_TEAM_DOMAIN = { type: "text", value: options.access.teamDomain };
    env.ACCESS_AUD = { type: "text", value: options.access.aud };
  }

  return {
    name,
    entrypoint,
    compatibilityDate: options.compatibilityDate ?? COMPATIBILITY_DATE,
    workersDev,
    previewUrls: false,
    ...(options.domain === undefined ? {} : { domains: [options.domain] }),
    observability: options.observability ?? { enabled: true },
    exports: { CloudCacheLedger: { type: "durable-object", storage: "sqlite" } },
    env,
  };
}
