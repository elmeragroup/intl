import { defineConfig } from "tsdown";

import { intlCatalogs } from "@elmeragroup/intl/vite";

// A Node server's build, on plain Rolldown: no Vite. The package stays an import, as in an app that lists it in its
// `dependencies`, so Node loads the pass's own `/core`.
export default defineConfig({
  entry: "src/main.ts",
  plugins: [intlCatalogs()],
  dts: false,
  deps: { neverBundle: [/^@elmeragroup\/intl\//u] },
});
