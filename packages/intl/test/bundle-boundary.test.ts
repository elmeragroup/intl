import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseSync, Visitor } from "oxc-parser";
import type { RolldownOutput } from "rolldown";
import { rolldown } from "rolldown";
import { expect, it } from "vitest";

import manifest from "../package.json" with { type: "json" };

const SELF = `${manifest.name}/`;
const EFFECT = /^effect(?:\/|$)/u;
const EFFECT_UI = /^effect\/ui(?:\/|$)/u;

// The tools' own dependencies, which no runtime entry may reach: the extractor's parser and transform, the source map
// reader, every `@effect/*` package (Effect's Node platform among them; no runtime module needs one, and a consumer
// installs none), and Node's built-ins, with or without `node:` (every `node:` id counts, since `isBuiltin` reports an
// experimental one such as `node:stream/iter` only under its flag). `effect` itself is the tools' (bundled) and the
// optional peer of `/effect` and `/ui` only.
const TOOLS_DEPENDENCIES = [/^oxc-/u, /^@oxc-/u, /^@jridgewell\//u, /^@effect\//u];
const isToolsDependency = (id: string): boolean =>
  id.startsWith("node:") || isBuiltin(id) || TOOLS_DEPENDENCIES.some((pattern) => pattern.test(id));
// The ICU parser's packages: the runtime evaluates compiled catalogs directly without intl-messageformat or @formatjs,
// so no runtime entry imports or inlines either.
const ICU_PARSER = /^(?:intl-messageformat|@formatjs\/)/u;

// The export map, partitioned by hand: the runtime's subpaths (public and internal), which reach apps' bundles and
// browsers; the build-time tools', which run in Node (dist/tools); and the one that ships only declarations.
const RUNTIME_SUBPATHS = [
  "./core",
  "./react",
  "./server",
  "./next",
  "./next/server",
  "./start",
  "./effect",
  "./ui",
  "./internal/catalog",
  "./internal/icu",
  "./internal/message",
  "./internal/request-config",
  "./internal/request-module",
  "./internal/react-client",
];
const TOOLS_SUBPATHS = ["./vite", "./next/plugin", "./compile", "./oxlint", "./vitest"];
const TYPE_ONLY_SUBPATHS = ["./po"];

// Every package but this one's own subpaths stays external.
const isExternal = (id: string): boolean =>
  !id.startsWith(".") && !id.startsWith("/") && !id.startsWith(SELF);

// The external imports of a bundle's chunks, by specifier: every import that names no chunk of its own.
function externalImports(output: RolldownOutput["output"]): ReadonlyArray<string> {
  const chunkFiles = new Set(output.map((file) => file.fileName));

  return output.flatMap((file) =>
    file.type === "chunk" ? [...file.imports, ...file.dynamicImports].filter((id) => !chunkFiles.has(id)) : []
  );
}

// Unit under test: the export map's subpaths. Oracle: the partition above, stated by hand, so a subpath added to the map
// is placed in one part on purpose before the checks below cover it (the manifest test holds each subpath's targets to
// one tree, and /po's to declarations).
it("partitions the export map into runtime, tools and type-only subpaths", () => {
  const partition = [...RUNTIME_SUBPATHS, ...TOOLS_SUBPATHS, ...TYPE_ONLY_SUBPATHS];

  expect(new Set(partition).size).toBe(partition.length);
  expect(partition.toSorted()).toEqual(Object.keys(manifest.exports).toSorted());
});

it("keeps parsers, PO and Node built-ins out of the browser bundle of /react", async () => {
  const bundle = await rolldown({
    input: fileURLToPath(new URL("../src/react.tsx", import.meta.url)),
    platform: "browser",
    // The runtime's own specifiers resolve to source through its tsconfig paths, so their graph is bundled too.
    tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
    external: isExternal,
  });
  const { output } = await bundle.generate({ format: "esm" });
  await bundle.close();
  const packages = externalImports(output);

  expect(packages).toContain("react");
  expect(packages.filter((id) => isToolsDependency(id) || EFFECT.test(id))).toEqual([]);
});

// ErrorKind names only the parser's own module contains; the parser-free runtime has none of them.
const PARSER_ERROR_CODES = ["EXPECT_ARGUMENT_CLOSING_BRACE", "MALFORMED_ARGUMENT", "UNCLOSED_TAG"];
// The peers an app provides; everything else a built entry reaches is bundled, as an app's bundler would.
const PEERS = /^(?:react|react-dom|next|@tanstack\/react-router|effect)(?:\/|$)/u;

async function bundledCode(entry: string): Promise<string> {
  const bundle = await rolldown({ input: entry, platform: "browser", logLevel: "silent", external: PEERS });
  const { output } = await bundle.generate({ format: "esm" });
  await bundle.close();

  return output.map((file) => (file.type === "chunk" ? file.code : "")).join("\n");
}

// Unit under test: the built browser entries with everything they import (their own subpaths), as an app bundles them:
// the runtime evaluates compiled catalogs directly, so no parser may reach a browser. Control: the tools' ICU parser
// module, bundled the same way, carries the parser's error codes.
it.each([
  ["tools/src/icu-parse.ts", PARSER_ERROR_CODES],
  ["dist/react.js", []],
  ["dist/core.js", []],
  ["dist/start.js", []],
  ["dist/effect.js", []],
  ["dist/ui.js", []],
] as const)("bundles %s with parser error codes %j", async (entry, expected) => {
  const code = await bundledCode(fileURLToPath(new URL(`../${entry}`, import.meta.url)));
  expect(PARSER_ERROR_CODES.filter((codeName) => code.includes(codeName))).toEqual(expected);
});

// The consumer condition sets a subpath's graph resolves under, as a bundler hands them to its resolver: a
// server-component layer (Next's RSC layer: server components, server actions, route handlers) adds `react-server`;
// client and SSR code do not. Neither lists `elmera-source`, so every self-specifier resolves to the built package.
const CONDITIONS = {
  default: ["import", "default"],
  "react-server": ["react-server", "import", "default"],
} as const;
type Condition = keyof typeof CONDITIONS;
const CONDITION_KEYS: ReadonlyArray<Condition> = ["default", "react-server"];

const PACKAGE_URL = new URL("..", import.meta.url);
const PACKAGE_DIR = fileURLToPath(PACKAGE_URL);
const RUNTIME_DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const TOOLS_DIST = fileURLToPath(new URL("../dist/tools/", import.meta.url));
// Each runtime subpath under each consumer condition set.
const CASES = RUNTIME_SUBPATHS.flatMap((subpath) =>
  CONDITION_KEYS.map((condition) => [subpath, condition] as const)
);

// What a subpath reaches under a condition set, bundled from the package directory by its specifier as a consumer's
// bundler resolves it: Rolldown's own resolver walks the export map (whose order decides the branch a condition set
// takes), every self-specifier is followed into the built module it resolves to, and every other package stays
// external.
async function reach(subpath: string, condition: Condition) {
  const specifiers = new Set<string>();
  const bundle = await rolldown({
    input: `${SELF}${subpath.slice("./".length)}`,
    cwd: PACKAGE_DIR,
    platform: "neutral",
    logLevel: "silent",
    // The export map, not the tsconfig paths that map the runtime's specifiers to source.
    tsconfig: false,
    resolve: { conditionNames: [...CONDITIONS[condition]] },
    // Every import counts, used or not: Node loads a module's imports whether or not a bundler would drop them.
    treeshake: false,
    external: isExternal,
    plugins: [
      {
        name: "self-specifiers",
        // Records each self-specifier a module imports; the entry, which no module imports, is not one.
        resolveId(source, importer) {
          if (importer !== undefined && source.startsWith(SELF)) {
            specifiers.add(source);
          }

          return null;
        },
      },
    ],
  });
  const { output } = await bundle.generate({ format: "esm" });
  await bundle.close();

  return {
    entry: output.flatMap((file) =>
      file.type === "chunk" && file.isEntry && file.facadeModuleId !== null ? [file.facadeModuleId] : []
    )[0],
    // Every module this subpath's graph loads code from, by path: a runtime module that reached a tools build would show
    // up here.
    modules: new Set(output.flatMap((file) => (file.type === "chunk" ? file.moduleIds : []))),
    external: new Set(externalImports(output)),
    // The emitted chunks, as an app's bundler would take them in: a parser inlined into a built module shows up in their
    // code, where no import names it.
    chunks: output.flatMap((file) =>
      file.type === "chunk" ? [{ fileName: file.fileName, code: file.code }] : []
    ),
    specifiers,
  };
}

const REACH = new Map(
  await Promise.all(
    CASES.map(
      async ([subpath, condition]) => [`${subpath} ${condition}`, await reach(subpath, condition)] as const
    )
  )
);

function reachOf(subpath: string, condition: Condition) {
  const reached = REACH.get(`${subpath} ${condition}`);

  if (reached === undefined) {
    throw new Error(`${subpath} under ${condition} was not bundled`);
  }

  return reached;
}

// An export map entry: a target path, or conditions mapping to further entries.
type ExportTarget = string | { readonly [condition: string]: ExportTarget };

// Every path an export entry can load code from, at any depth, whatever condition selects it: all but the branches under
// `types` (declarations) and the workspace's `elmera-source`, which no consumer enables.
function runnableTargets(target: ExportTarget): ReadonlyArray<string> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the export map is package.json's JSON: only the representation tells a target path from nested conditions, as the manifest test's conditionsOf reads it.
  if (typeof target === "string") {
    return [fileURLToPath(new URL(target, PACKAGE_URL))];
  }

  return Object.entries(target).flatMap(([condition, value]) =>
    condition === "types" || condition === "elmera-source" ? [] : runnableTargets(value)
  );
}

