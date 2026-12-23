// What scripts/e2e.ts and scripts/effect-drift-probe.ts share: running a step that ends the process on failure, the
// fixtures' copies and builds, the packed archive unpacked into a directory, and the Effect consumer. Every check here
// fails the way e2e.ts always has, by writing why to stderr and exiting, so each script stays one process whose exit
// status is its verdict. Importing this module runs nothing.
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

import workspaceManifest from "../../../package.json" with { type: "json" };
import manifest from "../../intl/package.json" with { type: "json" };

/** The published package's manifest. */
export { manifest };

/** The fixture apps, each a directory under fixtures/. */
export const FIXTURES = ["next", "start", "ui", "tsdown"] as const;
/** A fixture app's name. */
export type Fixture = (typeof FIXTURES)[number];
/** This package's directory, with a trailing separator. */
export const root = fileURLToPath(new URL("../", import.meta.url));
/** The package's workspace source, packages/intl, with a trailing separator. */
export const packageSource = fileURLToPath(new URL("../../intl/", import.meta.url));
/** An executable of this package's install. */
export const bin = (name: string) => fileURLToPath(new URL(`../node_modules/.bin/${name}`, import.meta.url));
/** A fixture's directory. */
export const fixtureDir = (fixture: string) => `${root}fixtures/${fixture}`;
const effectConsumer = fileURLToPath(new URL("../effect/", import.meta.url));
const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));

export function run(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string>>
): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });

  if (result.status !== 0) {
    // The child inherited both streams and already supplied the diagnostic.
    throw new FixtureFailure("", result.status ?? 1);
  }
}

// The fields of the package.json `pnpm pack` wrote into an archive that the packed pass reads.
export type PackedManifest = {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
};

// An archive's contents as a real directory, with the third-party dependencies its own manifest declares (as an
// install of the archive would) linked to the workspace's copies. A dependency the archive's manifest lost is not
// linked, so its absence fails.
export function unpack(tarball: string, target: string): PackedManifest {
  mkdirSync(target, { recursive: true });
  run("tar", ["-xzf", tarball, "-C", target, "--strip-components=1"], root, {});
  // SAFETY: the package.json `pnpm pack` wrote into the archive; a field it lacks reads as absent.
  const packed = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as PackedManifest;

  Object.keys(packed.dependencies ?? {}).forEach((name) => linkFromPackage(target, name));

  return packed;
}

// A package of the package's own install, linked into a directory's node_modules under its name.
export function linkFromPackage(dir: string, name: string): void {
  const link = join(dir, "node_modules", name);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(realpathSync(join(packageSource, "node_modules", name)), link);
}

// A new directory under `parent` (the system's temp dir unless given), removed by an exit handler when the process
// exits, including after a check failure. A signal
// that kills the process runs no exit handler, so it can leave the directory behind: under .cache that is gitignored,
// its name is unique, so it never meets a later run's, and the package's `clean` script removes it.
export function tempDir(prefix: string, parent = tmpdir()): string {
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, prefix));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

  return dir;
}

// A setting as pnpm reads it in a directory.
export function pnpmConfig(cwd: string, key: string): string {
  return execFileSync("pnpm", ["config", "get", key], { cwd, encoding: "utf8" }).trim();
}

// The release age the workspace installs under (pnpm-workspace.yaml's `minimumReleaseAge`), which a directory outside
// the workspace does not read: each consumer's install keeps it, so it resolves no release younger than the workspace
// would.
export function minimumReleaseAge(): string {
  const age = pnpmConfig(workspaceRoot, "minimumReleaseAge");

  if (!/^\d+$/u.test(age)) {
    fail(`pnpm reads no minimumReleaseAge in the workspace (got ${JSON.stringify(age)})`);
  }

  return age;
}

// The exact versions exempt from the release age (pnpm-workspace.yaml's `minimumReleaseAgeExclude`) as pnpm reads them
// in a directory, as compact JSON text (`[]` when the setting is absent), which is also a YAML flow sequence. A consumer
// installs under the workspace's exemptions too, or a pin the workspace takes before it clears the age (the catalog's
// `effect`) would not resolve there. The text is pnpm's own reading of the setting, so it is compared, never narrowed.
export function minimumReleaseAgeExclude(cwd: string): string {
  const excluded = pnpmConfig(cwd, "minimumReleaseAgeExclude");

  return excluded === "undefined" ? "[]" : JSON.stringify(JSON.parse(excluded));
}

