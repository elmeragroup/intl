import type { ESTree, Rule } from "@oxlint/plugins";
// The workspace's dependency direction: intl-e2e → intl, and nothing back; inside @elmeragroup/intl, its tools
// (tools/src) → its runtime (src), and nothing back.
//
// - Nothing imports @elmeragroup/intl-e2e: it is a test harness.
// - Nothing outside an app (`apps/<name>`: an example or the docs site) imports a file inside it: an app is a leaf, and
//   its code is copy for readers, not a module to share. A package cannot import one by name either: none may declare it (the manifest
//   test), so the name does not resolve.
// - The runtime's source never imports the tools: not relatively, not by a tools subpath (`@elmeragroup/intl/vite`, any
//   subpath whose source is not in src/). The runtime ships to browsers, the tools to build steps.
// - The tools' source reaches the runtime only by the package's own specifiers (`@elmeragroup/intl/internal/*`), which
//   their build keeps as imports, so the tools and the runtime share one copy of each runtime module and one `Catalog`.
// - @elmeragroup/intl/internal/* is for the package itself (its runtime, its tools, their tests): it carries no semver
//   promise.
// - The runtime's source imports no Node builtin: every runtime module is platform-neutral, and the client ones reach
//   browsers.
// - The tools' source never imports the runtime's `/effect` or `/ui` entry, for types either: each imports the optional
//   peer `effect` from the app's install, and the tools run where none may be installed. Their own `effect` is bundled,
//   and never with `effect/ui`: the tools' source imports no `effect/ui` module.
// - In the runtime's source only src/effect.ts and src/ui.ts, the `/effect` and `/ui` entries, import `effect` (or an
//   `effect/*` module): it is an optional peer, so every other entry must load without it. Only src/ui.ts imports
//   `effect/ui`, Effect's unstable UI framework, so `/effect` does not take it on. No other runtime module reaches either
//   entry (their declarations import effect), the other entry included: not relatively, not by the package's own
//   specifier, not for types alone.
// - A published package's shipped source stays inside its own tree, `src` or `tools/src` (a relative import out of it
//   would be bundled into, or break, that tree's dist), and imports a bare package only when its manifest declares it
//   as a dependency or peer, so a consumer's install has it. A type-only import may also come from a devDependency:
//   declarations are inlined, except a dependency the tools bundle, which the runtime's declarations would leave
//   unresolved in an app without it. The tools' source may also import what their build bundles (tsdown.config.ts's tools
//   config, `alwaysBundle`), which consumers never install.
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";

import { stringLiteral } from "../ast.ts";
import {
  E2E,
  isApp,
  isPublishedSource,
  packageOf,
  pathInPackage,
  RUNTIME,
  sourceTreeOf,
} from "../workspace.ts";

// The optional peer, and the runtime modules that may import it: the `/effect` entry, and the `/ui` entry, the one that
// may import `effect/ui`.
const EFFECT = "effect";
const EFFECT_UI = /^effect\/ui(?:\/|$)/u;
const EFFECT_ENTRY = "src/effect.ts";
const UI_ENTRY = "src/ui.ts";
const EFFECT_SUBPATH = `${RUNTIME}/effect`;
const UI_SUBPATH = `${RUNTIME}/ui`;
// The devDependencies the tools' build bundles into dist/tools (tsdown.config.ts, the tools config's `alwaysBundle`):
// effect and its Node platform services, which an app that never imports `/effect` does not install.
const TOOLS_BUNDLED: ReadonlySet<string> = new Set(["effect", "@effect/platform-node-shared"]);

// `@scope/name/sub` → `@scope/name`; `name/sub` → `name`.
function packageName(specifier: string): string {
  const [first = "", second = ""] = specifier.split("/");

  return first.startsWith("@") ? `${first}/${second}` : first;
}