// The conditions the walks resolve with: the sets CONDITION_KEYS walks, and no other.
const WALKED_CONDITIONS: ReadonlySet<string> = new Set(CONDITION_KEYS.flatMap((key) => CONDITIONS[key]));

// Each branch of an export entry, at any depth outside `types` and `elmera-source`, that some consumer may select though
// no walk does, by its condition path: a condition the walks do not resolve with (a bundler's `browser`, Node's
// `require`), and a `default` beside an `import` that names another target than it, which `require()` loads while
// every walk takes the `import`.
function unwalkedConditions(target: ExportTarget, path: ReadonlyArray<string> = []): ReadonlyArray<string> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the export map is package.json's JSON: only the representation tells a target path from nested conditions, as the manifest test's conditionsOf reads it.
  if (typeof target === "string") {
    return [];
  }

  const branches = Object.entries(target).filter(
    ([condition]) => condition !== "types" && condition !== "elmera-source"
  );
  const unwalked = branches
    .filter(([condition]) => !WALKED_CONDITIONS.has(condition))
    .map(([condition]) => [...path, condition].join("."));
  const divergentDefault =
    "import" in target && "default" in target && !isDeepStrictEqual(target.import, target.default)
      ? [[...path, "default"].join(".")]
      : [];

  return [
    ...unwalked,
    ...divergentDefault,
    ...branches.flatMap(([condition, value]) => unwalkedConditions(value, [...path, condition])),
  ];
}