// The `effect` version the default catalog pins, as pnpm parses the catalog, which the consumer installs beside the
// package as an app on `/effect` does.
export function catalogEffect(): string {
  const version = pnpmConfig(workspaceRoot, "catalog.effect");

  if (!/^\d+\.\d+\.\d+$/u.test(version)) {
    fail(`the workspace's catalog pins no exact effect (got ${JSON.stringify(version)})`);
  }

  return version;
}

// The workspace's base options, without the `elmera-source` condition (the command line drops it, as the fixtures'
// type-check does) and without Node's types unless given: the packed declarations are what is under test, their
// dependencies' included (`skipLibCheck: false`).
export function consumerTsconfig(types: ReadonlyArray<string>): string {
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
export function installEffectConsumer(tarball: string, effect: string, parent = tmpdir()): string {
  const dir = tempDir("intl-effect-", parent);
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
    fail(`effect consumer: pnpm reads minimumReleaseAge ${age} in ${dir}`);
  }
  if (exclude !== workspaceExclude) {
    fail(`effect consumer: pnpm reads minimumReleaseAgeExclude ${exclude} in ${dir}`);
  }

  run("pnpm", ["add", tarball, `effect@${effect}`], dir, {});
  writeFileSync(join(dir, "tsconfig.json"), consumerTsconfig([]));

  return dir;
}

// The URL Node resolves a specifier to from a directory.
export function resolveFrom(cwd: string, specifier: string): string {
  return execFileSync(
    process.execPath,
    ["--input-type=module", "--eval", `console.log(import.meta.resolve(${JSON.stringify(specifier)}))`],
    { cwd, encoding: "utf8" }
  ).trim();
}

// Whether Node reports a specifier missing from a directory. Any other failure is not evidence of absence.
export function missingFrom(cwd: string, specifier: string): boolean {
  return spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", `import.meta.resolve(${JSON.stringify(specifier)})`],
    { cwd, encoding: "utf8" }
  ).stderr.includes("ERR_MODULE_NOT_FOUND");
}

// Stop synchronous fixture work immediately, then let Node drain the diagnostic before exit.
class FixtureFailure extends Error {
  readonly status: number;

  constructor(message: string, status = 1) {
    super(message);
    this.status = status;
  }
}

/** Stop the current fixture run with its diagnostic. */
export function fail(message: string): never {
  throw new FixtureFailure(message);
}

/** Report a fixture failure at the process boundary. Unexpected defects keep their original stack. */
export function runFixtureChecks(checks: () => void): void {
  try {
    checks();
  } catch (error) {
    if (!(error instanceof FixtureFailure)) {
      throw error;
    }
    process.exitCode = error.status;
    if (error.message !== "") {
      process.stderr.write(`${error.message}\n`);
    }
  }
}

// The `effect` package a module URL Node resolved lies in, by its real path, and the version its package.json gives.
export type EffectPackage = { readonly dir: string; readonly version: string | undefined };

export function effectPackageOf(url: string): EffectPackage {
  const file = fileURLToPath(url);
  const marker = `${sep}node_modules${sep}effect${sep}`;
  const at = file.lastIndexOf(marker);
  const dir = at === -1 ? dirname(file) : file.slice(0, at + marker.length - 1);
  // SAFETY: effect's own package.json; only `version` is read, compared with an expected version as a string.
  const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    readonly version?: string;
  };

  return { dir: realpathSync(dir), version };
}

// One `effect` for Node, for a consumer and the package it resolves: `effect/Effect` from the consumer and from the
// package's dist resolve to one URL (Node loads a module once per real path, and a second copy would hold its own
// Context and Schema identities). Returns that effect package, for a caller that holds it to a version.
export function assertOneEffect(what: string, consumer: string, packageDist: string): EffectPackage {
  const consumerEffect = resolveFrom(consumer, "effect/Effect");
  const packageEffect = resolveFrom(packageDist, "effect/Effect");

  if (consumerEffect !== packageEffect) {
    fail(`${what}: effect resolves to ${consumerEffect} and, from the package, ${packageEffect}`);
  }

  return effectPackageOf(consumerEffect);
}

