// The drift job's consumer probes (scripts/effect-drift.ts, the workspace's, runs each as its own process): the packed
// package, built once on the catalog's effect, in a disposable consumer that resolves the target effect, as an app that
// upgrades effect inside the peer range gets it. One probe per run:
//
//   node scripts/effect-drift-probe.ts effect-consumer <tarball> <version> <scratch> <cache scratch>
//   node scripts/effect-drift-probe.ts ui <tarball> <version> <scratch> <cache scratch>
//
// The two scratch directories are the drift script's, which removes them however the probe ends: every directory the
// probe makes is inside one (outside the workspace, or in this package's gitignored .cache for the fixture copy, which
// resolves through this package's node_modules).
//
// `effect-consumer` is e2e.ts's Effect consumer (effect/server.ts) on a full install of the tarball and
// `effect@<version>` from the registry, with `src/wrappers.ts` beside it: wrappers over `/effect` with inferred types, as
// a library on the package writes them. `ui` is a copy of the effect/ui fixture with the tarball unpacked into its
// node_modules and its `effect` linked from packages/intl's install (which the drift script has put on the target).
//
// Each runs, beside the shared runtime checks (fixtures-lib.ts's assertEffectConsumer and assertOneEffect), the
// compiler's own record of its program with the fixture's `paths` alias switched off (`--paths null`), so the
// type-checker resolves effect through its published `exports`, as an app's does (assertDeclarations), then the
// consumer's declaration emit, held to the public types each inferred export must name (assertEmit), and what the
// consumer runs: the Effect consumer's requests; the fixture's production build and Playwright specs (tests/ui.spec.ts,
// served from the copy). Any failure exits non-zero, naming what differed.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { EffectPackage } from "./fixtures-lib.ts";
import {
  assertEffectConsumer,
  assertOneEffect,
  runFixtureChecks,
  fail as failFixture,
  bin,
  BUILDS,
  copyFixture,
  describeChildExit,
  effectPackageOf,
  installEffectConsumer,
  manifest,
  packageSource,
  resolveFrom,
  root,
  run,
  tempDir,
  unpack,
} from "./fixtures-lib.ts";

function fail(message: string): never {
  failFixture(`effect drift probe: ${message}`);
}

// The compiler options every check here adds: the built declarations (no `elmera-source` condition), and no tsconfig
// `paths` (the fixture's alias points effect at packages/intl's install, for the e2e package's own type-check).
const CONSUMER_OPTIONS = ["--customConditions", "null", "--paths", "null"] as const;

// The effect a probe resolved, at the target version: the version its own package.json gives.
function assertEffectAt(what: string, effect: EffectPackage, version: string): void {
  if (effect.version !== version) {
    fail(
      `${what}: Node resolves effect ${String(effect.version)} (${effect.dir}), not the target ${version}`
    );
  }

  process.stdout.write(
    `${what}: Node resolves effect ${version} from ${effect.dir}, consumer and package alike\n`
  );
}

// One effect module resolution in a `--traceResolution` log: the specifier, the importing file, the trace lines between,
// and the file it resolved to.
type EffectResolution = {
  readonly specifier: string;
  readonly from: string;
  readonly lines: ReadonlyArray<string>;
  readonly resolved: string | undefined;
};

const RESOLVING = /^======== Resolving module '(effect(?:\/[^']*)?)' from '(.+)'\. ========$/u;
const RESOLVED =
  /^======== Module name '(effect(?:\/[^']*)?)' was (?:successfully resolved to '(.+?)'(?: with Package ID '.+?')?|not resolved)\. ========$/u;

function effectResolutions(lines: ReadonlyArray<string>): ReadonlyArray<EffectResolution> {
  const resolutions: Array<EffectResolution> = [];
  let open: { readonly specifier: string; readonly from: string; readonly lines: Array<string> } | undefined;

  for (const line of lines) {
    const resolving = RESOLVING.exec(line);
    const resolved = RESOLVED.exec(line);

    if (resolving !== null) {
      open = { specifier: resolving[1] ?? "", from: resolving[2] ?? "", lines: [] };
    } else if (resolved !== null && open !== undefined && resolved[1] === open.specifier) {
      resolutions.push({ ...open, resolved: resolved[2] });
      open = undefined;
    } else {
      open?.lines.push(line);
    }
  }

  return resolutions;
}

