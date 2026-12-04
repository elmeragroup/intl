import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { TSAnyKeyword, TSImportTypeQualifier } from "oxc-parser";
import { parseSync, Visitor } from "oxc-parser";
import tsrsManifest from "tsrs/package.json" with { type: "json" };
import { expect, it, onTestFinished } from "vitest";

import manifest from "../package.json" with { type: "json" };
import PUBLIC_SURFACE from "./public-surface.json" with { type: "json" };

// Unit under test: the built package, reached as a consumer reaches it: its specifier, resolved by Node through the
// export map under the consumer's conditions. Oracle: public-surface.json, the committed surface: each public subpath
// and the runtime names it exports (types ride along with their subpath). Lint holds src to the same file
// (elmera-workspace/public-surface). Nothing is published yet, so every export added, renamed or dropped there is a
// semver decision to make on purpose.
const REACT = PUBLIC_SURFACE["./react"];
// This package's directory: where Node resolves it by name from, and what each consumer below links and scans.
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
// `./po` ships only declarations (the `*.po` module types), so it has no runtime module to import.
const RUNTIME_SURFACE = Object.entries(PUBLIC_SURFACE).filter(([subpath]) => subpath !== "./po");

// The installed tsrs CLI: a JavaScript launcher at the path its manifest's `bin` names, resolved from this package's
// own dependency rather than looked up on PATH.
const TSRS = join(
  dirname(createRequire(import.meta.url).resolve("tsrs/package.json")),
  tsrsManifest.bin.tsrs
);

// A test that resolves one subpath in a fresh Node and imports the built entry it names: about 0.1 s on an idle
// machine, past Vitest's default 5 s once under extreme load (load average 77). Its spawn is killed before the test's
// timeout, so a hung Node fails the test with its own error.
const RESOLVES = { timeout: 30_000 };
const SPAWN_GUARD = { timeout: 25_000, killSignal: "SIGKILL" } as const;

// Node's own resolver (the package resolving itself by name), so export conditions apply as they do for an app;
// Vitest's resolver applies its own. Resolution only: the module loads in Vitest, which can load next's extensionless
// subpaths.
function resolveExport(subpath: string, conditions: ReadonlyArray<string> = []): string {
  const specifier = `${manifest.name}${subpath.slice(1)}`;

  return execFileSync(
    process.execPath,
    [
      ...conditions.map((condition) => `--conditions=${condition}`),
      "--input-type=module",
      "--eval",
      `console.log(import.meta.resolve(${JSON.stringify(specifier)}))`,
    ],
    { cwd: PACKAGE_ROOT, encoding: "utf8", ...SPAWN_GUARD }
  ).trim();
}

// A module namespace's own string keys are exactly its export names.
async function exportNames(url: string): Promise<ReadonlyArray<string>> {
  return Object.getOwnPropertyNames(await import(url)).toSorted();
}

// Every subpath outside the public surface sits under ./internal/ (nested paths included), which carries no semver
// promise.
it("exports the public subpaths and internal ones only", () => {
  const keys = Object.keys(manifest.exports);

  expect(keys.filter((key) => !key.startsWith("./internal/")).toSorted()).toEqual(
    Object.keys(PUBLIC_SURFACE).toSorted()
  );
});

it.each(RUNTIME_SURFACE)("%s exports its public runtime names", RESOLVES, async (subpath, names) => {
  expect(await exportNames(resolveExport(subpath))).toEqual([...names].toSorted());
});

// The plugin name is the rule-id prefix apps write in .oxlintrc.json, a global namespace: `elmera-intl/extractable`.
it("names the oxlint plugin in the elmera- namespace", RESOLVES, async () => {
  const plugin: unknown = await import(resolveExport("./oxlint"));

  expect(plugin).toHaveProperty("default.meta.name", "elmera-intl");
  expect(plugin).toHaveProperty("default.rules.extractable");
});

it("/react exports the same names under the react-server condition", RESOLVES, async () => {
  const serverReact = resolveExport("./react", ["react-server"]);

  // The condition took effect, so the names below are the server build's.
  expect(serverReact).not.toBe(resolveExport("./react"));
  expect(await exportNames(serverReact)).toEqual([...REACT].toSorted());
});

// Unit under test: the built `/server` without a host's alias (Next: withIntl), which falls back to the request config
// stub it imports by specifier: directly without conditions (client and SSR code), and through the react-server request
// config and the request module's specifier under `react-server` (server components). Reached as an app's server
// reaches it: a plain Node process resolving the package by name, with no Vitest alias (vitest.config.ts maps the
// specifiers to a test fixture) and only the given conditions. Oracle: the stub's contract: `/server` loads everywhere,
// and its first read rejects with the setup to fix (the request module and withIntl, and the provider's hooks for a
// Client Component).
it.each([
  { condition: "no condition", flags: [] },
  { condition: "react-server", flags: ["--conditions=react-server"] },
])(
  "/server without the host alias under $condition loads, and getIntl() rejects naming intl/request.ts, withIntl and the Client Component remedy",
  ({ flags }) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        ...flags,
        "--input-type=module",
        "--eval",
        `const { getIntl } = await import(${JSON.stringify(`${manifest.name}/server`)});
       await getIntl().then(() => console.log("resolved"), (error) => console.log(error.message));`,
      ],
      {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
        // An empty environment: no NODE_OPTIONS (Vitest's, or the source condition the lint script sets) reaches it.
        env: {},
        // A hang guard only: the process exits once the rejection is printed.
        timeout: 30_000,
      }
    );

    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    // The guidance for each cause, not one sentence: the request module and withIntl for server code, the provider's
    // hooks for a Client Component.
    expect(stdout).toMatch(/intl\/request\.ts/u);
    expect(stdout).toMatch(/withIntl/u);
    expect(stdout).toMatch(/Client Component.*useT and useFormat from @elmeragroup\/intl\/react/u);
  }
);

