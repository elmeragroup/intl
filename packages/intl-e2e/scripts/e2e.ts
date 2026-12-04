// Builds both fixtures per pass, then runs the Playwright gates on that pass's builds; the linked pass also runs them on
// the dev servers (with the dev-loop specs) and proves a missing PO fails each build. Only ports 3020 (Next) and 3021
// (Start) are the fixtures', so two passes' servers cannot run side by side. The linked pass consumes the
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
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import workspaceManifest from "../../../package.json" with { type: "json" };
import manifest from "../../intl/package.json" with { type: "json" };

const RUNTIMES = ["linked", "packed"] as const;
const FIXTURES = ["next", "start"] as const;
const root = fileURLToPath(new URL("../", import.meta.url));
// The package's workspace source, and a runtime and a tools module of it every fixture resolves.
const packageSource = fileURLToPath(new URL("../../intl/", import.meta.url));
const PROBES = ["/react", "/vite"] as const;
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

// A new directory under the system's temp dir, removed when the process exits, however it exits: every early exit is a
// process.exit, which skips finally blocks.
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

// A missing catalog must fail the build (R2-5): each fixture's build runs with its PO moved away. The Next build runs
// without `elmera-intl check`, so its loader rule's import fails; the Start build's check fails first (CatalogMissing).
function assertMissingCatalogFailsBuild(): void {
  for (const [fixture, po, command] of [
    ["next", "intl/no.po", [bin("next"), "build"]],
    ["start", "src/intl/nb.po", [bin("vite"), "build"]],
  ] as const) {
    const path = join(fixtureDir(fixture), po);
    const aside = `${path}.aside`;
    const [file, ...args] = command;
    renameSync(path, aside);
    // Restored before any exit: process.exit skips finally blocks.
    let result: SpawnSyncReturns<string>;
    try {
      result = spawnSync(file, args, { cwd: fixtureDir(fixture), encoding: "utf8" });
    } finally {
      renameSync(aside, path);
    }

    const output = `${result.stdout}${result.stderr}`;

    if (result.status === 0 || !output.includes(basename(po))) {
      process.stderr.write(
        `${fixture}: a build without ${po} did not fail on it (exit ${result.status})\n${output}`
      );
      process.exit(1);
    }

    process.stdout.write(`${fixture}: a build without ${po} fails (exit ${result.status})\n`);
  }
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
  assertNodeFloor(runtime);
  const env = { INTL_FIXTURE_RUNTIME: runtime, INTL_FIXTURE_SERVER: "prod" };
  // The Next fixture checks through the CLI, as a Next.js host app's build script would; the Start fixture's Vite plugin checks.
  const pkg = runtime === "packed" ? `${installed("next")}/` : packageSource;
  run(process.execPath, [join(pkg, manifest.bin["elmera-intl"]), "check"], fixtureDir("next"), env);

  if (runtime === "packed") {
    assertAgentCommands(join(pkg, manifest.bin["elmera-intl"]), env);
  }

  run(bin("next"), ["build"], fixtureDir("next"), env);
  run(bin("vite"), ["build"], fixtureDir("start"), env);
  run(bin("playwright"), ["test", ...process.argv.slice(2)], root, env);

  if (runtime === "linked") {
    // The dev servers, with the dev-loop specs: the same gates as the builds, and a PO save reaching an open tab.
    run(bin("playwright"), ["test", ...process.argv.slice(2)], root, { ...env, INTL_FIXTURE_SERVER: "dev" });
    assertMissingCatalogFailsBuild();
  }
}