// A declaration file, of any of the three module kinds the compiler reads and writes one for: `.d.ts`, `.d.mts` and
// `.d.cts`.
const DECLARATION = /\.d\.[cm]?ts$/u;

// Whether a file, by its real path, lies inside a directory.
function inside(file: string, dir: string): boolean {
  return realpathSync(file).startsWith(`${dir}${sep}`);
}

// Whether a resolution reached the expected effect: a file inside its real directory, whose own package.json (read at
// the resolved real path, as Node's check reads it, never parsed out of the trace's package ID) gives the version, by
// effect's `exports` rather than a `paths` alias.
function reachesEffect(resolution: EffectResolution, effect: EffectPackage): boolean {
  if (resolution.resolved === undefined || !inside(resolution.resolved, effect.dir)) {
    return false;
  }

  const owner = effectPackageOf(pathToFileURL(realpathSync(resolution.resolved)).href);

  return (
    owner.dir === effect.dir &&
    owner.version === effect.version &&
    !resolution.lines.some(
      (line) => line.includes("'paths' option is specified") || line.includes("matched pattern")
    )
  );
}

// The consumer's type-check, and which declarations it read, from the compiler's own record (`--traceResolution`,
// `--listFiles`, real paths). Every `effect` module resolves through effect's published `exports` into the effect Node
// resolved, from the consumer's own sources and from the packed package's declarations alike; every effect declaration
// in the program is that copy's; and the package's declarations are the packed copy's, none the workspace's
// packages/intl. Any type error fails it.
function assertDeclarations(what: string, project: string, effect: EffectPackage, packageDir: string): void {
  const checked = spawnSync(
    bin("tsrs"),
    ["--noEmit", "-p", project, ...CONSUMER_OPTIONS, "--listFiles", "--traceResolution"],
    { cwd: root, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 }
  );
  const lines = checked.stdout.split("\n");

  if (checked.error !== undefined || checked.status !== 0) {
    fail(
      `${what}: the type-check fails (${describeChildExit(checked)})\n${lines.filter((line) => / error TS\d+/u.test(line)).join("\n")}${checked.stderr}`
    );
  }

  const projectDir = realpathSync(dirname(project));
  const resolutions = effectResolutions(lines);
  const wrong = resolutions.filter((resolution) => !reachesEffect(resolution, effect));
  const fromConsumer = resolutions.filter(
    ({ from }) => inside(from, projectDir) && !from.includes(`${sep}node_modules${sep}`)
  );
  const fromPackage = resolutions.filter(({ from }) => inside(from, packageDir));
  const throughExports = resolutions.some(({ lines: trace }) =>
    trace.some((line) => line.startsWith("Using 'exports' subpath"))
  );

  if (wrong.length > 0 || fromConsumer.length === 0 || fromPackage.length === 0 || !throughExports) {
    fail(
      [
        `${what}: the type-checker's effect resolutions: ${String(resolutions.length)}, ${String(fromConsumer.length)} from the consumer and ${String(fromPackage.length)} from the packed package, ${throughExports ? "through" : "none through"} effect's exports; each must reach ${effect.dir} at ${String(effect.version)} through effect's exports, not a \`paths\` alias. Wrong:`,
        ...wrong.map(
          ({ specifier, from, resolved }) => `  ${specifier} from ${from}: ${resolved ?? "unresolved"}`
        ),
      ].join("\n")
    );
  }

  const files = lines.filter((line) => line.startsWith(sep) && DECLARATION.test(line));
  const effectFiles = files.filter((file) => file.includes(`${sep}node_modules${sep}effect${sep}`));
  const effectStrays = effectFiles.filter((file) => !inside(file, effect.dir));
  const workspacePackage = realpathSync(packageSource);
  const packageFiles = files.filter((file) => inside(file, packageDir));
  const packageStrays = files.filter(
    (file) => inside(file, workspacePackage) && !file.includes(`${sep}node_modules${sep}`)
  );

  if (
    effectFiles.length === 0 ||
    effectStrays.length > 0 ||
    packageFiles.length === 0 ||
    packageStrays.length > 0
  ) {
    fail(
      `${what}: the program reads ${String(effectFiles.length)} effect declarations (${String(effectStrays.length)} outside ${effect.dir}) and ${String(packageFiles.length)} of the packed package (${String(packageStrays.length)} from the workspace's):\n${[...effectStrays, ...packageStrays].join("\n")}`
    );
  }

  process.stdout.write(
    `${what}: the type-check passes; ${String(resolutions.length)} effect resolutions (${String(fromConsumer.length)} from the consumer, ${String(fromPackage.length)} from the packed package) reach effect ${String(effect.version)} through its exports, and the program's ${String(effectFiles.length)} effect declarations are that copy's\n`
  );
}

