import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/server/index.ts" with { type: "cf-worker" };

// Reference Worker config for `cf build` / `cf workers types` inside this package.
// User deployments are scaffolded via `npx cloudcache create <dir>`, which imports `cloudcache()`
// from `cloudcache/cloudflare`.
export default defineConfig({
  worker: {
    name: "cloudcache",
    entrypoint,
    compatibilityDate: "2026-10-13",
    workersDev: true,
    previewUrls: false,
    observability: { enabled: true },
    env: {
      BUCKET: bindings.r2({ name: "cloudcache-blobs" }),
      CLOUDCACHE_TOKEN: bindings.secret(),
    },
  },
});