// Unit under test: the built declarations of each host's `useLocaleSwitch`, as a consumer's declaration emit reads them.
// Oracle: TypeScript's declaration emit (tsrs, the workspace's compiler) for a shared UI package that exports a wrapper
// with an inferred return type. The emit fails with TS2883 when that type is reachable only through a private, hashed
// chunk of this package, and otherwise names it through the subpath the checker reaches it by, as the declarations
// built before the switch moved to a shared module did. One file wraps both hosts' hooks, so each line must name its
// own host: a `LocaleSwitch` that both hosts re-export from one place passes a single-host consumer but types the
// second wrapper through the first host's subpath. The check runs only for a consumer of this shape: an ESM package
// outside this one, with its source under `src/`, reaching this package through its own `node_modules` and the export
// map, without the `elmera-source` condition. From inside this package, or from sources next to `node_modules`, the
// checker names the chunk by a relative path and passes whatever the declarations say.
// A consumer package of that shape with one source file, `src/<name>.ts`, and the packages it imports linked into its
// `node_modules`: this package, and each of `links` from this package's own install. `conditions` are the consumer's
// `customConditions`, which its export map lookups honour as a bundler's do. Returns the compiler's exit and its
// diagnostics, the emitted declarations, the files its program read, and the consumer's own directory (as the compiler
// prints it: its real path, `/private/var` for macOS's `/var`).
type ConsumerOptions = {
  readonly links?: ReadonlyArray<string>;
  readonly conditions?: ReadonlyArray<string>;
};

function emitConsumerDeclarations(
  name: string,
  source: string,
  { links = [], conditions = [] }: ConsumerOptions = {}
) {
  const consumer = realpathSync(mkdtempSync(join(tmpdir(), "intl-declaration-emit-")));
  onTestFinished(() => {
    rmSync(consumer, { recursive: true, force: true });
  });
  mkdirSync(join(consumer, "src"));
  mkdirSync(join(consumer, "node_modules", ...manifest.name.split("/").slice(0, -1)), { recursive: true });
  symlinkSync(PACKAGE_ROOT, join(consumer, "node_modules", manifest.name), "dir");
  links.forEach((link) => {
    mkdirSync(dirname(join(consumer, "node_modules", link)), { recursive: true });
    symlinkSync(join(PACKAGE_ROOT, "node_modules", link), join(consumer, "node_modules", link), "dir");
  });
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        customConditions: conditions,
        strict: true,
        declaration: true,
        emitDeclarationOnly: true,
        rootDir: "src",
        outDir: "out",
        // Declarations checked, so the compiler reports an import or a `/// <reference path>` of this package's that
        // names no file (TS2307, TS6053), and a side-effect import of one (TS2882).
        skipLibCheck: false,
        noUncheckedSideEffectImports: true,
        types: [],
      },
      include: ["src"],
    })
  );
  writeFileSync(join(consumer, "src", `${name}.ts`), source);

  // The installed compiler's own launcher, run on this Node: no `node_modules/.bin` on PATH is needed, so the test
  // runs the same under turbo, pnpm or Vitest started directly.
  const { status, stdout, error } = spawnSync(
    process.execPath,
    [TSRS, "-p", "tsconfig.json", "--listFiles"],
    // A hang guard only: the compiler exits once it has emitted.
    { cwd: consumer, encoding: "utf8", ...SPAWN_GUARD }
  );
  const out = join(consumer, "out", `${name}.d.ts`);

  // `--listFiles` prints each file of the program as an absolute path, one per line; every other line is a diagnostic.
  const lines = stdout.split("\n").filter((line) => line !== "");
  const diagnostics = lines.filter((line) => !isAbsolute(line)).join("\n");

  return {
    compiled: { status, diagnostics, error },
    files: lines.filter((line) => isAbsolute(line)),
    emitted: status === 0 ? readFileSync(out, "utf8") : "",
    root: consumer,
  };
}

