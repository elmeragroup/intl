import { importBoundaries } from "../src/rules/import-boundaries.ts";
import { createTester, fixture } from "./rule-tester.ts";

// Unit under test: elmera-workspace/import-boundaries. Oracle: the dependency direction intl-e2e → intl, and inside intl
// tools (tools/src) → runtime (src), the rule that nothing outside an example app (fixtures/apps/example) imports it, and
// the fixture manifest (fixtures/runtime: its runtime subpaths in src, its tools subpath `./compile` in tools/src and the
// types-only `./po`; dependencies intl-messageformat and oxc-parser, peers react and effect, dev @types/react,
// @oxlint/plugins and @effect/platform-node-shared, which the tools' build bundles), per case.
createTester().run("import-boundaries", importBoundaries, {
  valid: [
    {
      code: `import { useMemo } from "react";\nimport { IntlMessageFormat } from "intl-messageformat";\nimport { x } from "./intl";`,
      filename: fixture("runtime/src/react.tsx"),
    },
    {
      code: `import type { ReactNode } from "@types/react";\nexport type { Plugin } from "./plugin";`,
      filename: fixture("runtime/src/types.ts"),
    },
    // The runtime reaches its own subpaths by name, one whose source is types-only (the built formatter) included.
    {
      code: `import { IntlMessageFormat } from "@elmeragroup/intl/internal/formatter";`,
      filename: fixture("runtime/src/icu.ts"),
    },
    // The tools reach the runtime by the package's own specifiers, and use Node, their dependencies, and what their
    // build bundles: effect (also the runtime's optional peer) and its Node platform services.
    {
      code: `import { keyOf } from "@elmeragroup/intl/internal/message";\nimport { parseSync } from "oxc-parser";\nimport type { Rule } from "@oxlint/plugins";\nimport { readFileSync } from "node:fs";\nimport * as Effect from "effect/Effect";\nimport { NodeFileSystem } from "@effect/platform-node-shared";\nimport { x } from "./project";`,
      filename: fixture("runtime/tools/src/extract.ts"),
    },
    // The /effect entry imports the optional peer, by its root and its modules; the runtime's tests may too.
    {
      code: `import * as Effect from "effect/Effect";\nimport { Layer } from "effect";\nimport { createIntl } from "./intl";`,
      filename: fixture("runtime/src/effect.ts"),
    },
    {
      code: `import * as ManagedRuntime from "effect/ManagedRuntime";\nimport { CurrentIntl } from "@elmeragroup/intl/effect";`,
      filename: fixture("runtime/test/effect.test.ts"),
    },
    // The /ui entry imports the optional peer and Effect's UI framework, and the runtime's own modules; the runtime's
    // tests may import it.
    {
      code: `import * as Schema from "effect/Schema";\nimport { Component } from "effect/ui";\nimport type { Html } from "effect/ui/html";\nimport { createIntl } from "./intl";`,
      filename: fixture("runtime/src/ui.ts"),
    },
    {
      code: `import { Scene } from "effect/ui/testing";\nimport { IntlKey } from "@elmeragroup/intl/ui";`,
      filename: fixture("runtime/test/ui.test.ts"),
    },
    // A module named like the entry elsewhere in src is not it.
    { code: `import { x } from "./effect";`, filename: fixture("runtime/src/start/index.ts") },
    { code: `import { x } from "./ui";`, filename: fixture("runtime/src/start/index.ts") },
    // The tools' tests are not shipped: they may import Effect's UI framework.
    {
      code: `import * as Component from "effect/ui/Component";`,
      filename: fixture("runtime/tools/test/extract-ui.test.ts"),
    },
    // The runtime's tests compile their catalogs with the tools' source; the tools' tests read the runtime's corpus.
    {
      code: `import { compileCatalog } from "../tools/src/compile.ts";\nimport { describe } from "vitest";\nimport { join } from "node:path";`,
      filename: fixture("runtime/test/runtime.test.ts"),
    },
    {
      code: `import { fixtures } from "../../test/fixtures.tsx";\nimport { compileCatalog } from "@elmeragroup/intl/compile";`,
      filename: fixture("runtime/tools/test/extract.test.ts"),
    },
    {
      code: `import { T } from "@elmeragroup/intl/react";\nimport { withIntl } from "@elmeragroup/intl/next/plugin";`,
      filename: fixture("app/src/page.tsx"),
    },
    // An example app imports its own files, at any depth.
    {
      code: `import { formats } from "../intl/formats";\nimport { LocaleSwitcher } from "../../components/locale-switcher";`,
      filename: fixture("apps/example/app/api/route.ts"),
    },
  ],
  invalid: [
    // Nothing outside an example app reaches into it, by a relative path from any other package.
    {
      code: `import { formats } from "../../apps/example/intl/formats";`,
      filename: fixture("app/src/page.tsx"),
      errors: [
        {
          messageId: "app",
          data: { specifier: "../../apps/example/intl/formats", app: "@elmeragroup/example" },
        },
      ],
    },
    {
      code: `export type { Locale } from "../../../../apps/example/intl/locale.ts";`,
      filename: fixture("runtime/tools/test/vite/plugin.test.ts"),
      errors: [{ messageId: "app" }],
    },
    {
      code: `import { T } from "@elmeragroup/intl-e2e/fixtures";`,
      filename: fixture("app/src/page.tsx"),
      errors: [{ messageId: "e2e" }],
    },
    // The runtime's source never reaches the tools: by a tools subpath, the types-only one included, or relatively.
    {
      code: `import { compileCatalog } from "@elmeragroup/intl/compile";`,
      filename: fixture("runtime/src/a.ts"),
      errors: [{ messageId: "tools", data: { specifier: "@elmeragroup/intl/compile" } }],
    },
    {
      code: `import type {} from "@elmeragroup/intl/po";`,
      filename: fixture("runtime/src/a.ts"),
      errors: [{ messageId: "tools" }],
    },
    {
      code: `import { keyOf } from "@elmeragroup/intl/internal/message";`,
      filename: fixture("app/src/page.tsx"),
      errors: [{ messageId: "internal", data: { specifier: "@elmeragroup/intl/internal/message" } }],
    },
    {
      code: `import { readFileSync } from "node:fs";`,
      filename: fixture("runtime/src/catalog.ts"),
      errors: [{ messageId: "builtin", data: { specifier: "node:fs" } }],
    },
    {
      code: `import process from "process";`,
      filename: fixture("runtime/src/env.ts"),
      errors: [{ messageId: "builtin" }],
    },
    // The runtime's source never reaches into the package's own tools tree relatively either: it is inside the package,
    // but outside the runtime's tree.
    {
      code: `import { compileCatalog } from "../tools/src/compile";`,
      filename: fixture("runtime/src/a.ts"),
      errors: [{ messageId: "outside", data: { specifier: "../tools/src/compile", tree: "src" } }],
    },
    {
      code: `import { corpus } from "#corpus";`,
      filename: fixture("runtime/tools/src/a.ts"),
      errors: [{ messageId: "outside" }],
    },
    // The tools reach the runtime only by the package's own specifiers: a relative path would bundle a second copy.
    {
      code: `import { keyOf } from "../../src/message.ts";`,
      filename: fixture("runtime/tools/src/extract.ts"),
      errors: [{ messageId: "outside", data: { specifier: "../../src/message.ts", tree: "tools/src" } }],
    },
    // The tools never reach the runtime's `/effect` entry, whose `effect` is the app's optional peer, not the tools'
    // bundled copy: by value or for types alone.
    {
      code: `import { CurrentIntl } from "@elmeragroup/intl/effect";`,
      filename: fixture("runtime/tools/src/vitest.ts"),
      errors: [{ messageId: "toolsEffectEntry", data: { specifier: "@elmeragroup/intl/effect" } }],
    },
    {
      code: `import type { CurrentIntl } from "@elmeragroup/intl/effect";`,
      filename: fixture("runtime/tools/src/vitest.ts"),
      errors: [{ messageId: "toolsEffectEntry" }],
    },
    // Nor Effect's UI framework, by the barrel, a module under it, or types alone.
    {
      code: `import * as Component from "effect/ui/Component";`,
      filename: fixture("runtime/tools/src/extract.ts"),
      errors: [{ messageId: "toolsEffectUi", data: { specifier: "effect/ui/Component" } }],
    },
    {
      code: `import type { Html } from "effect/ui/html";`,
      filename: fixture("runtime/tools/src/vite.ts"),
      errors: [{ messageId: "toolsEffectUi", data: { specifier: "effect/ui/html" } }],
    },
    {
      code: `import { Component } from "effect/ui";`,
      filename: fixture("runtime/tools/src/cli.ts"),
      errors: [{ messageId: "toolsEffectUi", data: { specifier: "effect/ui" } }],
    },
    // Nor the runtime's `/ui` entry, by value or for types alone.
    {
      code: `import { IntlKey } from "@elmeragroup/intl/ui";`,
      filename: fixture("runtime/tools/src/extract.ts"),
      errors: [{ messageId: "toolsUiEntry", data: { specifier: "@elmeragroup/intl/ui" } }],
    },
    {
      code: `import type { IntlKey } from "@elmeragroup/intl/ui";`,
      filename: fixture("runtime/tools/src/extract.ts"),
      errors: [{ messageId: "toolsUiEntry" }],
    },
    // Nor for types alone: the runtime's declarations would import it, and an app without it fails to type-check.
    {
      code: `import type { NodeFileSystem } from "@effect/platform-node-shared";`,
      filename: fixture("runtime/src/core.ts"),
      errors: [
        {
          messageId: "toolsBundled",
          data: { specifier: "@effect/platform-node-shared", package: "@elmeragroup/intl" },
        },
      ],
    },
    // A bundled devDependency is the tools' only: the runtime's source would leave it out of a consumer's install.
    {
      code: `import { NodeFileSystem } from "@effect/platform-node-shared";`,
      filename: fixture("runtime/src/a.ts"),
      errors: [{ messageId: "toolsBundled" }],
    },
    // Nor may another runtime module reach the /effect entry, whose declarations import effect: relatively, by the
    // package's own specifier, or for its types alone.
    {
      code: `export type { CurrentIntl } from "./effect";`,
      filename: fixture("runtime/src/core.ts"),
      errors: [{ messageId: "effectEntry", data: { specifier: "./effect" } }],
    },
    {
      code: `import { CurrentIntl } from "../effect.ts";`,
      filename: fixture("runtime/src/next/server.ts"),
      errors: [{ messageId: "effectEntry", data: { specifier: "../effect.ts" } }],
    },
    {
      code: `import type { CurrentIntl } from "@elmeragroup/intl/effect";`,
      filename: fixture("runtime/src/server.ts"),
      errors: [{ messageId: "effectEntry", data: { specifier: "@elmeragroup/intl/effect" } }],
    },
    // Nor another runtime module the /ui entry, the /effect entry included: relatively, by the package's own specifier,
    // or for its types alone. And the /ui entry stays off the /effect entry.
    {
      code: `import { intlOf } from "./ui";`,
      filename: fixture("runtime/src/core.ts"),
      errors: [{ messageId: "uiEntry", data: { specifier: "./ui" } }],
    },
    {
      code: `import type { IntlKey } from "../ui.ts";`,
      filename: fixture("runtime/src/next/server.ts"),
      errors: [{ messageId: "uiEntry", data: { specifier: "../ui.ts" } }],
    },
    {
      code: `import type { IntlKey } from "@elmeragroup/intl/ui";`,
      filename: fixture("runtime/src/effect.ts"),
      errors: [{ messageId: "uiEntry", data: { specifier: "@elmeragroup/intl/ui" } }],
    },
    {
      code: `import { CurrentIntl } from "./effect";`,
      filename: fixture("runtime/src/ui.ts"),
      errors: [{ messageId: "effectEntry", data: { specifier: "./effect" } }],
    },
    // Only the /ui entry imports Effect's UI framework: not the /effect entry, by the barrel or a module under it.
    {
      code: `import { Component } from "effect/ui";`,
      filename: fixture("runtime/src/effect.ts"),
      errors: [{ messageId: "effectUi", data: { specifier: "effect/ui" } }],
    },
    {
      code: `import type { Html } from "effect/ui/html";`,
      filename: fixture("runtime/src/effect.ts"),
      errors: [{ messageId: "effectUi", data: { specifier: "effect/ui/html" } }],
    },
    // Another runtime module importing it is off the optional peer altogether.
    {
      code: `import { Component } from "effect/ui";`,
      filename: fixture("runtime/src/react.tsx"),
      errors: [{ messageId: "effect", data: { specifier: "effect/ui" } }],
    },
    // Any other runtime module would make the optional peer required: by a module path, the root, or types alone.
    {
      code: `import * as Effect from "effect/Effect";`,
      filename: fixture("runtime/src/server.ts"),
      errors: [{ messageId: "effect", data: { specifier: "effect/Effect" } }],
    },
    {
      code: `import type { Effect } from "effect";`,
      filename: fixture("runtime/src/effect/helpers.ts"),
      errors: [{ messageId: "effect", data: { specifier: "effect" } }],
    },
    {
      code: `import { createRoot } from "react-dom/client";`,
      filename: fixture("runtime/src/a.tsx"),
      errors: [
        { messageId: "undeclared", data: { specifier: "react-dom/client", package: "@elmeragroup/intl" } },
      ],
    },
    // A devDependency serves types only: a value import would be missing from a consumer's install.
    {
      code: `import { definePlugin } from "@oxlint/plugins";`,
      filename: fixture("runtime/tools/src/oxlint.ts"),
      errors: [{ messageId: "undeclared" }],
    },
    {
      code: `export async function f() { return import("vite"); }`,
      filename: fixture("runtime/tools/src/vite.ts"),
      errors: [{ messageId: "undeclared" }],
    },
  ],
});
