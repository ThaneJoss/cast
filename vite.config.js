import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import browserBuild from "#browser/build.json" with { type: "json" };

export default defineConfig({
  plugins: [cloudflare()],
  environments: {
    client: {
      build: {
        target: browserBuild.target,
        rolldownOptions: {
          input: { app: "app.js" },
          output: { entryFileNames: "[name].js" },
        },
      },
    },
  },
});
