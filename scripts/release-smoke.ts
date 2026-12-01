/**
 * The publish job's smoke check of the exact archive the release engine is about to upload: a full install in a
 * consumer outside the workspace, then the checks a broken archive fails first. It is fast enough for the publish job
 * and fails closed; the full packed e2e (fixture apps, Playwright) stays in Merge CI.
 *
 * 1. pnpm installs the archive's whole tree from the registry, under the workspace's `minimumReleaseAge`.
 * 2. Every target the installed manifest's `exports` and `bin` name is a `./` path to a file in the package, by Node's
 *    package-target rules, under every condition a consumer resolves (`elmera-source` points at the workspace's source,
 *    which the archive does not ship), and every `exports` subpath names at least one such target.
 * 3. `require("@elmeragroup/intl/next/plugin")` loads in CommonJS, as a `next.config.js` does, and gives `withIntl`.
 * 4. The installed `elmera-intl` bin runs `extract` on a one-file project and writes its catalog.
 * 5. A module importing that catalog through `/// <reference types="@elmeragroup/intl/po" />`, in both import forms,
 *    type-checks as a `Catalog`, never `any`.
 */
import * as Schema from "effect/Schema";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The package the archive must install as. */
const PACKAGE_NAME = "@elmeragroup/intl";
/** A condition whose targets are the workspace's source, never shipped in the archive. */
const SOURCE_CONDITION = "elmera-source";

/** An `exports` value: a target, or conditions each naming one. */
type ExportTargets = string | { readonly [condition: string]: ExportTargets };

const ExportTargetsSchema: Schema.Codec<ExportTargets> = Schema.Union([
  Schema.String,
  Schema.Record(
    Schema.String,
    Schema.suspend((): Schema.Codec<ExportTargets> => ExportTargetsSchema)
  ),
]);

/** The fields of the installed package's manifest the target check reads. */
const InstalledManifest = Schema.fromJsonString(
  Schema.Struct({
    exports: Schema.Record(Schema.String, ExportTargetsSchema),
    bin: Schema.Record(Schema.String, Schema.String),
  })
);

/** The workspace manifest's field the consumer copies. */
const WorkspaceManifest = Schema.fromJsonString(Schema.Struct({ packageManager: Schema.String }));

/** A smoke check failed: the archive must not publish. */
export class SmokeCheckFailed extends Error {
  /** The error's stable tag. */
  readonly _tag = "SmokeCheckFailed" as const;
  /** The check that failed, as named in this module's header. */
  readonly check: "install" | "exports" | "next-plugin" | "bin" | "po-types";

  /**
   * @param check - The check that failed.
   * @param detail - What it found.
   * @param cause - The failure underneath, when a command failed.
   */
  constructor(check: SmokeCheckFailed["check"], detail: string, cause?: unknown) {
    super(`release smoke check ${check}: ${detail}`, { cause });
    this.check = check;
  }
}

/**
 * Installs `tarball` into a fresh consumer and runs every check above, removing the consumer afterwards.
 *
 * @param tarball - The archive to check: the bytes the engine publishes.
 * @param root - The workspace root: the consumer installs with its `packageManager` under its `minimumReleaseAge`, and
 *   type-checks with its tsrs.
 * @throws SmokeCheckFailed - at the first check that fails, so the engine uploads nothing. The engine's pack seam is
 *   synchronous and takes a throw as the adapter's failure.
 */
