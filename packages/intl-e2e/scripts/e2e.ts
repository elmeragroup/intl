// Builds the three fixtures per pass, then runs the Playwright gates on that pass's builds; the linked pass also runs them
// on the dev servers (with the dev-loop specs; the effect/ui fixture has none) and proves a missing PO fails each build.
// Only ports 3020 (Next), 3021 (Start) and 3022 (effect/ui) are the fixtures', so two passes' servers cannot run side by
// side. The linked pass consumes the
// workspace-linked package, as the apps do. The packed pass installs `pnpm pack` of packages/intl, the one tarball, into
// each fixture as a real copy, as npm users get it: bundlers treat an installed package differently from a linked one
// (Vite's SSR externalizes it), and a file missing from the tarball fails there. The packed pass also runs the Effect
// consumer (effect/server.ts) on a full install of the tarball in a directory of its own, and type-checks the tools'
// declarations in a consumer without `effect`, and runs the agent loop's commands (the to-do list, `apply`, `explain agents`)
// on the packed executable.
import type { SpawnSyncReturns } from "node:child_process";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import workspaceManifest from "../../../package.json" with { type: "json" };
import manifest from "../../intl/package.json" with { type: "json" };

const RUNTIMES = ["linked", "packed"] as const;
const FIXTURES = ["next", "start", "ui"] as const;
type Fixture = (typeof FIXTURES)[number];
const root = fileURLToPath(new URL("../", import.meta.url));
// The package's workspace source, and a runtime and a tools module of it every fixture resolves.
const packageSource = fileURLToPath(new URL("../../intl/", import.meta.url));
const PROBES = ["/react", "/ui", "/vite"] as const;
const bin = (name: string) => fileURLToPath(new URL(`../node_modules/.bin/${name}`, import.meta.url));
const fixtureDir = (fixture: string) => `${root}fixtures/${fixture}`;
const installed = (fixture: string) => `${fixtureDir(fixture)}/node_modules/${manifest.name}`;
const effectConsumer = fileURLToPath(new URL("../effect/", import.meta.url));
const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));

function run(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string>>
): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

// A leftover copy would turn later linked runs, and the fixtures' type-check, into packed ones.
function uninstallPacked(): void {
  FIXTURES.forEach((fixture) => {
    rmSync(installed(fixture), { recursive: true, force: true });
  });
}

// The fields of the package.json `pnpm pack` wrote into an archive that the packed pass reads.
type PackedManifest = {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
};

// An archive's contents as a real directory, with the third-party dependencies its own manifest declares (as an
// install of the archive would) linked to the workspace's copies. A dependency the archive's manifest lost is not
// linked, so its absence fails.
function unpack(tarball: string, target: string): PackedManifest {
  mkdirSync(target, { recursive: true });
  run("tar", ["-xzf", tarball, "-C", target, "--strip-components=1"], root, {});
  // SAFETY: the package.json `pnpm pack` wrote into the archive; a field it lacks reads as absent.
  const packed = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as PackedManifest;

  Object.keys(packed.dependencies ?? {}).forEach((name) => linkFromPackage(target, name));

  return packed;
}

// A package of the package's own install, linked into a directory's node_modules under its name.
function linkFromPackage(dir: string, name: string): void {
  const link = join(dir, "node_modules", name);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(realpathSync(join(packageSource, "node_modules", name)), link);
}

// The package's `pnpm pack` archive, in `packDir`.
function pack(packDir: string): string {
  const tarball = join(packDir, "intl.tgz");
  run("pnpm", ["pack", "--out", tarball], packageSource, {});

  return tarball;
}

// The tarball's contents as a real directory in each fixture, its dependencies linked. Peers (react, next, the router,
// vite) resolve through this package as the fixtures' own do. Returns the packed manifest.
function installPacked(tarball: string): PackedManifest {
  return FIXTURES.map((fixture) => unpack(tarball, installed(fixture)))[0] ?? {};
}