// Every module specifier a declaration file names, in either quote style: `from` clauses (imports, type imports and
// re-exports alike), side-effect imports (`import "…";`), `import("…")` types, `require("…")` in an `import … =`,
// module augmentations (`declare module "…"`, at the top level or inside `declare global` or a namespace), and
// `/// <reference path|types="…" />`. Each is the literal's text as written: it runs to the quote that opened it, so a
// specifier may hold the other quote, and an escape (a line continuation too) is read as part of it, to be decoded
// (specifierName). TypeScript 7's package has no JS API to read them with (`ts.preProcessFile`), so this reads the
// text: a string literal type that reads as one of these is checked as a specifier too, a false alarm at worst, and no
// specifier is missed.
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bdeclare\s+module\s+|<reference\s+(?:path|types)\s*=\s*)(["'])((?:(?!\1)[^\n\\]|\\(?:\r\n|[\s\S]))+)\1/gu;

function declarationSpecifiers(text: string): ReadonlyArray<string> {
  return [...text.matchAll(SPECIFIER)].flatMap(([, , specifier]) =>
    specifier === undefined ? [] : [specifier]
  );
}

// A string literal's escapes, as JavaScript reads them: `\u{…}`, `\uXXXX`, `\xXX`, a line continuation (which reads as
// nothing), the single-character escapes, and any other escaped character as itself (`\'`, `\"`, `\\`).
const ESCAPE =
  /\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|[\n\r\u2028\u2029]|([\s\S]))/gu;

const SINGLE_ESCAPES = new Map([
  ["0", "\0"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
]);

// The module name a specifier's literal text spells, the one TypeScript resolves: tsrs may write a module path's
// characters as escapes, and a source may spell its own that way. A `\u{…}` past the last code point is no escape
// JavaScript reads, and stays as written, so the name matches no file.
function specifierName(literal: string): string {
  return literal.replaceAll(
    ESCAPE,
    (escape, codePoint?: string, unit?: string, byte?: string, other?: string) => {
      const hex = codePoint ?? unit ?? byte;

      if (hex !== undefined) {
        const value = Number.parseInt(hex, 16);

        return value <= 0x10_ff_ff ? String.fromCodePoint(value) : escape;
      }

      return other === undefined ? "" : (SINGLE_ESCAPES.get(other) ?? other);
    }
  );
}

const PUBLIC_SUBPATHS = new Set(
  Object.keys(manifest.exports)
    .filter((subpath) => !subpath.startsWith("./internal/"))
    .map((subpath) => `${manifest.name}${subpath.slice(1)}`)
);

// Why a specifier in an emitted declaration file is no portable one, or `undefined` when it is, judged on the name it
// spells (specifierName). Install paths are refused first, relative ones included (a `../node_modules/…/dist/<chunk>`
// is relative): any `node_modules` or `.pnpm` segment, an absolute path, the package by anything but a public subpath,
// or any package's `dist/` by path. A relative specifier left over must name another of the consumer's own emitted
// declarations, one TypeScript resolves it to (declarationsOf).
function strayReason(specifier: string, file: string, emitted: ReadonlySet<string>): string | undefined {
  const name = specifierName(specifier);

  if (/(?:^|\/)(?:node_modules|\.pnpm)(?:\/|$)/u.test(name) || isAbsolute(name)) {
    return "a path into an install";
  }
  if (name === manifest.name || name.startsWith(`${manifest.name}/`)) {
    return PUBLIC_SUBPATHS.has(name) ? undefined : "not a public subpath of the package";
  }
  if (!name.startsWith(".")) {
    return /(?:^|\/)dist(?:\/|$)/u.test(name) ? "a package's dist by path" : undefined;
  }

  return declarationsOf(name, dirname(file)).some((path) => emitted.has(path))
    ? undefined
    : "not one of the consumer's own emitted declarations";
}

// A module file's extension, with its module kind (`m`, `c` or none) when the extension carries one.
const MODULE_EXTENSION = /\.(?:([cm]?)[jt]s|[jt]sx)$/u;

// A relative specifier that names a directory: one ending in `/`, or whose last segment is `.` or `..`.
const DIRECTORY = /(?:^|\/)\.{0,2}$/u;

// The declaration files a relative specifier can resolve to from a file in `from`, as TypeScript resolves one under the
// fixture's Bundler resolution: a directory to its `index.d.ts` only (`resolve` drops a trailing `/`, so this reads the
// specifier as written); a declaration path as written; a module path to the one declaration kind its extension maps
// to (`.js`, `.jsx`, `.ts` and `.tsx` to `.d.ts`, `.mjs` and `.mts` to `.d.mts`, `.cjs` and `.cts` to `.d.cts`), so
// `./shape.mjs` names `shape.d.mts` and never `shape.d.ts`, then, as TypeScript tries next, the path as a directory's
// `index.d.ts` (`shape.mjs/index.d.ts`); a path without an extension to its `.d.ts`, or its directory's `index.d.ts`.
function declarationsOf(specifier: string, from: string): ReadonlyArray<string> {
  const path = resolve(from, specifier);
  const index = join(path, "index.d.ts");

  if (DIRECTORY.test(specifier)) {
    return [index];
  }
  if (DECLARATION.test(path)) {
    return [path];
  }

  const extension = MODULE_EXTENSION.exec(path);

  return extension === null
    ? [`${path}.d.ts`, index]
    : [`${path.slice(0, extension.index)}.d.${extension[1] ?? ""}ts`, index];
}

// The declarations an emitted file must hold: each line as the compiler writes it, naming the public type the export's
// inferred type reaches.
type EmitExpectation = { readonly file: string; readonly lines: ReadonlyArray<string> };

// A consumer's declaration emit, as a library that exports its code would publish it: it compiles (TS2883 refuses a type
// it can only name through a private chunk), every specifier any emitted file names is portable (strayReason), and each
// expected export names the public type it must.
function assertEmit(
  what: string,
  project: string,
  out: string,
  expected: ReadonlyArray<EmitExpectation>
): void {
  run(
    bin("tsrs"),
    [
      "-p",
      project,
      ...CONSUMER_OPTIONS,
      "--noEmit",
      "false",
      "--declaration",
      "--emitDeclarationOnly",
      "--declarationMap",
      "false",
      "--outDir",
      out,
    ],
    root,
    {}
  );
  const emitted = new Set(
    readdirSync(out, { recursive: true, encoding: "utf8" })
      .filter((file) => DECLARATION.test(file))
      .map((file) => join(out, file))
  );
  const strays = [...emitted].flatMap((file) =>
    declarationSpecifiers(readFileSync(file, "utf8")).flatMap((specifier) => {
      const reason = strayReason(specifier, file, emitted);

      return reason === undefined ? [] : [`${file.slice(out.length + 1)}: "${specifier}", ${reason}`];
    })
  );
  const missing = expected.flatMap(({ file, lines }) => {
    const path = join(out, file);
    const written = new Set(existsSync(path) ? readFileSync(path, "utf8").split("\n") : []);

    return lines.filter((line) => !written.has(line)).map((line) => `${file}: ${line}`);
  });

  if (emitted.size === 0 || strays.length > 0 || missing.length > 0) {
    fail(
      [
        `${what}: the declaration emit wrote ${String(emitted.size)} files.`,
        ...(strays.length > 0 ? ["Specifiers that are no public subpath or own file:", ...strays] : []),
        ...(missing.length > 0 ? ["Expected declarations it lacks:", ...missing] : []),
      ].join("\n")
    );
  }

  process.stdout.write(
    `${what}: the declaration emit's ${String(emitted.size)} files name only public subpaths and their own files, and its ${String(expected.reduce((count, { lines }) => count + lines.length, 0))} expected declarations name their public types\n`
  );
}

// Wrappers over `/effect`'s public API whose types the compiler infers, as a library on the package writes them, in a
// program of their own (a source beside them that imports `/core` would let the compiler name the chunk's types through
// it, hiding an `/effect` that does not), under `src/` with the package reached through node_modules and its exports,
// as public-surface.test.ts's consumer emit lays a consumer out.
const EFFECT_WRAPPERS = [
  'import * as Effect from "effect/Effect";',
  `import { CurrentIntl } from "${manifest.name}/effect";`,
  "",
  "export const currentTranslator = Effect.gen(function* () {",
  "  return yield* CurrentIntl;",
  "});",
  'export const greet = (name: string) => Effect.map(currentTranslator, (intl) => intl.t("Hi {name}", { name }));',
  "export const intlLayer = (options: Parameters<typeof CurrentIntl.layer>[0]) => CurrentIntl.layer(options);",
  "",
].join("\n");

// Each wrapper's declaration as tsrs writes it when `/effect` names its types through public subpaths (the instance
// through `/core`, the service through `/effect`).
const EFFECT_WRAPPER_DECLARATIONS: ReadonlyArray<EmitExpectation> = [
  {
    file: "wrappers.d.ts",
    lines: [
      `import { CurrentIntl } from "${manifest.name}/effect";`,
      `export declare const currentTranslator: Effect.Effect<import("${manifest.name}/core").IntlInstance, never, CurrentIntl>;`,
      "export declare const greet: (name: string) => Effect.Effect<string, never, CurrentIntl>;",
      'export declare const intlLayer: (options: Parameters<typeof CurrentIntl.layer>[0]) => import("effect/Layer").Layer<CurrentIntl, never, never>;',
    ],
  },
];

function effectConsumer(tarball: string, version: string, scratch: string): void {
  const dir = installEffectConsumer(tarball, version, scratch);
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "wrappers.ts"), EFFECT_WRAPPERS);
  // The type-check over the consumer and its wrappers alike; the emit over the wrappers alone.
  writeFileSync(
    join(dir, "tsconfig.drift.json"),
    `${JSON.stringify({ extends: "./tsconfig.json", include: ["*.ts", "src"] })}\n`
  );
  writeFileSync(
    join(dir, "tsconfig.emit.json"),
    `${JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { rootDir: "src" }, include: ["src"] })}\n`
  );
  const effect = assertEffectConsumer(dir);
  assertEffectAt("effect consumer", effect, version);
  assertDeclarations(
    "effect consumer",
    join(dir, "tsconfig.drift.json"),
    effect,
    realpathSync(join(dir, "node_modules", manifest.name))
  );
  assertEmit(
    "effect consumer",
    join(dir, "tsconfig.emit.json"),
    tempDir("intl-drift-emit-", scratch),
    EFFECT_WRAPPER_DECLARATIONS
  );
}