// A `/// <reference … />` directive, as a line comment's text, and each of its attributes, in any order, either quote:
// its `types` and `path` name what the compiler loads, whatever else (`preserve`) stands beside them.
const REFERENCE = /^\/\s*<reference\b(?<attributes>[^>]*)>/u;
const ATTRIBUTE = /(?<name>[\w-]+)\s*=\s*(?<quote>["'])(?<value>.*?)\k<quote>/gu;

// A directive's attribute values of one name: `types` names a package, as an import does; `path` a file relative to the
// one it stands in, with or without `./` (`path="missing.d.ts"`).
function referencesOf(comment: string, attribute: "types" | "path"): ReadonlyArray<string> {
  const attributes = REFERENCE.exec(comment)?.groups?.attributes ?? "";

  return [...attributes.matchAll(ATTRIBUTE)].flatMap(({ groups }) =>
    groups?.name === attribute ? (groups.value ?? []) : []
  );
}

// What a declaration file names, as the compiler follows it. `specifiers`: every module specifier, imports and
// re-exports, `import X = require("…")`, `import("…")` types, those in an ambient `declare module` block (`/po`), the
// module a `declare module "…"` names (an augmentation reaches into it), and `/// <reference types>`; `paths`: each
// `/// <reference path>`, a file. Either quote. A parser reads them, so an import in a comment, such as a JSDoc example,
// is none.
type Named = { readonly specifiers: ReadonlyArray<string>; readonly paths: ReadonlyArray<string> };

function specifiersOf(file: string, text: string): Named {
  const { program, comments } = parseSync(file, text);
  const lineComments = comments.flatMap(({ type, value }) => (type === "Line" ? [value] : []));
  const specifiers = lineComments.flatMap((comment) => referencesOf(comment, "types"));
  const record = (source: { readonly value: string } | null): void => {
    if (source !== null) {
      specifiers.push(source.value);
    }
  };
  new Visitor({
    ImportDeclaration: (node) => record(node.source),
    ExportNamedDeclaration: (node) => record(node.source),
    ExportAllDeclaration: (node) => record(node.source),
    TSImportType: (node) => record(node.source),
    TSModuleDeclaration: (node) => record(node.id.type === "Literal" ? node.id : null),
    TSImportEqualsDeclaration: (node) =>
      record(
        node.moduleReference.type === "TSExternalModuleReference" ? node.moduleReference.expression : null
      ),
  }).visit(program);

  return { specifiers, paths: lineComments.flatMap((comment) => referencesOf(comment, "path")) };
}

// The files the package's archive holds, relative to its directory, as the packer lists them: the `files` allowlist,
// less what a `.npmignore` inside it drops, plus what a packer always packs (the manifest). The package has no pack or prepare script, so the
// dry run only lists. The consumer here reaches the workspace copy, which holds `src` and the workspace's other packages
// beside it, so a declaration that reads a file the archive lacks resolves here and fails a consumer of the archive
// (TS2307, TS6053).
const PACKED: ReadonlySet<string> = new Set(
  // SAFETY: `pnpm pack --json` prints the archive's manifest, whose `files` lists each packed path, relative to the
  // package; a different shape fails the `.map` below, never passes.
  (
    JSON.parse(
      execFileSync("pnpm", ["pack", "--dry-run", "--json"], {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
        ...SPAWN_GUARD,
      })
    ) as { readonly files: ReadonlyArray<{ readonly path: string }> }
  ).files.map(({ path }) => path)
);

// A file's path in the archive, relative to the package's directory (`../` for one outside it).
function archivePath(file: string): string {
  return relative(PACKAGE_ROOT, file);
}

// A path relative to the package's directory that names no file of its archive: one out of the package, or into its own
// `node_modules`, which the packer never packs.
function outsideArchive(path: string): boolean {
  return path === ".." || path.startsWith(`..${sep}`) || path.split(sep).includes("node_modules");
}

// A specifier that names this package through a public subpath, or another package. Never a relative path (a chunk the
// checker reached by its file), an absolute path or a `file:` URL (the file where this machine installed it, which
// breaks once installed elsewhere), or another of this package's specifiers: an `/internal/*` subpath, which carries
// no semver promise, a path into `dist`, or a subpath the export map does not have.
function isPublicSpecifier(specifier: string): boolean {
  if (specifier.startsWith(".") || isAbsolute(specifier) || /^file:/iu.test(specifier)) {
    return false;
  }
  if (specifier === manifest.name || specifier.startsWith(`${manifest.name}/`)) {
    return Object.hasOwn(PUBLIC_SURFACE, `.${specifier.slice(manifest.name.length)}`);
  }

  return true;
}

// A subpath's entry in the export map, as far as declarations go: its `types`, and those under `react-server` for the
// subpath that has its own build there (`/react`).
type DeclarationEntry = { readonly types: string; readonly "react-server"?: { readonly types: string } };

// The declaration file a consumer with these conditions reads for a public subpath, by the export map.
function declarationEntry(subpath: string, conditions: ReadonlyArray<string>): string {
  const entry = Object.entries<DeclarationEntry>(manifest.exports).find(([key]) => key === subpath)?.[1];
  const serverEntry = conditions.includes("react-server") ? entry?.["react-server"] : undefined;

  return (serverEntry ?? entry)?.types ?? `no declarations for ${subpath}`;
}

// What each `export declare const` of a consumer's emitted declarations names: its `import("…").Name` references, as
// the parser reads each one's module specifier and qualifier, and whether it holds an `any` of its own, such as a type
// of this package that did not resolve. One `any` is Vite's own: the argument of `Plugin<any>`, which vite's
// `Plugin[]` types carry.
type EmittedWrapper = { readonly references: ReadonlyArray<string>; readonly any: boolean };

function qualifiedName(qualifier: TSImportTypeQualifier): string {
  return qualifier.type === "Identifier"
    ? qualifier.name
    : `${qualifiedName(qualifier.left)}.${qualifier.right.name}`;
}

function wrappersOf(declarations: string): Readonly<Record<string, EmittedWrapper>> {
  const { program } = parseSync("wrappers.d.ts", declarations);

  return Object.fromEntries(
    program.body.flatMap((statement) => {
      const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : null;
      if (declaration?.type !== "VariableDeclaration") {
        return [];
      }

      return declaration.declarations.flatMap((declarator) => {
        if (declarator.id.type !== "Identifier") {
          return [];
        }
        const references = new Set<string>();
        const vitePluginArguments = new Set<TSAnyKeyword>();
        let any = false;
        new Visitor({
          TSImportType: (node) => {
            references.add(
              reference(node.source.value, node.qualifier === null ? "" : qualifiedName(node.qualifier))
            );
            const [argument, ...rest] = node.typeArguments?.params ?? [];
            if (
              node.source.value === "vite" &&
              node.qualifier?.type === "Identifier" &&
              node.qualifier.name === "Plugin" &&
              argument?.type === "TSAnyKeyword" &&
              rest.length === 0
            ) {
              vitePluginArguments.add(argument);
            }
          },
          TSAnyKeyword: (node) => {
            any ||= !vitePluginArguments.has(node);
          },
        }).visit({ ...program, body: [{ ...declaration, declarations: [declarator] }] });

        return [[declarator.id.name, { references: [...references].toSorted(), any }]];
      });
    })
  );
}

// The wrappers a consumer must emit: each one's references, and no `any` of its own.
function expectedWrappers(
  references: Readonly<Record<string, ReadonlyArray<string>>>
): Readonly<Record<string, EmittedWrapper>> {
  return Object.fromEntries(
    Object.entries(references).map(([name, names]) => [name, { references: names.toSorted(), any: false }])
  );
}

// `import("<specifier>").<name>`, a reference as `wrappersOf` labels it.
function reference(specifier: string, name: string): string {
  return `import("${specifier}").${name}`;
}

// A reference through one of this package's subpaths.
function named(subpath: string, name: string): string {
  return reference(`${manifest.name}${subpath}`, name);
}

it("a consumer's inferred wrappers around /next's and /start's useLocaleSwitch each emit their own host's LocaleSwitch", () => {
  const { compiled, emitted } = emitConsumerDeclarations(
    "hooks",
    `import { useLocaleSwitch as useNextLocaleSwitch } from "${manifest.name}/next";
import { useLocaleSwitch as useStartLocaleSwitch } from "${manifest.name}/start";
export const useAppNextLocaleSwitch = () => useNextLocaleSwitch(async (_locale: string): Promise<void> => {});
export const useAppStartLocaleSwitch = () => useStartLocaleSwitch(async (_locale: string): Promise<void> => {});
`
  );

  expect(compiled).toEqual({ status: 0, diagnostics: "", error: undefined });
  expect(wrappersOf(emitted)).toEqual(
    expectedWrappers({
      useAppNextLocaleSwitch: [named("/next", "LocaleSwitch")],
      useAppStartLocaleSwitch: [named("/start", "LocaleSwitch")],
    })
  );
});

// A consumer of one public subpath: a source file of inferred wrappers, each projecting a type the subpath's
// declarations reach (the translator, a spread of it and each part of it, `t.from` with properties assigned to it, the
// options and config, the adapter and request, the switch and its outcome, the catalog and its named styles, a spread
// of a descriptor, the lint plugin, its rules, a spread or a narrowing of a rule, and each rule's `meta`, its fields and
// `create`), and the `import("…").Name` references each wrapper's emitted declaration must hold: those, through those
// subpaths, and nothing else, and no `any`. Run under each set of `conditions`, once without any by default.
type Fixture = {
  readonly source: string;
  readonly references: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly links?: ReadonlyArray<string>;
  readonly conditions?: ReadonlyArray<ReadonlyArray<string>>;
};

// Keyed by the public surface, so a public subpath without a fixture fails the type-check.
const FIXTURES = {
  "./core": {
    // It stops at `Catalog`: the compiled table it holds (`Catalog["m"]`, the wire entries) or a spread of it is the
    // runtime's private representation, not a projection the package supports. A spread of the translator keeps its
    // type's members, never the hooks only `<T>` reads; a spread of a descriptor keeps its brand, named through `/core`.
    source: `import { createIntl, createLocaleSwitcher, msg, negotiateLocale, resolveIntlConfig, serialize } from "${manifest.name}/core";
type Options = Parameters<typeof createIntl>[0];
export const intlOf = (options: Options) => createIntl(options);
export const spreadOf = (options: Options) => ({ ...createIntl(options) });
export const translateOf = (options: Options) => createIntl(options).t;
export const fromOf = (options: Options) => createIntl(options).t.from;
export const labelledFromOf = (options: Options) => Object.assign(createIntl(options).t.from, { label: "translation" as const });
export const formatOf = (options: Options) => createIntl(options).format;
export const numberOf = (options: Options) => createIntl(options).format.number;
export const relativeTimeOf = (options: Options) => createIntl(options).format.relativeTime;
export const catalogOf = (options: Options) => options.catalog;
export const numberStylesOf = (options: Options) => options.formats?.number;
export const greeting = msg("Hello");
export const notice = { ...msg("Hello {name}"), priority: "high" as const };
export const configOf = (...args: Parameters<typeof resolveIntlConfig>) => resolveIntlConfig(...args);
export const adapterOf = (...args: Parameters<typeof resolveIntlConfig>) => args[0];
export const requestOf = (...args: Parameters<typeof resolveIntlConfig>) => args[1];
export const switcherOf = (port: Parameters<typeof createLocaleSwitcher>[0]) => createLocaleSwitcher(port);
export const portOf = (port: Parameters<typeof createLocaleSwitcher>[0]) => port;
export const negotiateOptionsOf = (options: NonNullable<Parameters<typeof negotiateLocale>[2]>) => options;
export const nodeOf = (nodes: Parameters<typeof serialize>[0]) => nodes[0];
`,
    references: {
      intlOf: [named("/core", "IntlInstance")],
      spreadOf: [
        named("/core", "Catalog"),
        named("/core", "Format"),
        named("/core", "Formats"),
        named("/core", "Translate"),
      ],
      translateOf: [named("/core", "Translate")],
      fromOf: [named("/core", "TranslateFrom")],
      labelledFromOf: [named("/core", "TranslateFrom")],
      formatOf: [named("/core", "Format")],
      numberOf: [named("/core", "NumberStyle")],
      relativeTimeOf: [named("/core", "RelativeTimeOptions")],
      catalogOf: [named("/core", "Catalog")],
      numberStylesOf: [named("/core", "NumberStyle")],
      greeting: [named("/core", "Descriptor")],
      notice: [named("/core", "DescriptorBrand")],
      configOf: [named("/core", "IntlConfig")],
      adapterOf: [named("/core", "ServerAdapter")],
      requestOf: [named("/core", "RequestLike")],
      switcherOf: [named("/core", "SwitchOutcome")],
      portOf: [named("/core", "LocaleSwitchPort")],
      negotiateOptionsOf: [named("/core", "NegotiateLocaleOptions")],
      nodeOf: [named("/core", "MessageNode")],
    },
  },
  "./react": {
    source: `import { IntlProvider, Plural, T, createIntl, msg, useFormat, useIntl, useT } from "${manifest.name}/react";
export const useApp = () => useIntl();
export const useAppSpread = () => ({ ...useIntl() });
export const useAppT = () => useT();
export const useAppFrom = () => useT().from;
export const useAppFormat = () => useFormat();
export const useAppNumber = () => useFormat().number;
export const providerPropsOf = (props: Parameters<typeof IntlProvider>[0]) => props;
export const tPropsOf = (props: Parameters<typeof T>[0]) => props;
export const pluralPropsOf = (props: Parameters<typeof Plural>[0]) => props;
export const intlOf = (options: Parameters<typeof createIntl>[0]) => createIntl(options);
export const greeting = msg("Hello");
export const notice = { ...msg("Hello {name}"), priority: "high" as const };
`,
    references: {
      useApp: [named("/core", "IntlInstance")],
      useAppSpread: [
        named("/core", "Catalog"),
        named("/core", "Format"),
        named("/core", "Formats"),
        named("/core", "Translate"),
      ],
      useAppT: [named("/core", "Translate")],
      useAppFrom: [named("/core", "TranslateFrom")],
      useAppFormat: [named("/core", "Format")],
      useAppNumber: [named("/core", "NumberStyle")],
      providerPropsOf: [named("/react", "IntlProviderProps")],
      tPropsOf: [named("/react", "TProps")],
      pluralPropsOf: [named("/react", "PluralProps")],
      intlOf: [named("/core", "IntlInstance")],
      greeting: [named("/core", "Descriptor")],
      notice: [named("/core", "DescriptorBrand")],
    },
    links: ["@types/react"],
    // The client build, and the server one under `react-server`: the same wrappers name the same types.
    conditions: [[], ["react-server"]],
  },
  "./server": {
    source: `import { getFormat, getIntl, getT } from "${manifest.name}/server";
export const intl = () => getIntl();
export const spread = async () => ({ ...(await getIntl()) });
export const translate = () => getT();
export const format = () => getFormat();
export const number = async () => (await getFormat()).number;
`,
    references: {
      intl: [named("/core", "IntlInstance")],
      spread: [
        named("/core", "Catalog"),
        named("/core", "Format"),
        named("/core", "Formats"),
        named("/core", "Translate"),
      ],
      translate: [named("/core", "Translate")],
      format: [named("/core", "Format")],
      number: [named("/core", "NumberStyle")],
    },
    links: ["@types/react"],
  },
  "./next": {
    source: `import { useLocaleSwitch } from "${manifest.name}/next";
export const useAppLocaleSwitch = () => useLocaleSwitch(async (_locale: string): Promise<void> => {});
export const switchLocaleOf = (localeSwitch: ReturnType<typeof useLocaleSwitch>) => localeSwitch.switchLocale;
export const optionsOf = (options: NonNullable<Parameters<typeof useLocaleSwitch>[1]>) => options;
`,
    references: {
      useAppLocaleSwitch: [named("/next", "LocaleSwitch")],
      switchLocaleOf: [named("/next", "SwitchOutcome")],
      optionsOf: [named("/next", "LocaleSwitchOptions")],
    },
    links: ["@types/react"],
  },
  "./next/server": {
    source: `import { createRequestConfig } from "${manifest.name}/next/server";
export const requestConfigOf = (...args: Parameters<typeof createRequestConfig>) => createRequestConfig(...args);
export const adapterOf = (...args: Parameters<typeof createRequestConfig>) => args[0];
export const resolveLocaleOf = (...args: Parameters<typeof createRequestConfig>) => args[0].resolveLocale;
export const optionsOf = (options: NonNullable<Parameters<typeof createRequestConfig>[1]>) => options;
export const requestOptionsOf = (...args: Parameters<typeof createRequestConfig>) => createRequestConfig(...args)();
`,
    references: {
      requestConfigOf: [named("/next/server", "RequestConfig")],
      adapterOf: [named("/next/server", "ServerAdapter")],
      resolveLocaleOf: [named("/next/server", "RequestLike")],
      optionsOf: [named("/next/server", "RequestConfigOptions")],
      requestOptionsOf: [named("/core", "CreateIntlOptions")],
    },
    links: ["@types/react"],
  },
  "./start": {
    source: `import { createCatalogReload, loadIntlConfig, useLocaleSwitch } from "${manifest.name}/start";
export const configOf = (...args: Parameters<typeof loadIntlConfig>) => loadIntlConfig(...args);
export const adapterOf = (...args: Parameters<typeof loadIntlConfig>) => args[0];
export const requestOf = (...args: Parameters<typeof loadIntlConfig>) => args[1];
export const useAppLocaleSwitch = () => useLocaleSwitch(async (_locale: string): Promise<void> => {});
export const switchLocaleOf = (localeSwitch: ReturnType<typeof useLocaleSwitch>) => localeSwitch.switchLocale;
export const hotOf = (hot: NonNullable<Parameters<typeof createCatalogReload>[0]>) => hot;
export const onOf = (hot: NonNullable<Parameters<typeof createCatalogReload>[0]>) => hot.on;
`,
    references: {
      configOf: [named("/core", "IntlConfig")],
      adapterOf: [named("/start", "ServerAdapter")],
      requestOf: [named("/start", "RequestLike")],
      useAppLocaleSwitch: [named("/start", "LocaleSwitch")],
      switchLocaleOf: [named("/start", "SwitchOutcome")],
      hotOf: [named("/start", "CatalogHot")],
      onOf: [],
    },
    links: ["@types/react", "@tanstack/react-router"],
  },
  "./effect": {
    source: `import * as Effect from "effect/Effect";
import { CurrentIntl } from "${manifest.name}/effect";
export const intl = Effect.gen(function* () { return yield* CurrentIntl; });
export const spread = Effect.gen(function* () { return { ...(yield* CurrentIntl) }; });
export const translate = Effect.gen(function* () { return (yield* CurrentIntl).t; });
export const number = Effect.gen(function* () { return (yield* CurrentIntl).format.number; });
export const layerOf = (options: Parameters<typeof CurrentIntl.layer>[0]) => CurrentIntl.layer(options);
export const optionsOf = (options: Parameters<typeof CurrentIntl.layer>[0]) => options;
`,
    references: {
      intl: [named("/core", "IntlInstance")],
      spread: [
        named("/core", "Catalog"),
        named("/core", "Format"),
        named("/core", "Formats"),
        named("/core", "Translate"),
      ],
      translate: [named("/core", "Translate")],
      number: [named("/core", "NumberStyle")],
      layerOf: [reference("effect/Layer", "Layer")],
      optionsOf: [named("/core", "CreateIntlOptions")],
    },
    links: ["effect"],
  },
  "./ui": {
    // The README's app root: its props hold `IntlConfigSchema`, so its inferred type holds the config.
    source: `import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import { IntlConfigSchema, IntlProvider, intlOf } from "${manifest.name}/ui";
export const App = Html.component({ name: "App", props: Schema.Struct({ intl: IntlConfigSchema }), model: Schema.Null, message: Schema.Never }).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => IntlProvider(h, { props: h.props.intl, view: () => h.p(intlOf(h.props.intl).t("Hi")) }),
});
export const translatorOf = (config: Parameters<typeof intlOf>[0]) => intlOf(config);
export const spreadOf = (config: Parameters<typeof intlOf>[0]) => ({ ...intlOf(config) });
export const translateOf = (config: Parameters<typeof intlOf>[0]) => intlOf(config).t;
export const fromOf = (config: Parameters<typeof intlOf>[0]) => intlOf(config).t.from;
export const formatOf = (config: Parameters<typeof intlOf>[0]) => intlOf(config).format;
export const numberOf = (config: Parameters<typeof intlOf>[0]) => intlOf(config).format.number;
export const catalogOf = (config: Parameters<typeof intlOf>[0]) => config.catalog;
`,
    references: {
      App: [reference("effect/ui/Component", "Component"), named("/core", "IntlConfig")],
      translatorOf: [named("/ui", "ReadonlyIntlInstance")],
      spreadOf: [
        named("/core", "Catalog"),
        named("/core", "Format"),
        named("/core", "Formats"),
        named("/ui", "ReadonlyTranslate"),
      ],
      translateOf: [named("/ui", "ReadonlyTranslate")],
      fromOf: [named("/core", "TranslateFrom")],
      formatOf: [named("/core", "Format")],
      numberOf: [named("/core", "NumberStyle")],
      catalogOf: [named("/core", "Catalog")],
    },
    links: ["effect"],
  },
  "./vite": {
    // The consumer references `vite` itself, as an app with the plugin has its own `vite` in its program. A peer's own
    // type (`Plugin`) is named through that peer's specifier, which TypeScript finds only from a program that resolves
    // the peer; the package re-exports no peer types.
    source: `import type {} from "vite";
import { intl, intlCatalogs } from "${manifest.name}/vite";
type Options = NonNullable<Parameters<typeof intl>[0]>;
export const pluginsOf = (options: Options) => intl(options);
export const catalogsOf = (options: Options) => intlCatalogs(options);
export const optionsOf = (options: Options) => options;
`,
    references: {
      pluginsOf: [reference("vite", "Plugin")],
      catalogsOf: [reference("vite", "Plugin")],
      optionsOf: [named("/vite", "IntlPluginOptions")],
    },
    links: ["vite"],
  },
  "./next/plugin": {
    source: `import { withIntl } from "${manifest.name}/next/plugin";
export const withAppIntl = (...args: Parameters<typeof withIntl>) => withIntl(...args);
export const optionsOf = (options: Parameters<typeof withIntl>[1]) => options;
`,
    references: {
      withAppIntl: [named("/next/plugin", "IntlNextConfig")],
      optionsOf: [named("/next/plugin", "WithIntlOptions")],
    },
  },
  "./compile": {
    source: `import { CatalogCompileError, compileCatalog, loadCatalog } from "${manifest.name}/compile";
type Options = NonNullable<Parameters<typeof compileCatalog>[2]>;
export const compiledOf = (po: string) => compileCatalog(po, "nb");
export const catalogOf = (po: string) => {
  const compiled = compileCatalog(po, "nb");
  return compiled instanceof CatalogCompileError ? undefined : compiled.catalog;
};
export const loadedOf = (path: string) => loadCatalog(path);
export const optionsOf = (options: Options) => options;
export const formatsOf = (options: Options) => options.formats;
`,
    references: {
      compiledOf: [named("/compile", "Compiled")],
      catalogOf: [named("/core", "Catalog")],
      loadedOf: [named("/compile", "Compiled")],
      optionsOf: [named("/compile", "CompileOptions")],
      formatsOf: [named("/core", "Formats")],
    },
  },
  "./po": {
    source: `/// <reference types="${manifest.name}/po" />
import nb from "./nb.po";
export const catalog = () => nb;
`,
    references: {
      catalog: [named("/core", "Catalog")],
    },
  },
  "./oxlint": {
    // Supported is the `Rule` type tree: the plugin, its rules (a spread or a narrowing of one: `CreateRule`,
    // `CreateOnceRule`), each rule's `meta` and its fields, and `create` and `createOnce` with `Context`, `Visitor` and
    // `VisitorWithHooks`. Not supported is what a `Context` or a visitor handler holds (`context.sourceCode`, a
    // handler's node, a report's descriptor): oxlint's AST and source representation, inlined from `@oxlint/plugins`.
    source: `import plugin from "${manifest.name}/oxlint";
export const pluginOf = () => plugin;
export const rulesOf = () => plugin.rules;
export const extractableOf = () => plugin.rules["extractable"];
export const metaOf = () => plugin.rules["extractable"]?.meta;
export const createOf = () => plugin.rules["extractable"]?.create;
export const ruleSpreadOf = () => {
  const rule = plugin.rules["extractable"];
  return rule === undefined ? undefined : { ...rule };
};
export const createOnceRulesOf = () => Object.values(plugin.rules).filter((rule) => "createOnce" in rule);
export const createRuleOf = () => {
  const rule = plugin.rules["extractable"];
  return rule === undefined || "createOnce" in rule ? undefined : rule;
};
export const docsOf = () => plugin.rules["extractable"]?.meta?.docs;
export const deprecatedOf = () => plugin.rules["extractable"]?.meta?.deprecated;
export const schemaOf = () => plugin.rules["extractable"]?.meta?.schema;
export const defaultOptionsOf = () => plugin.rules["extractable"]?.meta?.defaultOptions;
`,
    references: {
      pluginOf: [named("/oxlint", "Plugin")],
      rulesOf: [named("/oxlint", "Rule")],
      extractableOf: [named("/oxlint", "Rule")],
      metaOf: [named("/oxlint", "RuleMeta")],
      createOf: [named("/oxlint", "Context"), named("/oxlint", "Visitor")],
      ruleSpreadOf: [
        named("/oxlint", "Context"),
        named("/oxlint", "RuleMeta"),
        named("/oxlint", "Visitor"),
        named("/oxlint", "VisitorWithHooks"),
      ],
      createOnceRulesOf: [named("/oxlint", "CreateOnceRule")],
      createRuleOf: [named("/oxlint", "CreateRule")],
      docsOf: [named("/oxlint", "RuleDocs")],
      deprecatedOf: [named("/oxlint", "RuleDeprecatedInfo")],
      schemaOf: [named("/oxlint", "RuleOptionsSchema")],
      defaultOptionsOf: [named("/oxlint", "Options")],
    },
  },
  "./vitest": {
    // Its one parameter is an inline object, so the wrapper names nothing of this package.
    source: `import checkIntlCatalogs from "${manifest.name}/vitest";
export const check = (project: Parameters<typeof checkIntlCatalogs>[0]) => checkIntlCatalogs(project);
`,
    references: {
      check: [],
    },
  },
} satisfies { readonly [Subpath in keyof typeof PUBLIC_SURFACE]: Fixture };

const CONSUMERS = Object.entries<Fixture>(FIXTURES).flatMap(([subpath, fixture]) =>
  (fixture.conditions ?? [[]]).map((conditions) => [subpath, conditions, fixture] as const)
);

// Unit under test: the built declarations of each public subpath, as a consumer's declaration emit reads them. Oracle:
// TypeScript's declaration emit, as above, for inferred wrappers that project each type the subpath's declarations
// reach. It fails with TS2883 for a type reachable only through a private, hashed chunk, and names an `/internal/*`
// subpath for one that subpath declares, which the consumer's declarations then depend on without a semver promise.
// Every type a public declaration names is reachable through a public subpath. The declarations of this package the
// program read, the entry, each chunk and each file they reference, are checked too: the compiler checks them, so an
// import or a reference path that names no file fails the program, and each file the program read must be in the archive
// by the packer's own list (PACKED), name other packages only through public specifiers (an import of an `/internal/*`
// subpath the consumer's emit never surfaces), and name its own files only by paths that stay inside the package. One
// program per subpath, `/react` under each condition: a consumer that also imports `/core` or `/ui` names the chunk's
// types through them, which would hide a subpath that does not.
it.each(CONSUMERS)(
  "a consumer's inferred wrappers around %s (conditions %j) emit their types through public subpaths",
  RESOLVES,
  (subpath, conditions, { source, references, links = [] }) => {
    const { compiled, emitted, files, root } = emitConsumerDeclarations("wrappers", source, {
      links,
      conditions,
    });

    expect(compiled).toEqual({ status: 0, diagnostics: "", error: undefined });
    // The subpath's own declarations under the consumer's conditions: `/react`'s server build under `react-server`.
    expect(files).toContain(join(PACKAGE_ROOT, declarationEntry(subpath, conditions)));
    // Every file the program read that is neither the consumer's own nor an installed package's (the compiler's lib,
    // the peers linked in) is this package's, and in its archive: no `src`, no file of a workspace neighbour, no chunk a
    // `.npmignore` drops.
    const packageFiles = files.filter(
      (file) => !file.startsWith(`${root}${sep}`) && !file.split(sep).includes("node_modules")
    );
    expect(packageFiles.map((file) => archivePath(file)).filter((path) => !PACKED.has(path))).toEqual([]);
    const read = packageFiles.map((file) => ({ file, ...specifiersOf(file, readFileSync(file, "utf8")) }));
    expect(
      read.flatMap(({ file, specifiers }) =>
        specifiers
          .filter((specifier) => !specifier.startsWith(".") && !isPublicSpecifier(specifier))
          .map((specifier) => `${archivePath(file)}: ${specifier}`)
      )
    ).toEqual([]);
    // Each file they name by a relative specifier or a `/// <reference path>` stays inside the package: an absolute path
    // is where this machine has the file, which breaks once the archive is installed elsewhere (TS6053), and a path out
    // of the package or into its `node_modules` names a file the archive does not hold, which the check above skips as
    // an installed package's. The compiler reports one that names no file.
    expect(
      read.flatMap(({ file, specifiers, paths }) =>
        [...specifiers.filter((specifier) => specifier.startsWith(".")), ...paths]
          .filter((path) => isAbsolute(path) || outsideArchive(archivePath(resolve(dirname(file), path))))
          .map((path) => `${archivePath(file)}: ${path}`)
      )
    ).toEqual([]);
    const emittedNames = specifiersOf("wrappers.d.ts", emitted);
    expect([
      ...emittedNames.specifiers.filter((specifier) => !isPublicSpecifier(specifier)),
      ...emittedNames.paths,
    ]).toEqual([]);
    expect(wrappersOf(emitted)).toEqual(expectedWrappers(references));
  }
);