// The peers the archive must keep optional, so an app that never imports a subpath needing one installs nothing more:
// `effect`, which only `/effect` needs, `react`, which neither `/core` nor `/effect` does, and `vite` and `vitest`,
// which only the tools' `/vite` and `/vitest` do. The Effect consumer below installs `effect` as an app that uses
// `/effect` does, which would hide a peer that is no longer optional; it never installs `react`, so its run shows `/core`
// and `/effect` load without it, but not whether an installer would add it. Only the manifest shows that, for all four.
const OPTIONAL_PEERS = ["effect", "react", "vite", "vitest"] as const;

// What the tools' build bundles (packages/intl/tsdown.config.ts): never a dependency of the archive, whose install
// would then add `effect` (@effect/platform-node-shared requires it as a peer) to every app.
const BUNDLED = ["effect", "@effect/platform-node-shared"] as const;

// Each peer in OPTIONAL_PEERS is a declared peer, marked optional, and in neither `dependencies` nor
// `optionalDependencies`.
function assertOptionalPeers(packed: PackedManifest): void {
  const listed = BUNDLED.filter(
    (name) => packed.dependencies?.[name] !== undefined || packed.optionalDependencies?.[name] !== undefined
  );

  if (listed.length > 0) {
    process.stderr.write(`packed package: it installs what the tools bundle: ${listed.join(", ")}\n`);
    process.exit(1);
  }

  OPTIONAL_PEERS.forEach((name) => {
    const optional =
      packed.peerDependencies?.[name] !== undefined &&
      packed.peerDependenciesMeta?.[name]?.optional === true &&
      packed.dependencies?.[name] === undefined &&
      packed.optionalDependencies?.[name] === undefined;

    if (!optional) {
      process.stderr.write(`packed package: it does not keep ${name} an optional peer\n`);
      process.exit(1);
    }
  });
}

// A new directory under `parent` (the system's temp dir unless given), removed by an exit handler when the process
// exits normally or through process.exit, as every early exit here does (process.exit skips finally blocks). A signal
// that kills the process runs no exit handler, so it can leave the directory behind: under .cache that is gitignored,
// its name is unique, so it never meets a later run's, and the package's `clean` script removes it.
function tempDir(prefix: string, parent = tmpdir()): string {
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, prefix));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

  return dir;
}

// A setting as pnpm reads it in a directory.
function pnpmConfig(cwd: string, key: string): string {
  return execFileSync("pnpm", ["config", "get", key], { cwd, encoding: "utf8" }).trim();
}

// The release age the workspace installs under (pnpm-workspace.yaml's `minimumReleaseAge`), which a directory outside
// the workspace does not read: each consumer's install keeps it, so it resolves no release younger than the workspace
// would.
function minimumReleaseAge(): string {
  const age = pnpmConfig(workspaceRoot, "minimumReleaseAge");

  if (!/^\d+$/u.test(age)) {
    process.stderr.write(`pnpm reads no minimumReleaseAge in the workspace (got ${JSON.stringify(age)})\n`);
    process.exit(1);
  }

  return age;
}

// The exact versions exempt from the release age (pnpm-workspace.yaml's `minimumReleaseAgeExclude`) as pnpm reads them
// in a directory, as compact JSON text (`[]` when the setting is absent), which is also a YAML flow sequence. A consumer
// installs under the workspace's exemptions too, or a pin the workspace takes before it clears the age (the catalog's
// `effect`) would not resolve there. The text is pnpm's own reading of the setting, so it is compared, never narrowed.
function minimumReleaseAgeExclude(cwd: string): string {
  const excluded = pnpmConfig(cwd, "minimumReleaseAgeExclude");

  return excluded === "undefined" ? "[]" : JSON.stringify(JSON.parse(excluded));
}

// The `effect` version the default catalog pins, as pnpm parses the catalog, which the consumer installs beside the
// package as an app on `/effect` does.
function catalogEffect(): string {
  const version = pnpmConfig(workspaceRoot, "catalog.effect");

  if (!/^\d+\.\d+\.\d+$/u.test(version)) {
    process.stderr.write(`the workspace's catalog pins no exact effect (got ${JSON.stringify(version)})\n`);
    process.exit(1);
  }

  return version;
}

