import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/server/index.ts" with { type: "cf-worker" };

// Reference Worker config for `cf build` / `cf workers types` inside this package.
// User deployments are scaffolded via `npx cloudcache create <dir>`, which imports `cloudcache()`
// from `cloudcache/cloudflare`.
export default defineConfig({
  worker: {
    name: "cloudcache",
    entrypoint,
    compatibilityDate: "2026-10-13",
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true },
    exports: {
      CloudCacheLedger: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      BUCKET: bindings.r2({ name: "cloudcache-blobs" }),
      LEDGER: bindings.durableObject({ worker: "cloudcache", exportName: "CloudCacheLedger" }),
      CLOUDCACHE_TOKEN: bindings.secret(),
    },
  },
});
