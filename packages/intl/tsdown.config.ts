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
// reach the runtime's code through `/internal/*`. An entry names a public type another entry owns through that entry's
// public specifier (usually `/core`), never a relative path or `/internal/*`, and exports its own types by name (`/react`
// its `TProps`): tsdown emits a type imported relatively and not exported into a hashed chunk no export reaches, which
// a consumer's declarations that infer it cannot name (TS2883), and `/internal/*` carries no semver promise.
// test/public-surface.test.ts emits such a consumer's declarations for each public subpath.
const SELF = /^@elmeragroup\/intl\//u;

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
      ui: "src/ui.ts",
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
    // The build-time tools, for Node only. Effect and its Node platform services are bundled, so an app that imports
    // neither `/effect` nor `/ui` installs no `effect`, and their optional peer stays the app's own copy. The JS source maps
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
    // The package is `sideEffects: false`, its own subpaths included. Said here too, so the declaration bundle drops an
    // import whose names it erased instead of keeping it bare (`import "@elmeragroup/intl/internal/catalog"` in
    // `compile.d.ts`), which would load an `/internal/*` subpath into a consumer's program. The JS is the same: every
    // self import it keeps has a binding.
    treeshake: { moduleSideEffects: [{ test: SELF, external: true, sideEffects: false }] },
    deps: { neverBundle: [SELF], alwaysBundle: ["effect", /^effect\//u, /^@effect\//u] },
  },
]);