// The workspace's base options, without the `elmera-source` condition (the command line drops it, as the fixtures'
// type-check does) and without Node's types unless given: the packed declarations are what is under test, their
// dependencies' included (`skipLibCheck: false`).
function consumerTsconfig(types: ReadonlyArray<string>): string {
  return `${JSON.stringify({
    extends: join(workspaceRoot, "tooling/typescript/base.json"),
    compilerOptions: {
      target: "es2022",
      lib: ["ESNext", "DOM"],
      types,
      verbatimModuleSyntax: true,
      erasableSyntaxOnly: true,
      skipLibCheck: false,
    },
    include: ["*.ts"],
  })}\n`;
}

// The Effect consumer's own directory, as an app that installs the package and `effect`, without React: a full install
// of the tarball and the catalog's `effect` by pnpm, the whole tree from the registry as an app gets it (without
// @schummar/icu-type-parser the type-check would accept any ICU argument, and without the tools' dependencies
// `loadCatalog` would not load), the release age and its exemptions kept. The consumer and its nb.po beside it,
// compiled when it runs. Outside the workspace, so nothing else resolves.
function installEffectConsumer(tarball: string): string {
  const dir = tempDir("intl-effect-");
  copyFileSync(join(effectConsumer, "server.ts"), join(dir, "server.ts"));
  copyFileSync(join(effectConsumer, "nb.po"), join(dir, "nb.po"));
  // The workspace's pnpm, not whichever one the machine falls back to outside the workspace.
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ private: true, type: "module", packageManager: workspaceManifest.packageManager })}\n`
  );
  const workspaceAge = minimumReleaseAge();
  const workspaceExclude = minimumReleaseAgeExclude(workspaceRoot);
  writeFileSync(
    join(dir, "pnpm-workspace.yaml"),
    `minimumReleaseAge: ${workspaceAge}\nminimumReleaseAgeExclude: ${workspaceExclude}\n`
  );
  const age = pnpmConfig(dir, "minimumReleaseAge");
  const exclude = minimumReleaseAgeExclude(dir);

  if (age !== workspaceAge) {
    process.stderr.write(`effect consumer: pnpm reads minimumReleaseAge ${age} in ${dir}\n`);
    process.exit(1);
  }
  if (exclude !== workspaceExclude) {
    process.stderr.write(`effect consumer: pnpm reads minimumReleaseAgeExclude ${exclude} in ${dir}\n`);
    process.exit(1);
  }

  run("pnpm", ["add", tarball, `effect@${catalogEffect()}`], dir, {});
  writeFileSync(join(dir, "tsconfig.json"), consumerTsconfig([]));

  return dir;
}

// The URL Node resolves a specifier to from a directory.
function resolveFrom(cwd: string, specifier: string): string {
  return execFileSync(
    process.execPath,
    ["--input-type=module", "--eval", `console.log(import.meta.resolve(${JSON.stringify(specifier)}))`],
    { cwd, encoding: "utf8" }
  ).trim();
}

// Whether Node reports a specifier missing from a directory. Any other failure is not evidence of absence.
function missingFrom(cwd: string, specifier: string): boolean {
  return spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", `import.meta.resolve(${JSON.stringify(specifier)})`],
    { cwd, encoding: "utf8" }
  ).stderr.includes("ERR_MODULE_NOT_FOUND");
}

// The packed `/effect`, `/core` and `/compile`, as a consumer gets them: `react` is missing from the consumer and from
// the package as installed (pnpm's real path for it, where its own dependencies resolve), so the run below proves
// nothing it loads reaches React; one `effect` for the consumer and the package (a second copy would hold its own
// Context); its declarations type-check the consumer; and two overlapping requests get their own locale, from catalogs
// `/compile`'s `loadCatalog` compiled from nb.po.
function assertEffectConsumer(dir: string): void {
  const packageDist = join(realpathSync(join(dir, "node_modules", manifest.name)), "dist");
  const reactFrom = [dir, packageDist].find((cwd) => !missingFrom(cwd, "react"));

  if (reactFrom !== undefined) {
    process.stderr.write(`effect consumer: react is not missing from ${reactFrom}\n`);
    process.exit(1);
  }

  // Node loads a module once per real path, so one `effect` is one URL.
  const consumerEffect = resolveFrom(dir, "effect/Effect");
  const packageEffect = resolveFrom(packageDist, "effect/Effect");

  if (consumerEffect !== packageEffect) {
    process.stderr.write(
      `effect consumer: effect resolves to ${consumerEffect} and, from the package, ${packageEffect}\n`
    );
    process.exit(1);
  }

  run(bin("tsrs"), ["--noEmit", "-p", dir, "--customConditions", "null"], root, {});
  const answered = execFileSync(process.execPath, ["server.ts"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();

  if (answered !== JSON.stringify(["Hei, Ada", "Hello, Ada"])) {
    process.stderr.write(`effect consumer: the nb and en requests answered ${answered}\n`);
    process.exit(1);
  }

  process.stdout.write(
    `effect consumer, packed package without react: nb and en requests answer ${answered}\n`
  );
}

// The tools' declarations as a consumer without `effect` reads them: the packed package as a real copy with its
// dependencies linked, and `vite`, the one peer whose types `/vite` names, linked from the workspace. Each of `/vite`,
// `/next/plugin` and `/compile` is used typed, `/po` is referenced and both `*.po` import forms typed as `Catalog`, and `skipLibCheck: false` checks every declaration they reach, so a
// declaration that named `effect` (the tools bundle it, and the consumer has none), `next` or `vitest` fails here.
function assertToolsDeclarations(tarball: string): void {
  const dir = tempDir("intl-declarations-");
  unpack(tarball, join(dir, "node_modules", manifest.name));
  linkFromPackage(dir, "vite");

  if (!missingFrom(dir, "effect")) {
    process.stderr.write(`tools declarations: effect is not missing from ${dir}\n`);
    process.exit(1);
  }

  // Vite's own declarations reference Node's, linked as `vite` is.
  linkFromPackage(dir, "@types/node");
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ private: true, type: "module" })}\n`);
  writeFileSync(join(dir, "tsconfig.json"), consumerTsconfig(["node"]));
  writeFileSync(
    join(dir, "config.ts"),
    [
      // The `*.po` module types, referenced as the README tells an app to: without po.d.ts in the archive the
      // reference fails (TS2688), and each import form must give a `Catalog`, never `any`.
      '/// <reference types="@elmeragroup/intl/po" />',
      'import type { Catalog } from "@elmeragroup/intl/core";',
      'import { compileCatalog, loadCatalog } from "@elmeragroup/intl/compile";',
      'import nb from "./nb.po";',
      'import en from "./nb.po?source";',
      'import { withIntl } from "@elmeragroup/intl/next/plugin";',
      'import { intl, intlCatalogs } from "@elmeragroup/intl/vite";',
      'import type { Plugin } from "vite";',
      "",
      'const loaded = loadCatalog("nb.po");',
      'export const catalog: Catalog | undefined = loaded._tag === "Compiled" ? loaded.catalog : undefined;',
      'export const compiled = compileCatalog("", "nb")._tag;',
      "export const plugins: ReadonlyArray<Plugin> = [...intl(), intlCatalogs()];",
      "export const nextConfig = withIntl({}, { dir: import.meta.dirname });",
      "export const catalogs: { readonly nb: Catalog; readonly en: Catalog } = { nb, en };",
      "// @ts-expect-error a compiled catalog is a Catalog, not any",
      "export const notAny: number = nb;",
      "// @ts-expect-error the source catalog too",
      "export const sourceNotAny: number = en;",
      "",
    ].join("\n")
  );
  run(bin("tsrs"), ["--noEmit", "-p", dir, "--customConditions", "null"], root, {});
  process.stdout.write(
    "tools declarations: /vite, /next/plugin, /compile and /po type-check without effect\n"
  );
}

