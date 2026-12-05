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
    assets: { runWorkerFirst: ["/llms.txt", "/setup.md"] },
    env: {
      ASSETS: bindings.assets(),
    },
  },
}));