// The fixture's exports whose inferred types reach the package, as tsrs declares them through public subpaths.
const UI_DECLARATIONS: ReadonlyArray<EmitExpectation> = [
  { file: "src/app.d.ts", lines: [`    readonly intl: import("${manifest.name}/core").IntlConfig;`] },
  {
    file: "src/intl/adapter.d.ts",
    lines: [
      `import type { ServerAdapter } from "${manifest.name}/core";`,
      "export declare const makeAdapter: () => Effect.Effect<ServerAdapter, CatalogNotCompiled, never>;",
    ],
  },
];

// The fields of Playwright's JSON report the probe reads.
type PlaywrightSuite = {
  readonly specs?: ReadonlyArray<{
    readonly title?: string;
    readonly tests?: ReadonlyArray<{
      readonly expectedStatus?: string;
      readonly results?: ReadonlyArray<{ readonly status?: string }>;
    }>;
  }>;
  readonly suites?: ReadonlyArray<PlaywrightSuite>;
};

// Every test of a report: its spec's title, the status it was expected to end with (`test.fail()` expects `failed`, and
// Playwright then reports the failure as `expected`), and each result's actual status.
type PlaywrightTest = {
  readonly title: string;
  readonly expectedStatus: string;
  readonly results: ReadonlyArray<string>;
};