// The effect/ui fixture's `effect`: @elmeragroup/intl's own install, linked into the node_modules of the fixture (or of
// a copy of it) as an app installs the peer beside the package. Not a dependency of this package, whose node_modules
// every fixture resolves through. The packed copy in the fixture resolves the same link, the linked package its own
// install: one real path.
function linkUiEffect(dir: string): void {
  rmSync(join(dir, "node_modules", "effect"), { recursive: true, force: true });
  linkFromPackage(dir, "effect");
}

// One `effect` for the effect/ui fixture and the package it resolves, in either pass: a second copy would hold its own
// Context and Schema identities, and Node loads a module once per real path.
function assertOneEffect(runtime: (typeof RUNTIMES)[number]): void {
  const packageDist = dirname(fileURLToPath(resolveFrom(fixtureDir("ui"), `${manifest.name}/ui`)));
  const fixtureEffect = resolveFrom(fixtureDir("ui"), "effect/Effect");
  const packageEffect = resolveFrom(packageDist, "effect/Effect");

  if (fixtureEffect !== packageEffect) {
    process.stderr.write(
      `ui, ${runtime} packages: effect resolves to ${fixtureEffect} and, from the package, ${packageEffect}\n`
    );
    process.exit(1);
  }
}

// The effect/ui fixture's literals, as `extract` finds them from its source into a catalog it creates: a check that
// passes on a hand-written PO proves no more than the PO, since `extract` is add-only. The keys are written here by
// hand, from the fixture's views.
const UI_MESSAGES = [
  "Add one",
  "Clicked {count, plural, one {# time} other {# times}}",
  "Customer portal",
  "Due {due, date, short} at {due, time, clock}",
  "Hi {name}, you owe {total, number, price}",
] as const;