// Unit under test: the targets and conditions each runtime export maps to. Oracle: the modules the walks above resolved
// its specifier to, and the condition sets they resolved with. A target no walk reaches loads code the checks below
// never see, whichever condition selects it (a `react-server` or `default` that an `import` before it shadows from the
// walks); a condition no walk resolves with, or a `default` that differs from the `import` beside it, sends some
// consumer to a module no walk took for it, even when another walk visited that module. Each fails here, naming its
// export and path or condition, until a walk covers it.
it("walks every target and condition a runtime export maps to", () => {
  const exportsOf = (subpath: string): ExportTarget =>
    Object.entries(manifest.exports).find(([name]) => name === subpath)?.[1] ?? {};

  expect({
    targets: RUNTIME_SUBPATHS.flatMap((subpath) => {
      const walked = new Set(CONDITION_KEYS.map((condition) => reachOf(subpath, condition).entry));

      return [...new Set(runnableTargets(exportsOf(subpath)))]
        .filter((path) => !walked.has(path))
        .map((path) => `${subpath} ${relative(PACKAGE_DIR, path)}`);
    }),
    conditions: RUNTIME_SUBPATHS.flatMap((subpath) =>
      unwalkedConditions(exportsOf(subpath)).map((condition) => `${subpath} ${condition}`)
    ),
  }).toEqual({ targets: [], conditions: [] });
});

const REQUEST_CONFIG = `${SELF}internal/request-config`;
const REQUEST_MODULE = `${SELF}internal/request-module`;

