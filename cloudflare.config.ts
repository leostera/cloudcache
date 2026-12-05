import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./worker/src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "cloudcache",
    entrypoint,
    compatibilityDate: "2026-10-13",
    workersDev: true,
    observability: { enabled: true },
    env: {
      BUCKET: bindings.r2({ name: "cloudcache" }),
      CLOUDCACHE_TOKEN: bindings.secret(),
    },
  },
});