export function smokeCheckArchive(tarball: string, root: string): void {
  const consumer = mkdtempSync(join(tmpdir(), "intl-release-smoke-"));

  try {
    install(tarball, consumer, root);
    passed("install");
    checkTargets(join(consumer, "node_modules", PACKAGE_NAME));
    passed("exports");
    checkNextPlugin(consumer);
    passed("next-plugin");
    checkBin(consumer);
    passed("bin");
    checkPoTypes(consumer, root);
    passed("po-types");
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}

/** A line in the publish log for each check that passed. */
function passed(check: SmokeCheckFailed["check"]): void {
  process.stderr.write(`release smoke check ${check}: passed\n`);
}

/** Runs a command, its output in the log; a non-zero exit is the given check's failure. */
function run(
  check: SmokeCheckFailed["check"],
  command: string,
  args: ReadonlyArray<string>,
  cwd: string
): string {
  try {
    const output = execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    process.stderr.write(output);

    return output;
  } catch (cause) {
    throw new SmokeCheckFailed(check, `${[command, ...args].join(" ")} failed`, cause);
  }
}

/** The workspace's pnpm, which the consumer installs with. */
function packageManager(root: string): string {
  try {
    return Schema.decodeSync(WorkspaceManifest)(readFileSync(join(root, "package.json"), "utf8"))
      .packageManager;
  } catch (cause) {
    throw new SmokeCheckFailed("install", `${root}/package.json names no packageManager`, cause);
  }
}

/**
 * A full install of the archive in a directory outside the workspace, as an app gets it: the workspace's pnpm, and
 * its release age, which a directory outside the workspace does not read.
 */
function install(tarball: string, consumer: string, root: string): void {
  const age = run("install", "pnpm", ["config", "get", "minimumReleaseAge"], root).trim();

  if (!/^\d+$/u.test(age)) {
    throw new SmokeCheckFailed(
      "install",
      `the workspace reads no minimumReleaseAge (got ${JSON.stringify(age)})`
    );
  }

  writeFileSync(
    join(consumer, "package.json"),
    `${JSON.stringify({ private: true, type: "module", packageManager: packageManager(root) })}\n`
  );
  writeFileSync(join(consumer, "pnpm-workspace.yaml"), `minimumReleaseAge: ${age}\n`);
  run("install", "pnpm", ["add", tarball], consumer);
}

/** Every target below an `exports` value, the source condition's subtree left out. */
function exportTargets(target: ExportTargets): ReadonlyArray<string> {
  return Schema.is(Schema.String)(target)
    ? [target]
    : Object.entries(target).flatMap(([condition, entry]) =>
        condition === SOURCE_CONDITION ? [] : exportTargets(entry)
      );
}

/**
 * The segments Node refuses in a package target (`ERR_INVALID_PACKAGE_TARGET`), once percent-decoded and lowercased, as
 * `invalidSegmentRegEx` in Node's `lib/internal/modules/esm/resolve.js` matches them (`%2E`, `%4Eode_modules`).
 * Node only deprecates an empty segment; the check refuses it too.
 */
const INVALID_SEGMENTS: ReadonlySet<string> = new Set(["", ".", "..", "node_modules"]);

/** A target segment as Node's segment check reads it: each `%xx` escape decoded, letters lowercased. */
function decodedSegment(segment: string): string {
  return segment
    .replaceAll(/%([\da-f]{2})/giu, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .toLowerCase();
}

/** An escaped `/` or `\`, which Node refuses in a resolved target (`ERR_INVALID_MODULE_SPECIFIER`). */
const ENCODED_SEPARATOR = /%2f|%5c/iu;

/**
 * How the installed package's loader reads a target: Node resolves an `exports` target as a URL relative to the
 * package, so `%20` loads a space; npm links a `bin` target as a filesystem path, read as written.
 */
type TargetKind = "export" | "bin";

/**
 * The file a target names, or `undefined` when Node refuses the target before it reaches the filesystem. The raw
 * string is checked before it is resolved: a bare path, or one with an empty, `.`, `..` or `node_modules` segment,
 * fails the import (`ERR_INVALID_PACKAGE_TARGET`), and so does an `exports` target with an escaped separator or a
 * malformed escape.
 */
function targetFile(installed: string, target: string, kind: TargetKind): string | undefined {
  if (
    !target.startsWith("./") ||
    target
      .slice(2)
      .split(/[\\/]/u)
      .some((segment) => INVALID_SEGMENTS.has(decodedSegment(segment)))
  ) {
    return undefined;
  }

  if (kind === "bin") {
    return resolve(installed, target);
  }

  if (ENCODED_SEPARATOR.test(target)) {
    return undefined;
  }

  try {
    return fileURLToPath(new URL(target, pathToFileURL(`${installed}/`)));
  } catch {
    // A malformed escape (`%zz`, a lone `%e9`) decodes to no path, so Node cannot load it either.
    return undefined;
  }
}

/**
 * Node loads a target only as a `./` path to a file inside the package (`targetFile`): a trailing `/` or a directory
 * fails the import too (`ERR_UNSUPPORTED_DIR_IMPORT`).
 */
function loadable(installed: string, target: string, kind: TargetKind): boolean {
  const file = targetFile(installed, target, kind);

  return (
    file !== undefined &&
    file.startsWith(`${installed}${sep}`) &&
    statSync(file, { throwIfNoEntry: false })?.isFile() === true
  );
}

/**
 * Every `exports` and `bin` target of the installed manifest is loadable, and every `exports` subpath names one outside
 * the source condition (a `types` target counts, as `/po`'s only one): Node refuses a subpath that resolves to nothing
 * (`ERR_PACKAGE_PATH_NOT_EXPORTED`). An empty list fails too.
 */
function checkTargets(installed: string): void {
  const manifestFile = join(installed, "package.json");

  if (!existsSync(manifestFile)) {
    throw new SmokeCheckFailed("exports", `${PACKAGE_NAME} did not install`);
  }

  const manifest = parseInstalledManifest(readFileSync(manifestFile, "utf8"));
  const subpaths = Object.entries(manifest.exports).map(([subpath, target]) => ({
    subpath,
    targets: exportTargets(target),
  }));
  const untargeted = subpaths.filter(({ targets }) => targets.length === 0).map(({ subpath }) => subpath);

  if (untargeted.length > 0) {
    throw new SmokeCheckFailed(
      "exports",
      `no target outside ${SOURCE_CONDITION} for ${untargeted.join(", ")}`
    );
  }

  const targets = [
    ...subpaths.flatMap((entry) => entry.targets.map((target) => ({ target, kind: "export" as const }))),
    ...Object.values(manifest.bin).map((target) => ({ target, kind: "bin" as const })),
  ];

  if (targets.length === 0) {
    throw new SmokeCheckFailed("exports", "the installed manifest names no export or bin target");
  }

  const unloadable = targets
    .filter(({ target, kind }) => !loadable(installed, target, kind))
    .map(({ target }) => target);

  if (unloadable.length > 0) {
    throw new SmokeCheckFailed(
      "exports",
      `not a ./ path to a file in the archive: ${[...new Set(unloadable)].join(", ")}`
    );
  }
}

/** The installed manifest's `exports` and `bin` maps. */
function parseInstalledManifest(text: string): typeof InstalledManifest.Type {
  try {
    return Schema.decodeSync(InstalledManifest)(text);
  } catch (cause) {
    throw new SmokeCheckFailed("exports", "the installed manifest has no exports and bin maps", cause);
  }
}

/** The Next plugin loads through `require`, as a CommonJS `next.config.js` loads it. */
function checkNextPlugin(consumer: string): void {
  const loaded = run(
    "next-plugin",
    process.execPath,
    [
      "--input-type=commonjs",
      "--eval",
      `process.stdout.write(typeof require(${JSON.stringify(`${PACKAGE_NAME}/next/plugin`)}).withIntl)`,
    ],
    consumer
  );

  if (loaded !== "function") {
    throw new SmokeCheckFailed("next-plugin", `withIntl is ${loaded}, not a function`);
  }
}

/** The installed bin extracts a one-file project and writes its catalog. */
function checkBin(consumer: string): void {
  mkdirSync(join(consumer, "src"));
  writeFileSync(join(consumer, "src/app.ts"), "export const app = 1;\n");
  writeFileSync(
    join(consumer, "elmera-intl.json"),
    `${JSON.stringify({ include: ["src/**/*.ts"], catalogs: "messages/{locale}.po", locales: ["nb"] })}\n`
  );
  run("bin", join(consumer, "node_modules/.bin/elmera-intl"), ["extract"], consumer);

  if (statSync(join(consumer, "messages/nb.po"), { throwIfNoEntry: false })?.isFile() !== true) {
    throw new SmokeCheckFailed("bin", "elmera-intl extract wrote no messages/nb.po file");
  }
}

/**
 * `/po` declares `*.po` and `*.po?source` imports as compiled catalogs: a module importing the catalog the bin wrote in
 * both forms type-checks against the installed declarations (and theirs: `skipLibCheck` off), with the workspace's
 * type-checker, and neither import is `any`. The packed e2e's `assertToolsDeclarations` probes the same forms.
 */
function checkPoTypes(consumer: string, root: string): void {
  writeFileSync(
    join(consumer, "tsconfig.json"),
    `${JSON.stringify({
      compilerOptions: {
        target: "es2022",
        lib: ["ESNext"],
        module: "preserve",
        moduleResolution: "bundler",
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        types: [],
      },
      files: ["po-check.ts"],
    })}\n`
  );
  writeFileSync(
    join(consumer, "po-check.ts"),
    [
      `/// <reference types="${PACKAGE_NAME}/po" />`,
      `import type { Catalog } from "${PACKAGE_NAME}/core";`,
      `import nb from "./messages/nb.po";`,
      `import en from "./messages/nb.po?source";`,
      "",
      "export const catalogs: { readonly nb: Catalog; readonly en: Catalog } = { nb, en };",
      "// @ts-expect-error a compiled catalog is a Catalog, not any",
      "export const notAny: number = nb;",
      "// @ts-expect-error the source catalog too",
      "export const sourceNotAny: number = en;",
      "",
    ].join("\n")
  );
  run("po-types", join(root, "node_modules/.bin/tsrs"), ["--noEmit", "-p", consumer], consumer);
}