function playwrightTests(suites: ReadonlyArray<PlaywrightSuite>): ReadonlyArray<PlaywrightTest> {
  return suites.flatMap((suite) => [
    ...(suite.specs ?? []).flatMap(({ title, tests }) =>
      (tests ?? []).map(({ expectedStatus, results }) => ({
        title: String(title),
        expectedStatus: String(expectedStatus),
        results: (results ?? []).map(({ status }) => String(status)),
      }))
    ),
    ...playwrightTests(suite.suites ?? []),
  ]);
}

// tests/ui.spec.ts against the copy's production build. Playwright exits 0 when every test it collected skipped or
// failed as `test.fail()` expected, so its JSON report is read back: at least one test, each expected to pass, with at
// least one result, every one of which passed.
function assertUiSpecs(dir: string, scratch: string): void {
  const report = join(tempDir("intl-drift-playwright-", scratch), "report.json");
  run(bin("playwright"), ["test", "tests/ui.spec.ts", "--reporter=list,json"], root, {
    INTL_FIXTURE_RUNTIME: "packed",
    INTL_FIXTURE_SERVER: "prod",
    // playwright.config.ts serves the effect/ui fixture from this directory, and no other fixture, when it is set.
    INTL_UI_FIXTURE_DIR: dir,
    PLAYWRIGHT_JSON_OUTPUT_NAME: report,
  });
  // SAFETY: Playwright's JSON reporter's output; a field it lacks reads as absent and fails the check below.
  const { suites } = JSON.parse(readFileSync(report, "utf8")) as {
    readonly suites?: ReadonlyArray<PlaywrightSuite>;
  };
  const tests = playwrightTests(suites ?? []);
  const notPassed = tests.filter(
    ({ expectedStatus, results }) =>
      expectedStatus !== "passed" || results.length === 0 || results.some((status) => status !== "passed")
  );

  if (tests.length === 0 || notPassed.length > 0) {
    fail(
      `ui: tests/ui.spec.ts ran ${String(tests.length)} tests, not all expected to pass and passed:\n${notPassed
        .map(
          ({ title, expectedStatus, results }) =>
            `${title}: expected ${expectedStatus}, got ${results.join(", ") || "no result"}`
        )
        .join("\n")}`
    );
  }

  process.stdout.write(`ui: tests/ui.spec.ts passes all ${String(tests.length)} tests\n`);
}

