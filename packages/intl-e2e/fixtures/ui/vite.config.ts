import { defineConfig } from "vite";

import { intl } from "@elmeragroup/intl/vite";

// The client bundle only: Node runs the server from source. The entry at a fixed name, so the server's document names it
// without a manifest; the catalogs' chunks go under assets/. `vite build` runs `elmera-intl check` first (the plugin).
export default defineConfig({
  plugins: [...intl()],
  build: {
    outDir: "dist",
    rolldownOptions: {
      input: "src/client.ts",
      output: { entryFileNames: "client.js", chunkFileNames: "assets/[name]-[hash].js" },
    },
  },
});