// The files of a fixture's project as git selects them, relative to the fixture: tracked and untracked alike, but
// nothing .gitignore excludes (what an install, a build, a type-check or a test run wrote, and local files such as
// .env). Git lists from the workspace root, with the fixture as its pathspec: run in the fixture under a GIT_DIR with
// no GIT_WORK_TREE (as in a git hook), git takes the fixture for the work tree's root and skips the .gitignore files
// above it, which ignore the fixtures' build output. It prints each path from the workspace root, so the fixture's
// prefix is cut. No git fails the run (execFileSync throws, with git's stderr passed through): a guessed selection
// could copy what a build wrote, or miss source.
function listFixtureFiles(fixture: Fixture): ReadonlyArray<string> {
  const prefix = `${relative(workspaceRoot, fixtureDir(fixture))}/`;
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", prefix],
    { cwd: workspaceRoot, encoding: "utf8" }
  );

  return listed
    .split("\0")
    .filter((file) => file !== "")
    .map((file) => file.slice(prefix.length));
}

// A copy of a fixture's project in a new directory, exactly the files listFixtureFiles selects as the working tree
// holds them: what the tools and the fixture's build see in the fixture. Each listed path is copied only when it is a
// regular file, a symbolic link as the file it points to, so the copy holds no link back into the fixture (deleting a
// file of the copy can never delete the fixture's) and nothing git did not list comes in through a linked or replaced
// directory. A listed path the working tree lacks (deleted, skip-worktree, or a dangling link) is skipped. The copy
// lives in this package's .cache (gitignored, and skipped by lint and format), so its modules resolve through this
// package's node_modules as the fixture's do, whatever the fixture comes to import, and at the fixture's depth, so a
// tsconfig's relative `paths` reach what the fixture's reach. What a fixture's own node_modules holds (the effect/ui
// fixture's `effect`) is its build's `prepare` to set up.
function copyFixture(fixture: Fixture, prefix: string): string {
  const dir = tempDir(prefix, join(root, ".cache"));
  listFixtureFiles(fixture).forEach((file) => {
    const source = join(fixtureDir(fixture), file);
    const target = join(dir, file);

    if (statSync(source, { throwIfNoEntry: false })?.isFile() === true) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
  });

  return dir;
}

// The fields of `elmera-intl check --json`'s report the extraction gate reads.
type CheckReport = {
  readonly schemaVersion?: number;
  readonly problems?: ReadonlyArray<{
    readonly code?: string;
    readonly file?: string;
    readonly key?: string;
  }>;
};

