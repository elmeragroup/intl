import { createRequire } from "node:module";
import type { UserConfig } from "tsdown";
import { defineConfig } from "tsdown";

const shared: UserConfig = {
  format: ["esm"],
  tsconfig: "tsconfig.build.json",
  sourcemap: true,
  treeshake: true,
  platform: "neutral",
  target: "es2022",
  outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
};

// The package's own subpaths stay imports: react-server reaches the "use client" provider through one, and the tools
// reach the runtime through `/internal/*`, so their declarations share the runtime's `Catalog` brand.
const SELF = /^@elmeragroup\/intl\//u;

// intl-messageformat's own parser dependency (pnpm keeps it out of this package's reach), swapped for its
// parser-free build: formatting a compiled AST needs only the parser package's type guards.
const noParser = createRequire(createRequire(import.meta.url).resolve("intl-messageformat")).resolve(
  "@formatjs/icu-messageformat-parser/no-parser.js"
);

export default defineConfig([
  {
    ...shared,
    entry: {
      core: "src/core.ts",
      react: "src/react.tsx",
      "react-server": "src/react-server.tsx",
      server: "src/server.ts",
      next: "src/next.tsx",
      "next-server": "src/next-server.ts",
      start: "src/start.tsx",
      effect: "src/effect.ts",
      "internal/catalog": "src/catalog.ts",
      "internal/icu": "src/icu.ts",
      "internal/message": "src/message.ts",
      "internal/request-config": "src/request-config.ts",
      "internal/request-config-server": "src/request-config-server.ts",
    },
    dts: { sourcemap: true },
    clean: true,
    deps: { neverBundle: [SELF] },
  },
  {
    ...shared,
    // The runtime's only formatter: intl-messageformat bundled without its parser, so no runtime path can parse.
    entry: { "internal/formatter": "src/formatter.ts" },
    dts: { sourcemap: true },
    clean: false,
    deps: { alwaysBundle: ["intl-messageformat", /^@formatjs\//u] },
    alias: { "@formatjs/icu-messageformat-parser": noParser },
  },
  {
    ...shared,
    // The build-time tools, for Node only. Effect and its Node platform services are bundled, so an app that never
    // imports `/effect` installs no `effect`, and `/effect`'s optional peer stays the app's own copy. The JS source maps
    // stay, without the text of their sources: tools/test/load-graph.test.ts reads their `sources` to see what each built
    // file holds, and the bundled Effect's text would otherwise ship a second time inside them.
    entry: {
      oxlint: "tools/src/oxlint.ts",
      cli: "tools/src/cli.ts",
      vitest: "tools/src/vitest.ts",
      vite: "tools/src/vite.ts",
      next: "tools/src/next.ts",
      compile: "tools/src/compile.ts",
      "po-loader": "tools/src/po-loader.ts",
    },
    outDir: "dist/tools",
    tsconfig: "tsconfig.tools.json",
    dts: { sourcemap: true },
    clean: false,
    platform: "node",
    // The tools' Node floor: RegExp.escape and Promise.try are Node 24 built-ins.
    target: "node24.14.0",
    outputOptions: { sourcemapExcludeSources: true },
    deps: { neverBundle: [SELF], alwaysBundle: ["effect", /^effect\//u, /^@effect\//u] },
  },
]);