// The subpaths, by condition, that may reach each server-only module; every other must not. `effect` is the optional
// peer of `/effect` and `/ui` alone, so an app that imports neither never needs it installed; each entry is reached by
// its own subpath only, and `effect/ui`, Effect's unstable UI framework, by `/ui` only. The request config is read
// by `/server` and the server `/react`. The request module, which the host aliases to the app's request module (holding
// the app's adapter), and the react-server request config that imports it are reached under `react-server` only:
// client and SSR code that reached them would bundle the app's adapter, and `next/headers` with it. `next/headers`
// throws outside a request scope and belongs to `/next/server` alone.
const ALLOWED = {
  effect: new Set(["./effect default", "./effect react-server", "./ui default", "./ui react-server"]),
  effectEntry: new Set(["./effect default", "./effect react-server"]),
  ui: new Set(["./ui default", "./ui react-server"]),
  requestConfig: new Set(["./server default", "./server react-server", "./react react-server"]),
  requestModule: new Set([
    "./server react-server",
    "./react react-server",
    "./internal/request-config react-server",
  ]),
  nextHeaders: new Set(["./next/server default", "./next/server react-server"]),
};

// The modules ALLOWED names by what their specifiers resolve to, never by a file name: the `/effect` and `/ui` entries,
// and the request config that `react-server` resolves `internal/request-config` to.
const EFFECT_ENTRY = reachOf("./effect", "default").entry;
const UI_ENTRY = reachOf("./ui", "default").entry;
const REQUEST_CONFIG_SERVER = reachOf("./internal/request-config", "react-server").entry;

// Control: the condition sets take effect. Under `react-server` the request config resolves to a module of its own,
// which the default set never resolves to; were they one, the table below could not tell the layers apart.
it("resolves the request config to its own module under react-server", () => {
  const client = reachOf("./internal/request-config", "default").entry;

  expect([REQUEST_CONFIG_SERVER, client]).toEqual([expect.any(String), expect.any(String)]);
  expect(REQUEST_CONFIG_SERVER).not.toBe(client);
});

// Unit under test: each subpath's import graph under each consumer condition set, as Rolldown's resolver follows it
// through the export map and the package's own specifiers, for every runtime subpath (the partition test places new ones).
// Oracle: the server-only contracts above, as ALLOWED states them by hand per subpath and condition; the allowed cases
// are the positive controls, so a walk that stopped seeing a module, or stopped following a condition, would fail them.
it.each(CASES)(
  "%s under %s reaches effect, effect/ui, the request config and module, and next/headers only where allowed",
  (subpath, condition) => {
    const { modules, external, specifiers } = reachOf(subpath, condition);
    const allowed = (contract: ReadonlySet<string>) => contract.has(`${subpath} ${condition}`);

    expect({
      effect: [...external].some((id) => EFFECT.test(id)),
      effectEntry: EFFECT_ENTRY !== undefined && modules.has(EFFECT_ENTRY),
      effectUi: [...external].some((id) => EFFECT_UI.test(id)),
      uiEntry: UI_ENTRY !== undefined && modules.has(UI_ENTRY),
      requestConfig: specifiers.has(REQUEST_CONFIG),
      requestModule: specifiers.has(REQUEST_MODULE),
      requestConfigServer: REQUEST_CONFIG_SERVER !== undefined && modules.has(REQUEST_CONFIG_SERVER),
      nextHeaders: external.has("next/headers"),
    }).toEqual({
      effect: allowed(ALLOWED.effect),
      effectEntry: allowed(ALLOWED.effectEntry),
      effectUi: allowed(ALLOWED.ui),
      uiEntry: allowed(ALLOWED.ui),
      requestConfig: allowed(ALLOWED.requestConfig),
      requestModule: allowed(ALLOWED.requestModule),
      requestConfigServer: allowed(ALLOWED.requestModule),
      nextHeaders: allowed(ALLOWED.nextHeaders),
    });
  }
);

// Control: the walk sees a tools build and the tools' dependencies where they are, so an empty list below means none was
// reached, not that the walk cannot see them.
it("sees dist/tools and the tools' dependencies in the graph of /vite", async () => {
  const { modules, external } = await reach("./vite", "default");

  expect([...modules].some((file) => file.startsWith(TOOLS_DIST))).toBe(true);
  expect([...external].some((id) => isToolsDependency(id))).toBe(true);
});

// The CommonJS requires a chunk calls, by callee: `require`, bare or as the bundler's `__require` shim, optional calls
// included, as its parsed code calls them (comments and strings name none). The runtime is ESM-only, and a built-in
// loaded this way leaves no import for the checks above to see (tsdown rewrites `require("fs")` to `__require("fs")`).
function commonJsRequires(fileName: string, code: string): ReadonlyArray<string> {
  const calls: Array<string> = [];

  new Visitor({
    CallExpression(call) {
      if (
        call.callee.type === "Identifier" &&
        (call.callee.name === "require" || call.callee.name === "__require")
      ) {
        calls.push(`${fileName} ${call.callee.name}`);
      }
    },
  }).visit(parseSync(fileName, code).program);

  return calls;
}