// `extract` into a copy of the fixture whose catalog is deleted, then the pass's `check --json` over what it wrote: the
// CLI's own reading of the catalog, keys decoded, rather than the PO's text. A fresh catalog holds every key untranslated,
// so the report must be exactly one TranslationMissing in src/intl/nb.po per key above, and nothing else: an extract that
// wrote nothing leaves CatalogMissing, a key it missed or invented changes the set. `check` exits 1 when it reports
// problems, as here; any other status (a crash is 2) fails the gate whatever it printed.
function assertUiExtract(executable: string, runtime: (typeof RUNTIMES)[number]): void {
  const dir = copyFixture("ui", "intl-ui-extract-");
  rmSync(join(dir, "src/intl/nb.po"));
  run(process.execPath, [executable, "extract"], dir, {});
  const checked = spawnSync(process.execPath, [executable, "check", "--json"], {
    cwd: dir,
    encoding: "utf8",
  });
  let report: CheckReport;
  try {
    // SAFETY: the CLI's JSON report (schemaVersion 1); a field it lacks reads as absent and fails the comparison below.
    report = JSON.parse(checked.stdout) as CheckReport;
  } catch {
    process.stderr.write(
      `ui, ${runtime} packages: check --json printed no report\n${checked.stdout}${checked.stderr}`
    );
    process.exit(1);
  }
  const reported = (report.problems ?? [])
    .map(({ code, file, key }) => JSON.stringify([code, file, key]))
    .toSorted();
  const expected = UI_MESSAGES.map((key) =>
    JSON.stringify(["TranslationMissing", "src/intl/nb.po", key])
  ).toSorted();

  if (
    checked.status !== 1 ||
    report.schemaVersion !== 1 ||
    JSON.stringify(reported) !== JSON.stringify(expected)
  ) {
    process.stderr.write(
      `ui, ${runtime} packages: after extract, check exits ${String(checked.status)} and reports ${JSON.stringify(reported)}\n${checked.stderr}`
    );
    process.exit(1);
  }

  process.stdout.write(`ui, ${runtime} packages: extract finds the ${String(reported.length)} literals\n`);
}

// A plain build behaves the same on either install, so the pass proves which copy it built against: the package's
// runtime and tools subpaths resolve inside the fixture exactly when packed.
function assertResolution(runtime: (typeof RUNTIMES)[number]): void {
  FIXTURES.forEach((fixture) => {
    PROBES.forEach((probe) => {
      const specifier = `${manifest.name}${probe}`;
      const url = resolveFrom(fixtureDir(fixture), specifier);
      const inFixture = fileURLToPath(url).startsWith(`${fixtureDir(fixture)}${sep}node_modules${sep}`);

      if (inFixture !== (runtime === "packed")) {
        process.stderr.write(`${fixture}: ${specifier} resolved to ${url} in the ${runtime} pass\n`);
        process.exit(1);
      }
    });
  });
}

// How a child process ended: its exit code, or the signal or spawn error that ended it instead.
function describeChildExit(result: SpawnSyncReturns<string>): string {
  if (result.error !== undefined) {
    return `spawn error: ${result.error.message}`;
  }
  if (result.signal !== null) {
    return `killed by ${result.signal}`;
  }

  return `exit ${String(result.status)}`;
}

// A Vite fixture's catalog and what its build prints without it: its intl plugin runs `elmera-intl check` before
// bundling, which starts a line with that file's path and CatalogMissing. A bundler's unresolved import of the PO would
// name the file too, without the check.
function viteMissingCatalog(path: string): FixtureBuild["missingCatalog"] {
  return { path, diagnostic: new RegExp(`^[ \\t]*${RegExp.escape(path)}: CatalogMissing\\b`, "mu") };
}

// Each fixture's production build: the command the pass runs in it, what its directory needs first if anything (in the
// fixture and in a copy of it alike), and the catalog the missing-catalog check deletes with the diagnostic the build
// owes that. One build per fixture, so the pass's builds and the missing-catalog check run the same command in the same
// setup.
type FixtureBuild = {
  readonly command: readonly [string, ...ReadonlyArray<string>];
  readonly prepare?: (dir: string) => void;
  readonly missingCatalog: { readonly path: string; readonly diagnostic: RegExp };
};

// A named type, not one inline on BUILDS: lint's anti-slop/no-known-value-widening refuses an inline mapped type there.
type FixtureBuilds = Readonly<Record<Fixture, FixtureBuild>>;