/** Reports an import that runs against the workspace's dependency direction. */
export const importBoundaries: Rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Imports follow the dependency direction intl-e2e → intl, and tools → runtime inside intl.",
    },
    messages: {
      e2e: "Nothing imports @elmeragroup/intl-e2e: it is the private test harness, and nothing depends on it.",
      app: "`{{specifier}}` reaches into the app {{app}}: nothing outside an app imports it. Copy the code, or move what is shared into @elmeragroup/intl.",
      tools:
        "`{{specifier}}` is @elmeragroup/intl's build-time tools: the runtime's source never imports them. The runtime ships to browsers, the tools run at build time (tools/src imports the runtime, never the reverse).",
      internal:
        "`{{specifier}}` is an /internal/ subpath: it exists for @elmeragroup/intl itself (its tools reach the runtime through it) and carries no semver promise. Import a public subpath.",
      builtin:
        "`{{specifier}}` is a Node builtin: @elmeragroup/intl's runtime modules are platform-neutral and reach browsers. Keep Node code in the tools (tools/src).",
      outside:
        "`{{specifier}}` leaves this file's source tree ({{tree}}): shipped source imports only its own tree and its dependencies (a path outside would be bundled into its dist). The tools reach the runtime by `@elmeragroup/intl/internal/*`.",
      effect:
        "`{{specifier}}` is the optional peer `effect`: in @elmeragroup/intl's source only src/effect.ts and src/ui.ts (the `/effect` and `/ui` entries) import it, so every other entry loads without it. Move the Effect code there.",
      effectUi:
        "`{{specifier}}` is Effect's UI framework: in @elmeragroup/intl's source only src/ui.ts (the `/ui` entry) imports it, so `/effect` stays off an unstable module its users may not load. Move the UI code to src/ui.ts.",
      uiEntry:
        "`{{specifier}}` is the `/ui` entry, whose declarations import the optional peer `effect` and `effect/ui`: another @elmeragroup/intl module that reaches it, types included, requires them. Keep the UI code in src/ui.ts.",
      effectEntry:
        "`{{specifier}}` is the `/effect` entry, whose declarations import the optional peer `effect`: another @elmeragroup/intl module that reaches it, types included, requires the peer. Keep the Effect code in src/effect.ts.",
      toolsEffectEntry:
        "`{{specifier}}` is the runtime's `/effect` entry, which imports the optional peer `effect` from the app's install: the tools run where no `effect` may be installed. Import `effect` itself, which the tools' build bundles, and keep the runtime's Effect service out of tools/src.",
      toolsEffectUi:
        "`{{specifier}}` is Effect's UI framework: the build-time tools never import it, so their bundled `effect` takes on no UI code. Keep UI code in the runtime's src/ui.ts.",
      toolsUiEntry:
        "`{{specifier}}` is the runtime's `/ui` entry, which imports the optional peer `effect` from the app's install: the tools run where no `effect` may be installed. Keep the runtime's UI integration out of tools/src.",
      toolsBundled:
        "`{{specifier}}` is bundled into the tools' build, and only there: the runtime's source never imports it, types included (its declarations would need it installed). Keep the code that uses it in tools/src.",
      undeclared:
        "`{{specifier}}` is not a dependency or peer dependency of {{package}}: a consumer's install would not have it. Declare it, or import it with `import type` when only types are needed.",
    },
    schema: [],
  },
  create(context) {
    const found = packageOf(context.filename);

    if (found === undefined) {
      return {};
    }

    const pkg = found;

    const inRuntime = pkg.name === RUNTIME;
    const shipped = isPublishedSource(pkg, context.filename);
    const tree = sourceTreeOf(pkg, context.filename);
    const treeRoot = resolve(pkg.root, tree?.directory ?? "src");
    const path = pathInPackage(pkg, context.filename);
    const inRuntimeSource = inRuntime && tree?.tree === "runtime";
    const inToolsSource = shipped && tree?.tree === "tools";
    // Every runtime module but the two entries stays off `effect`; every one but each entry stays off that entry.
    const barredFromEffect = inRuntimeSource && path !== EFFECT_ENTRY && path !== UI_ENTRY;
    const barredFromEffectEntry = inRuntimeSource && path !== EFFECT_ENTRY;
    const barredFromUiEntry = inRuntimeSource && path !== UI_ENTRY;
    const effectEntryPath = resolve(pkg.root, EFFECT_ENTRY.replace(/\.ts$/u, ""));
    const uiEntryPath = resolve(pkg.root, UI_ENTRY.replace(/\.ts$/u, ""));
    // The package's own subpaths that are not the runtime's: no source in src/ (the tools' entries in tools/src, and
    // `/po`, the `*.po` declarations).
    const runtimeRoot = `${resolve(pkg.root, "src")}/`;
    const toolsSubpaths = new Set(
      pkg.exports
        .filter(({ sources }) => !sources.some((source) => source.startsWith(runtimeRoot)))
        .map(({ subpath }) => `${pkg.name ?? ""}${subpath.slice(1)}`)
    );

    function check(source: ESTree.StringLiteral, typeOnly: boolean): void {
      const specifier = source.value;
      const data = { specifier, package: pkg.name ?? "", tree: tree?.directory ?? "" };

      if (specifier.startsWith(".")) {
        const target = resolve(dirname(context.filename), specifier);
        const targetPackage = packageOf(join(target, "index.ts"));

        if (targetPackage !== undefined && targetPackage.root !== pkg.root && isApp(targetPackage)) {
          context.report({
            node: source,
            messageId: "app",
            data: { ...data, app: targetPackage.name ?? "" },
          });
        }

        const module = target.replace(/\.[cm]?[jt]sx?$/u, "");

        if (barredFromEffectEntry && module === effectEntryPath) {
          context.report({ node: source, messageId: "effectEntry", data });
        }

        if (barredFromUiEntry && module === uiEntryPath) {
          context.report({ node: source, messageId: "uiEntry", data });
        }

        if (shipped && !`${target}/`.startsWith(`${treeRoot}/`)) {
          context.report({ node: source, messageId: "outside", data });
        }

        return;
      }

      // An alias a config maps (`#name`): shipped code may not use one, since its dist would not resolve it.
      if (specifier.startsWith("#")) {
        if (shipped) {
          context.report({ node: source, messageId: "outside", data });
        }

        return;
      }

      const name = packageName(specifier);

      if (name === E2E) {
        context.report({ node: source, messageId: "e2e", data });
      } else if (inRuntimeSource && toolsSubpaths.has(specifier)) {
        context.report({ node: source, messageId: "tools", data });
      } else if (name === RUNTIME && specifier.startsWith(`${RUNTIME}/internal/`) && !inRuntime) {
        context.report({ node: source, messageId: "internal", data });
      }

      if (name === EFFECT && barredFromEffect) {
        context.report({ node: source, messageId: "effect", data });
      } else if (EFFECT_UI.test(specifier) && inRuntimeSource && path !== UI_ENTRY) {
        context.report({ node: source, messageId: "effectUi", data });
      }

      if (specifier === EFFECT_SUBPATH && barredFromEffectEntry) {
        context.report({ node: source, messageId: "effectEntry", data });
      }

      if (specifier === UI_SUBPATH && barredFromUiEntry) {
        context.report({ node: source, messageId: "uiEntry", data });
      }

      if (specifier === EFFECT_SUBPATH && inToolsSource) {
        context.report({ node: source, messageId: "toolsEffectEntry", data });
      }

      if (EFFECT_UI.test(specifier) && inToolsSource) {
        context.report({ node: source, messageId: "toolsEffectUi", data });
      }

      if (specifier === UI_SUBPATH && inToolsSource) {
        context.report({ node: source, messageId: "toolsUiEntry", data });
      }

      if (isBuiltin(specifier)) {
        if (inRuntimeSource) {
          context.report({ node: source, messageId: "builtin", data });
        }

        return;
      }

      if (shipped && name !== pkg.name && !pkg.installed.has(name)) {
        const bundled = TOOLS_BUNDLED.has(name);

        // The tools' bundled dependencies are theirs alone: a runtime declaration naming one would need it installed.
        if (inRuntimeSource && bundled) {
          context.report({ node: source, messageId: "toolsBundled", data });
        } else if (!(pkg.development.has(name) && (typeOnly || (inToolsSource && bundled)))) {
          context.report({ node: source, messageId: "undeclared", data });
        }
      }
    }

    return {
      ImportDeclaration: (node) => check(node.source, node.importKind === "type"),
      ExportNamedDeclaration: (node) => node.source && check(node.source, node.exportKind === "type"),
      ExportAllDeclaration: (node) => check(node.source, node.exportKind === "type"),
      ImportExpression(node) {
        const source = stringLiteral(node.source);

        if (source) {
          check(source, false);
        }
      },
      TSImportType: (node) => check(node.source, true),
    };
  },
};
