import { fileURLToPath } from "node:url";
import type { RolldownOutput } from "rolldown";
import { rolldown } from "rolldown";
import { expect, it } from "vitest";

import manifest from "../package.json" with { type: "json" };

const SELF = `${manifest.name}/`;
const EFFECT = /^effect(?:\/|$)/u;

// The tools' own dependencies, which no runtime entry may reach: the extractor's parser and transform, the source map
// reader, and Node's built-ins. `effect` is the tools' (bundled) and the optional peer of `/effect` only.
const TOOLS_DEPENDENCIES = [/^oxc-/u, /^@oxc-/u, /^@jridgewell\//u, /^node:/u];
const PARSE_TIME = [...TOOLS_DEPENDENCIES, EFFECT];
// The ICU parser's packages: the runtime's only formatter bundles intl-messageformat without its parser, so no runtime
// entry imports either.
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
  "./internal/formatter",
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
// is placed in one part on purpose before the checks below cover it.
it("partitions the export map into runtime, tools and type-only subpaths", () => {
  const partition = [...RUNTIME_SUBPATHS, ...TOOLS_SUBPATHS, ...TYPE_ONLY_SUBPATHS];

  expect(new Set(partition).size).toBe(partition.length);
  expect(partition.toSorted()).toEqual(Object.keys(manifest.exports).toSorted());
});

type ExportTarget = string | { readonly [condition: string]: ExportTarget };

// Every target a subpath resolves to under a consumer's conditions, with its condition path (`react-server.import`),
// nested conditions included; the workspace's `elmera-source` branch is skipped, since no consumer enables it.
function consumerTargets(
  target: ExportTarget,
  path = ""
): ReadonlyArray<{ condition: string; file: string }> {
  if (typeof target === "string") {
    return [{ condition: path, file: target }];
  }

  return Object.entries(target).flatMap(([condition, value]) =>
    condition === "elmera-source"
      ? []
      : consumerTargets(value, path === "" ? condition : `${path}.${condition}`)
  );
}

const EXPORTS: Readonly<Record<string, ExportTarget>> = manifest.exports;
const targetsOf = (subpath: string) => consumerTargets(EXPORTS[subpath] ?? {});
const inToolsDist = (file: string) => file.startsWith("./dist/tools/");
const isDeclaration = (file: string) => file.endsWith(".d.ts");

// Unit under test: the export map's targets, per part of the partition. Oracle: what each part is: the runtime's
// subpaths resolve outside dist/tools, so no runtime specifier loads a tools build; the tools' resolve inside it; and
// `./po` names declarations only, under `types` alone, so no condition makes it a module that runs.
it("resolves each part of the partition to its own targets", () => {
  expect({
    runtimeInTools: RUNTIME_SUBPATHS.flatMap((subpath) =>
      targetsOf(subpath)
        .filter(({ file }) => inToolsDist(file))
        .map(({ condition, file }) => `${subpath} ${condition} ${file}`)
    ),
    toolsOutside: TOOLS_SUBPATHS.flatMap((subpath) =>
      targetsOf(subpath)
        .filter(({ file }) => !inToolsDist(file))
        .map(({ condition, file }) => `${subpath} ${condition} ${file}`)
    ),
    typeOnlyRunnable: TYPE_ONLY_SUBPATHS.flatMap((subpath) =>
      targetsOf(subpath)
        .filter(({ condition, file }) => condition !== "types" || !isDeclaration(file))
        .map(({ condition, file }) => `${subpath} ${condition} ${file}`)
    ),
  }).toEqual({ runtimeInTools: [], toolsOutside: [], typeOnlyRunnable: [] });
  // Every part has targets, so the empty lists above are not empty because nothing was read.
  expect(
    [...RUNTIME_SUBPATHS, ...TOOLS_SUBPATHS, ...TYPE_ONLY_SUBPATHS].filter(
      (subpath) => targetsOf(subpath).length === 0
    )
  ).toEqual([]);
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
  expect(packages.filter((id) => PARSE_TIME.some((pattern) => pattern.test(id)))).toEqual([]);
});

// ErrorKind names only the parser's own module contains; no-parser.js has none of them.
const PARSER_ERROR_CODES = ["EXPECT_ARGUMENT_CLOSING_BRACE", "MALFORMED_ARGUMENT", "UNCLOSED_TAG"];
// The peers an app provides; everything else a built entry reaches is bundled, as an app's bundler would.
const PEERS = /^(?:react|react-dom|next|@tanstack\/react-router|effect)(?:\/|$)/u;

async function bundledCode(entry: string): Promise<string> {
  const bundle = await rolldown({ input: entry, platform: "browser", logLevel: "silent", external: PEERS });
  const { output } = await bundle.generate({ format: "esm" });
  await bundle.close();

  return output.map((file) => (file.type === "chunk" ? file.code : "")).join("\n");
}

// Unit under test: the built browser entries with everything they import (their own subpaths, intl-messageformat),
// as an app bundles them: the runtime formats compiled catalogs, so no parser may reach a browser. Control: the
// formatter's source, bundled the same way, carries the parser (from source intl-messageformat binds it at load).
it.each([
  ["src/formatter.ts", PARSER_ERROR_CODES],
  ["dist/react.js", []],
  ["dist/core.js", []],
  ["dist/start.js", []],
  ["dist/effect.js", []],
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

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const TOOLS_DIST = fileURLToPath(new URL("../dist/tools/", import.meta.url));
const SUBPATHS = RUNTIME_SUBPATHS;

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
    modules: new Set(output.flatMap((file) => (file.type === "chunk" ? file.moduleIds : []))),
    // Every chunk this subpath's graph loads code from, by path: a runtime module that reached a tools build would show
    // up here.
    files: output.flatMap((file) => (file.type === "chunk" ? file.moduleIds : [])),
    external: new Set(externalImports(output)),
    // The emitted code of every chunk, as an app's bundler would take it in: a parser inlined into a built module shows
    // up here, where no import names it.
    code: output.map((file) => (file.type === "chunk" ? file.code : "")).join("\n"),
    specifiers,
  };
}

const REACH = new Map(
  await Promise.all(
    SUBPATHS.flatMap((subpath) =>
      CONDITION_KEYS.map(
        async (condition) => [`${subpath} ${condition}`, await reach(subpath, condition)] as const
      )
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

const REQUEST_CONFIG = `${SELF}internal/request-config`;
const REQUEST_MODULE = `${SELF}internal/request-module`;

// The subpaths, by condition, that may reach each server-only module; every other must not. `effect` is the optional
// peer of `/effect` alone, so an app that never imports `/effect` never needs it installed. The request config is read
// by `/server` and the server `/react`. The request module, which the host aliases to the app's request module (holding
// the app's adapter), and the react-server request config that imports it are reached under `react-server` only:
// client and SSR code that reached them would bundle the app's adapter, and `next/headers` with it. `next/headers`
// throws outside a request scope and belongs to `/next/server` alone.
const ALLOWED = {
  effect: new Set(["./effect default", "./effect react-server"]),
  requestConfig: new Set(["./server default", "./server react-server", "./react react-server"]),
  requestModule: new Set([
    "./server react-server",
    "./react react-server",
    "./internal/request-config react-server",
  ]),
  nextHeaders: new Set(["./next/server default", "./next/server react-server"]),
};

// The modules ALLOWED names by what their specifiers resolve to, never by a file name: the `/effect` entry, and the
// request config that `react-server` resolves `internal/request-config` to.
const EFFECT_ENTRY = reachOf("./effect", "default").entry;
const REQUEST_CONFIG_SERVER = reachOf("./internal/request-config", "react-server").entry;

// Control: the condition sets take effect. Under `react-server` the request config resolves to a module of its own,
// which the default set never resolves to; were they one, the table below could not tell the layers apart.
it("resolves the request config to its own module under react-server", () => {
  const client = reachOf("./internal/request-config", "default").entry;

  expect([REQUEST_CONFIG_SERVER, client]).toEqual([expect.any(String), expect.any(String)]);
  expect(REQUEST_CONFIG_SERVER).not.toBe(client);
});

// Unit under test: each subpath's import graph under each consumer condition set, as Rolldown's resolver follows it
// through the export map and the package's own specifiers, for every subpath the manifest lists (new ones included).
// Oracle: the server-only contracts above, as ALLOWED states them by hand per subpath and condition; the allowed cases
// are the positive controls, so a walk that stopped seeing a module, or stopped following a condition, would fail them.
it.each(SUBPATHS.flatMap((subpath) => CONDITION_KEYS.map((condition) => [subpath, condition] as const)))(
  "%s under %s reaches effect, the request config and module, and next/headers only where allowed",
  (subpath, condition) => {
    const { modules, external, specifiers } = reachOf(subpath, condition);
    const allowed = (contract: ReadonlySet<string>) => contract.has(`${subpath} ${condition}`);

    expect({
      effect: [...external].some((id) => EFFECT.test(id)),
      effectEntry: EFFECT_ENTRY !== undefined && modules.has(EFFECT_ENTRY),
      requestConfig: specifiers.has(REQUEST_CONFIG),
      requestModule: specifiers.has(REQUEST_MODULE),
      requestConfigServer: REQUEST_CONFIG_SERVER !== undefined && modules.has(REQUEST_CONFIG_SERVER),
      nextHeaders: external.has("next/headers"),
    }).toEqual({
      effect: allowed(ALLOWED.effect),
      effectEntry: allowed(ALLOWED.effect),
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
  const { files, external } = await reach("./vite", "default");

  expect(files.some((file) => file.startsWith(TOOLS_DIST))).toBe(true);
  expect([...external].some((id) => TOOLS_DEPENDENCIES.some((pattern) => pattern.test(id)))).toBe(true);
});

// The subpath the contract lets hold intl-messageformat's code: the runtime's one formatter, built without the parser
// (the bundling test above holds its build to no parser either).
const FORMATTER_SUBPATH = "./internal/formatter";

// Unit under test: each runtime subpath's import graph under each consumer condition set, as above, and the code it
// emits. Oracle: the tools stay out of what reaches apps' bundles and browsers: no module of dist/tools, none of the
// tools' own dependencies (oxc, the source map reader, Node's built-ins), no ICU parser package imported, whose
// parser-free build the formatter bundles, and none of the parser's error codes in the emitted code, so a parser inlined
// into a built module fails as an imported one does.
it.each(SUBPATHS.flatMap((subpath) => CONDITION_KEYS.map((condition) => [subpath, condition] as const)))(
  "%s under %s reaches no tools build, tools dependency or ICU parser",
  (subpath, condition) => {
    const { files, external, code } = reachOf(subpath, condition);

    expect({
      tools: files.filter((file) => file.startsWith(TOOLS_DIST)),
      dependencies: [...external].filter((id) => TOOLS_DEPENDENCIES.some((pattern) => pattern.test(id))),
      parser: [...external].filter((id) => ICU_PARSER.test(id)),
      parserCode:
        subpath === FORMATTER_SUBPATH ? [] : PARSER_ERROR_CODES.filter((codeName) => code.includes(codeName)),
    }).toEqual({ tools: [], dependencies: [], parser: [], parserCode: [] });
  }
);