const BUILDS: FixtureBuilds = {
  next: {
    command: [bin("next"), "build"],
    // The Next build runs without `elmera-intl check` (a Next.js host app's build script runs it, as each pass does
    // before its builds), so what it owes is Turbopack's failure to resolve the import of the PO the loader rule
    // compiles: Next's wording, matched without its location line or anchors, which the floors job's older Next could
    // change.
    missingCatalog: { path: "intl/no.po", diagnostic: /Module not found: Can't resolve '\.\/no\.po'/u },
  },
  start: {
    command: [bin("vite"), "build"],
    missingCatalog: viteMissingCatalog("src/intl/nb.po"),
  },
  ui: {
    command: [bin("vite"), "build"],
    prepare: linkUiEffect,
    missingCatalog: viteMissingCatalog("src/intl/nb.po"),
  },
};

// A missing catalog must fail each fixture's build (R2-5), shown on a disposable copy of the fixture, so the check
// never touches the fixture's own catalog, however the run ends. Each copy is prepared as the linked pass's fixture is
// and builds with its PO first, so the failure without it is the PO's. The build must fail by exiting with a code, not
// by a signal or a spawn error (a killed build, or one whose output overflowed the buffer, prints a partial log that
// could still hold the diagnostic), and print the diagnostic its fixture's FixtureBuild owes the missing file.
function assertMissingCatalogFailsBuild(env: Readonly<Record<string, string>>): void {
  FIXTURES.forEach((fixture) => {
    const { command, prepare, missingCatalog } = BUILDS[fixture];
    const dir = copyFixture(fixture, `intl-${fixture}-build-`);
    prepare?.(dir);
    const [file, ...args] = command;
    // The pass's environment, as its production builds get it. The capture limit is 64 MiB: a production build's log
    // can pass spawnSync's default 1 MiB, which kills the build and fails it with ENOBUFS, and a build that passes this
    // limit fails the check below the same way.
    const build = () =>
      spawnSync(file, args, {
        cwd: dir,
        env: { ...process.env, ...env },
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
    const control = build();

    if (control.error !== undefined || control.status !== 0) {
      process.stderr.write(
        `${fixture}: the fixture's copy does not build with its PO (${describeChildExit(control)})\n${control.stdout}\n${control.stderr}`
      );
      process.exit(1);
    }

    rmSync(join(dir, missingCatalog.path));
    const result = build();
    const failedOnIt =
      result.error === undefined &&
      result.signal === null &&
      result.status !== null &&
      result.status !== 0 &&
      // Matched in each stream on its own, as the build printed it: joined, a stdout with no final newline takes the
      // line start from a diagnostic opening stderr, and a diagnostic split across the two would match though neither
      // printed it. Matched without colour: a build that colours its output (FORCE_COLOR, which Next honours even when
      // piped) splits the diagnostic's words with escape codes.
      [result.stdout, result.stderr].some((stream) =>
        missingCatalog.diagnostic.test(stripVTControlCharacters(stream))
      );

    if (!failedOnIt) {
      process.stderr.write(
        `${fixture}: a build without ${missingCatalog.path} did not fail on it (${describeChildExit(result)})\n${result.stdout}\n${result.stderr}`
      );
      process.exit(1);
    }

    process.stdout.write(
      `${fixture}: a build without ${missingCatalog.path} fails (${describeChildExit(result)})\n`
    );
    // Its check done, the copy goes now rather than at exit, so it is not held through the packed pass.
    rmSync(dir, { recursive: true, force: true });
  });
}

// The floor with no bundler (R2-5): a Node script compiles a fixture's PO through the pass's tools and renders it
// through the pass's runtime, both resolved from the fixture.
function assertNodeFloor(runtime: (typeof RUNTIMES)[number]): void {
  const script = [
    'import { loadCatalog } from "@elmeragroup/intl/compile";',
    'import { createIntl } from "@elmeragroup/intl/core";',
    'const loaded = loadCatalog("intl/no.po");',
    'if (loaded._tag !== "Compiled") throw loaded;',
    'console.log(createIntl({ locale: "no", catalog: loaded.catalog, timeZone: "UTC" }).t("Hello from a call"));',
  ].join("\n");
  const rendered = execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: fixtureDir("next"),
    encoding: "utf8",
  }).trim();

  if (rendered !== "Hei fra et kall") {
    process.stderr.write(`node floor, ${runtime} packages: rendered ${JSON.stringify(rendered)}\n`);
    process.exit(1);
  }

  process.stdout.write(`node floor, ${runtime} packages: loadCatalog renders "${rendered}"\n`);
}

// The agent loop's commands on the packed executable, against the Next fixture's catalog, which is fully translated:
// the to-do list shows no work, an empty patch applies nothing and leaves the catalog's bytes as they were, and
// `explain agents` prints the guide the archive ships, byte for byte the workspace's `docs/agents.md`.
function assertAgentCommands(executable: string, env: Readonly<Record<string, string>>): void {
  const cwd = fixtureDir("next");
  const catalog = join(cwd, "intl/no.po");
  const before = readFileSync(catalog, "utf8");
  const agent = (args: ReadonlyArray<string>, input = "") =>
    spawnSync(process.execPath, [executable, ...args], {
      cwd,
      input,
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
  const checks = [
    {
      what: "todo --json",
      spawned: agent(["todo", "--json"]),
      expected: `${JSON.stringify({ schemaVersion: 1, ok: true, problems: [], locales: { no: 0 } }, null, 2)}\n`,
    },
    {
      what: "apply - --json",
      spawned: agent(
        ["apply", "-", "--json"],
        JSON.stringify({ schemaVersion: 1, locale: "no", translations: {} })
      ),
      expected: `${JSON.stringify({ schemaVersion: 1, ok: true, problems: [], applied: [], unchanged: [], rejected: [] }, null, 2)}\n`,
    },
    {
      what: "explain agents",
      spawned: agent(["explain", "agents"]),
      expected: readFileSync(join(packageSource, "docs/agents.md"), "utf8"),
    },
  ];
  for (const { what, spawned, expected } of checks) {
    if (spawned.status !== 0 || spawned.stdout !== expected) {
      process.stderr.write(
        `packed elmera-intl ${what}: exit ${String(spawned.status)}\n${spawned.stdout}${spawned.stderr}\n`
      );
      process.exit(1);
    }
  }

  if (readFileSync(catalog, "utf8") !== before) {
    process.stderr.write("packed elmera-intl apply of an empty patch rewrote intl/no.po\n");
    process.exit(1);
  }

  process.stdout.write("packed elmera-intl: todo, apply and explain agents run\n");
}

uninstallPacked();
process.on("exit", uninstallPacked);
FIXTURES.forEach((fixture) => BUILDS[fixture].prepare?.(fixtureDir(fixture)));

for (const runtime of RUNTIMES) {
  if (runtime === "packed") {
    const packDir = tempDir("intl-pack-");
    const tarball = pack(packDir);
    assertOptionalPeers(installPacked(tarball));
    const consumer = installEffectConsumer(tarball);
    assertToolsDeclarations(tarball);
    rmSync(packDir, { recursive: true, force: true });
    assertEffectConsumer(consumer);
  }

  assertResolution(runtime);
  assertOneEffect(runtime);
  assertNodeFloor(runtime);
  const env = { INTL_FIXTURE_RUNTIME: runtime, INTL_FIXTURE_SERVER: "prod" };
  // The Next fixture checks through the CLI, as a Next.js host app's build script would; the Start fixture's Vite plugin checks.
  const pkg = runtime === "packed" ? `${installed("next")}/` : packageSource;
  run(process.execPath, [join(pkg, manifest.bin["elmera-intl"]), "check"], fixtureDir("next"), env);

  if (runtime === "packed") {
    assertAgentCommands(join(pkg, manifest.bin["elmera-intl"]), env);
  }

  assertUiExtract(
    join(runtime === "packed" ? `${installed("ui")}/` : packageSource, manifest.bin["elmera-intl"]),
    runtime
  );

  FIXTURES.forEach((fixture) => {
    const [file, ...args] = BUILDS[fixture].command;
    run(file, args, fixtureDir(fixture), env);
  });
  run(bin("playwright"), ["test", ...process.argv.slice(2)], root, env);

  if (runtime === "linked") {
    // The dev servers, with the dev-loop specs: the same gates as the builds, and a PO save reaching an open tab.
    run(bin("playwright"), ["test", ...process.argv.slice(2)], root, { ...env, INTL_FIXTURE_SERVER: "dev" });
    assertMissingCatalogFailsBuild(env);
  }
}
