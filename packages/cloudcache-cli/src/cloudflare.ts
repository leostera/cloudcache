/**
 * Builds the Cloudflare Worker configuration for a CloudCache instance inside `cloudflare.config.ts`.
 *
 * Runs in Node when the `cf` CLI loads the config: nothing here may runtime-import
 * `cloudflare:workers`. The returned Worker config is plain data, typed so `cf`'s `defineConfig`
 * accepts it directly.
 */

import type { WorkerConfig } from "cf/config";
import { COMPATIBILITY_DATE } from "./version.js";

export { COMPATIBILITY_DATE } from "./version.js";

type Entrypoint = NonNullable<WorkerConfig["entrypoint"]>;

/**
 * How `/api/*` endpoints authenticate callers:
 * - `"token"` (default): Bearer token set via `cf workers secrets update CLOUDCACHE_TOKEN`.
 * - `"access"`: Cloudflare Access identity header (`cf-access-jwt-assertion`).
 */
export type CloudCacheAuth = "token" | "access";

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
   * Custom domain on one of your Cloudflare zones (e.g. `"cloudcache.example.com"`).
   * When set, `workersDev` defaults to `false`; when omitted, `workersDev` defaults to `true`.
   */
  domain?: string;
  /** Override whether `*.workers.dev` is enabled. */
  workersDev?: boolean;
  /**
   * Authentication mode for `/api/*`:
   * - `"token"` (default): binds `CLOUDCACHE_TOKEN` secret (set via `cf workers secrets update`).
   * - `"access"`: sets `AUTH_MODE = "access"` for deployments protected by Cloudflare Access.
   */
  auth?: CloudCacheAuth;
  /** Days a tree or Bazel action may go unused before collection expires it. Defaults to 30. */
  retentionDays?: number;
  /** Optional storage budget: least recently used roots expire first while the bucket exceeds it. */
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
  const auth: CloudCacheAuth = options.auth ?? "token";
  if (auth !== "token" && auth !== "access") {
    throw new RangeError(`cloudcache: auth must be "token" or "access", got ${JSON.stringify(auth)}`);
  }

  if (options.retentionDays !== undefined && !(Number.isFinite(options.retentionDays) && options.retentionDays >= 0)) {
    throw new RangeError(`cloudcache: retentionDays must be a non-negative number, got ${String(options.retentionDays)}`);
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
  } else {
    env.AUTH_MODE = { type: "text", value: "access" };
  }

  return {
    name,
    entrypoint,
    compatibilityDate: options.compatibilityDate ?? COMPATIBILITY_DATE,
    workersDev: options.workersDev ?? options.domain === undefined,
    previewUrls: false,
    ...(options.domain === undefined ? {} : { domains: [options.domain] }),
    observability: options.observability ?? { enabled: true },
    exports: { CloudCacheLedger: { type: "durable-object", storage: "sqlite" } },
    env,
  };
}