function ui(tarball: string, version: string, scratch: string, cacheScratch: string): void {
  const { command, prepare } = BUILDS.ui;
  const dir = copyFixture("ui", "intl-ui-drift-", cacheScratch);
  const packageDir = join(dir, "node_modules", manifest.name);
  unpack(tarball, packageDir);
  prepare?.(dir);
  const packageDist = dirname(fileURLToPath(resolveFrom(dir, `${manifest.name}/ui`)));

  if (!packageDist.startsWith(`${packageDir}${sep}`)) {
    fail(`ui: ${manifest.name}/ui resolves to ${packageDist}, not the packed copy in ${packageDir}`);
  }

  const effect = assertOneEffect("ui", dir, packageDist);
  assertEffectAt("ui", effect, version);
  assertDeclarations("ui", join(dir, "tsconfig.json"), effect, realpathSync(packageDir));
  assertEmit("ui", join(dir, "tsconfig.json"), tempDir("intl-drift-emit-", scratch), UI_DECLARATIONS);
  const [file, ...args] = command;
  run(file, args, dir, { INTL_FIXTURE_RUNTIME: "packed", INTL_FIXTURE_SERVER: "prod" });
  assertUiSpecs(dir, scratch);
}

runFixtureChecks(() => {
  const [probe, tarball, version, scratch, cacheScratch] = process.argv.slice(2);

  if (tarball === undefined || version === undefined || scratch === undefined || cacheScratch === undefined) {
    fail("usage: effect-drift-probe.ts effect-consumer|ui <tarball> <version> <scratch> <cache scratch>");
  } else if (probe === "effect-consumer") {
    effectConsumer(tarball, version, scratch);
  } else if (probe === "ui") {
    ui(tarball, version, scratch, cacheScratch);
  } else {
    fail(`unknown probe ${String(probe)}`);
  }
});