const SOURCE_MAPPING_URL = /\/\/# sourceMappingURL=(\S+)\s*$/u;
// The package a path inside node_modules belongs to: the last `node_modules/` segment's scoped or bare name.
const NODE_MODULES_PACKAGE = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//u;

// Forwarding only: imports and re-exports, no statement that runs code of its own (a built module that only re-exports
// another specifier, which tsdown emits without a source map).
function forwardsOnly(file: string, code: string): boolean {
  return parseSync(file, code).program.body.every(
    (statement) =>
      statement.type === "ImportDeclaration" ||
      statement.type === "ExportAllDeclaration" ||
      (statement.type === "ExportNamedDeclaration" && statement.declaration === null)
  );
}

// The packages a built module bundles, by name, from the `sources` of the source map it declares: a dependency inlined
// into a built module leaves no import behind, only its sources in the map. A module declaring none must only forward.
function bundledPackages(file: string): ReadonlyArray<string> {
  const code = readFileSync(file, "utf8");
  const declared = SOURCE_MAPPING_URL.exec(code)?.[1];

  if (declared === undefined) {
    if (!forwardsOnly(file, code)) {
      throw new Error(`${file} runs code but declares no source map, so what it bundles cannot be checked`);
    }

    return [];
  }

  const mapUrl = new URL(declared, pathToFileURL(file));
  // SAFETY: a source map's `sources` are paths or URLs relative to the map.
  const { sources } = JSON.parse(readFileSync(mapUrl, "utf8")) as { readonly sources: ReadonlyArray<string> };

  return sources.flatMap((source) => NODE_MODULES_PACKAGE.exec(new URL(source, mapUrl).pathname)?.[1] ?? []);
}

// Control: the map reading sees a bundled package where one is: the tools' build bundles effect.
it("reads effect from the built tools' source maps", async () => {
  const { modules } = await reach("./vite", "default");
  const packages = [...modules]
    .filter((file) => file.startsWith(TOOLS_DIST))
    .flatMap((file) => bundledPackages(file));

  expect(packages).toContain("effect");
});

// Each tools dependency (every `@effect/*` package among them), `effect` outside `/effect`, or any intl-messageformat /
// @formatjs package a reached runtime module bundles, by its file.
function inlined(modules: ReadonlySet<string>): ReadonlyArray<string> {
  return [...modules]
    .filter((file) => file.startsWith(RUNTIME_DIST) && !file.startsWith(TOOLS_DIST))
    .flatMap((file) =>
      bundledPackages(file)
        .filter(
          (name) =>
            TOOLS_DEPENDENCIES.some((pattern) => pattern.test(name)) ||
            (EFFECT.test(name) && file !== EFFECT_ENTRY) ||
            ICU_PARSER.test(name)
        )
        .map((name) => `${relative(RUNTIME_DIST, file)} ${name}`)
    );
}

// Unit under test: each runtime subpath's import graph under each consumer condition set, as above, the code it emits
// and the sources its built modules' maps name. Oracle: the tools and intl-messageformat / @formatjs stay out of what
// reaches apps' bundles and browsers: no module of dist/tools, none of the tools' own dependencies (oxc, the source map
// reader, `@effect/*`, Node's built-ins) imported or inlined, no `effect` inlined outside `/effect`, zero
// intl-messageformat or `@formatjs/*` packages imported or inlined in any runtime subpath, none of the parser's error
// codes in the emitted code, and no CommonJS require, which loads a module no import names.
it.each(CASES)("%s under %s reaches no tools build, tools dependency or ICU parser", (subpath, condition) => {
  const { modules, external, chunks } = reachOf(subpath, condition);
  const code = chunks.map((chunk) => chunk.code).join("\n");

  expect({
    tools: [...modules].filter((file) => file.startsWith(TOOLS_DIST)),
    dependencies: [...external].filter((id) => isToolsDependency(id)),
    inlined: inlined(modules),
    parser: [...external].filter((id) => ICU_PARSER.test(id)),
    parserCode: PARSER_ERROR_CODES.filter((codeName) => code.includes(codeName)),
    require: chunks.flatMap((chunk) => commonJsRequires(chunk.fileName, chunk.code)),
  }).toEqual({ tools: [], dependencies: [], inlined: [], parser: [], parserCode: [], require: [] });
});
