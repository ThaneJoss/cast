import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  environments: {
    client: {
      build: {
        // The receiving tablet runs Android WebView 75. Worker code targets workerd separately.
        target: "chrome75",
        rolldownOptions: {
          input: { app: "app.js" },
          output: { entryFileNames: "[name].js" },
        },
      },
    },
  },
});
