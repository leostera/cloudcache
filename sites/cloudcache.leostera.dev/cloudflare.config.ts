import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

export default defineConfig(({ isPreview }) => ({
  worker: {
    name: isPreview ? "cloudcache-site-preview" : "cloudcache",
    compatibilityDate: "2026-10-13",
    entrypoint,
    domains: isPreview ? [] : ["cloudcache.leostera.dev"],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true },
    assets: { runWorkerFirst: ["/api/*", "/llms.txt"] },
    env: {
      ASSETS: bindings.assets(),
      BUCKET: bindings.r2({ name: "cloudcache-blobs" }),
      CLOUDCACHE_TOKEN: bindings.secret(),
    },
  },
}));
