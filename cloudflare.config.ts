import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "cast",
    entrypoint: "./src/server/index.js",
    compatibilityDate: "2026-11-30",
    workersDev: false,
    previewUrls: false,
    domains: ["cast.thanejoss.com"],
    observability: { enabled: true, traces: { enabled: true } },
    assets: { runWorkerFirst: ["/api/*"] },
    env: {
      SFU_APP_ID: bindings.secret(),
      SFU_APP_SECRET: bindings.secret(),
      TURN_KEY_ID: bindings.secret(),
      TURN_KEY_SECRET: bindings.secret(),
      ASSETS: bindings.assets(),
      ROOMS: bindings.durableObject({ worker: "cast", exportName: "Room" }),
      DIRECTORY: bindings.durableObject({ worker: "cast", exportName: "Directory" })
    },
    exports: {
      Room: exports.durableObject({ storage: "sqlite" }),
      Directory: exports.durableObject({ storage: "sqlite" })
    }
  }
});
