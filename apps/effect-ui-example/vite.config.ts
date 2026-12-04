import { defineConfig } from "vite";

import { intl, intlCatalogs } from "@elmeragroup/intl/vite";

// The client bundle only: Node runs the server from source (src/main.ts). The entry at a fixed name, so the server's
// document names it without a manifest; the catalogs' chunks go under assets/.
//
// Two modes, as the package's own dev server and build have:
// - `vite build` (production, `pnpm build`): `intl()`, which runs `elmera-intl check` first and fails on a message
//   missing a translation or a catalog out of sync with the source.
// - development mode (`pnpm dev`, through src/dev.ts): `intlCatalogs()` alone, which compiles each `*.po` import as it
//   is (an untranslated message renders its English source). src/dev.ts runs this build into dist-dev, its own
//   directory, and only then starts the server over it, so the two agree while a message waits for its translation, as
//   a dev server and its browser do on the other hosts; its header says which watch sees which change and rebuilds.
//   Not `vite build --watch`: src/dev.ts builds the client and starts the server from the same snapshot of the app's
//   inputs.
//   `elmera-intl extract --watch` keeps the POs in step with the source.
export default defineConfig(({ mode }) => ({
  plugins: mode === "development" ? [intlCatalogs()] : [...intl()],
  build: {
    outDir: "dist",
    rolldownOptions: {
      input: "src/client.ts",
      output: { entryFileNames: "client.js", chunkFileNames: "assets/[name]-[hash].js" },
    },
  },
}));