// The packed `/effect`, `/core` and `/compile`, as a consumer gets them: `react` is missing from the consumer and from
// the package as installed (pnpm's real path for it, where its own dependencies resolve), so the run below proves
// nothing it loads reaches React; one `effect` for the consumer and the package (a second copy would hold its own
// Context); its declarations type-check the consumer; and two overlapping requests get their own locale, from catalogs
// `/compile`'s `loadCatalog` compiled from nb.po. Returns the one effect, for a caller that holds it to a version.
export function assertEffectConsumer(dir: string): EffectPackage {
  const packageDir = realpathSync(join(dir, "node_modules", manifest.name));
  const packageDist = join(packageDir, "dist");
  const reactFrom = [dir, packageDist].find((cwd) => !missingFrom(cwd, "react"));

  if (reactFrom !== undefined) {
    fail(`effect consumer: react is not missing from ${reactFrom}`);
  }

  const effect = assertOneEffect("effect consumer", dir, packageDist);
  run(bin("tsrs"), ["--noEmit", "-p", dir, "--customConditions", "null"], root, {});

  const answered = execFileSync(process.execPath, ["server.ts"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();

  if (answered !== JSON.stringify(["Hei, Ada", "Hello, Ada"])) {
    fail(`effect consumer: the nb and en requests answered ${answered}`);
  }

  process.stdout.write(
    `effect consumer, packed package without react: nb and en requests answer ${answered}\n`
  );

  return effect;
}

// The effect/ui fixture's `effect`: @elmeragroup/intl's own install, linked into the node_modules of the fixture (or of
// a copy of it) as an app installs the peer beside the package. Not a dependency of this package, whose node_modules
// every fixture resolves through. The packed copy in the fixture resolves the same link, the linked package its own
// install: one real path.
export function linkUiEffect(dir: string): void {
  rmSync(join(dir, "node_modules", "effect"), { recursive: true, force: true });
  linkFromPackage(dir, "effect");
}

// The files of a fixture's project as git selects them, relative to the fixture: tracked and untracked alike, but
// nothing .gitignore excludes (what an install, a build, a type-check or a test run wrote, and local files such as
// .env). Git lists from the workspace root, with the fixture as its pathspec: run in the fixture under a GIT_DIR with
// no GIT_WORK_TREE (as in a git hook), git takes the fixture for the work tree's root and skips the .gitignore files
// above it, which ignore the fixtures' build output. It prints each path from the workspace root, so the fixture's
// prefix is cut. No git fails the run (execFileSync throws, with git's stderr passed through): a guessed selection
// could copy what a build wrote, or miss source.
export function listFixtureFiles(fixture: Fixture): ReadonlyArray<string> {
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
// tsconfig's relative `paths` reach what the fixture's reach. A `parent` inside .cache (the drift probe's, which its
// supervisor removes) keeps the resolution but not the depth, so such a copy is type-checked without `paths`. What a
// fixture's own node_modules holds (the effect/ui fixture's `effect`) is its build's `prepare` to set up.
export function copyFixture(fixture: Fixture, prefix: string, parent = join(root, ".cache")): string {
  const dir = tempDir(prefix, parent);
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

// How a child process ended: its exit code, or the signal or spawn error that ended it instead.
export function describeChildExit(result: SpawnSyncReturns<string>): string {
  if (result.error !== undefined) {
    return `spawn error: ${result.error.message}`;
  }
  if (result.signal !== null) {
    return `killed by ${result.signal}`;
  }

  return `exit ${String(result.status)}`;
}

// Each fixture's production build: the command a pass runs in it, and what its directory needs first if anything (in the
// fixture and in a copy of it alike). One build per fixture, so e2e.ts's passes, its missing-catalog check and the drift
// probe run the same command in the same setup.
export type FixtureBuild = {
  readonly command: readonly [string, ...ReadonlyArray<string>];
  readonly prepare?: (dir: string) => void;
};

// A named type, not one inline on BUILDS: lint's anti-slop/no-known-value-widening refuses an inline mapped type there.
export type FixtureBuilds = Readonly<Record<Fixture, FixtureBuild>>;

export const BUILDS: FixtureBuilds = {
  next: { command: [bin("next"), "build"] },
  start: { command: [bin("vite"), "build"] },
  ui: { command: [bin("vite"), "build"], prepare: linkUiEffect },
  tsdown: { command: [bin("tsdown")] },
};
