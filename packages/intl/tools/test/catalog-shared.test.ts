import { describe, expect } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { test } from "vitest";

import type { CatalogFileSystem, WriteGuard } from "../src/catalog-files";
import { CatalogFiles, NODE_CATALOG_FILES } from "../src/catalog-files";
import type { CatalogWriteOps } from "../src/catalog-write";
import { NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "../src/catalog-write";
import type { OneShotCommand } from "../src/command-run";
import { oneShot } from "../src/command-run";
import type { CatalogIdentity } from "../src/project-catalogs";
import { catalogTarget, sharedCatalogs } from "../src/project-catalogs";
import { projectServices } from "../src/project-services";
import { Reporter } from "../src/reporter";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";
import { CONFIG, it, projectConfig } from "./watch-project";

// A catalog written by hand: a header naming its locale, no entries.
const HAND_WRITTEN_NB = 'msgid ""\nmsgstr ""\n"Language: nb\\n"\n';
const HAND_WRITTEN_SV = 'msgid ""\nmsgstr ""\n"Language: sv\\n"\n';

// Whether a catalog's header names `locale`, as `extract` writes it.
const names = (text: string, locale: string) => text.includes(`"Language: ${locale}\\n"`);

// The project's config: the base one with `fields` over it, serialized outside any Effect.
const configure = (project: Project, fields: Partial<typeof CONFIG>) => {
  project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, ...fields }));
};

// Two locales whose catalogs are one file (#120): `check`, `extract` and each write refuse them (`CatalogShared`).

// A project of its own on Node's files, for the lookups below, which only the kernel can answer.
const withProject = test.extend("project", ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-shared-", task.timeout);
  onCleanup(close);

  return project;
});

// Unit under test: `catalogTarget`, the file a write to a catalog's path lands on, on Node's files in a real directory.
// Oracle: by hand, from the links each case makes and the kernel's resolution of each component in order: the real path
// of the file the path's final links lead to, a missing one included, or none with the error Node's write throws there:
// a loop, a `..` after a missing directory, a link through a file (`nb.po/`), a dangling one naming a directory.
// Paths are shown relative to the project's real root.
const landing = (project: Project, path: string) => {
  const resolved = catalogTarget(project.path(path));
  const root = realpathSync(project.root);

  return resolved._tag === "NoTarget"
    ? `none: ${"code" in resolved.error ? String(resolved.error.code) : resolved.error.message}`
    : resolved.path.startsWith(`${root}/`)
      ? resolved.path.slice(root.length + 1)
      : resolved.path;
};

describe("catalogTarget", () => {
  withProject.for<{
    readonly path: string;
    readonly setup: (project: Project) => void;
    readonly expected: string;
  }>([
    {
      path: "messages/nb.po",
      setup: (project) => project.write("messages/nb.po", ""),
      expected: "messages/nb.po",
    },
    {
      path: "messages/nb.po",
      setup: (project) => mkdirSync(project.path("messages")),
      expected: "messages/nb.po",
    },
    {
      path: "messages/sv.po",
      setup: (project) => {
        project.write("messages/nb.po", "");
        symlinkSync("nb.po", project.path("messages/sv.po"));
      },
      expected: "messages/nb.po",
    },
    // A dangling link: the file the write would create.
    {
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("../other/nb.po", project.path("messages/sv.po"));
        mkdirSync(project.path("other"));
      },
      expected: "other/nb.po",
    },
    // A chain of two links, the second relative to its own directory.
    {
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        mkdirSync(project.path("other"));
        symlinkSync("../other/hop.po", project.path("messages/sv.po"));
        symlinkSync("nb.po", project.path("other/hop.po"));
      },
      expected: "other/nb.po",
    },
    // `jump/../nb.po` with `jump -> ../other/sub`: `jump` resolves first, so `..` climbs to `other`, never collapsing
    // to `messages/nb.po`.
    {
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        mkdirSync(project.path("other/sub"), { recursive: true });
        symlinkSync("../other/sub", project.path("messages/jump"));
        symlinkSync("jump/../nb.po", project.path("messages/sv.po"));
      },
      expected: "other/nb.po",
    },
    // A `..` after a directory that does not exist names no file.
    {
      path: "messages/sv/catalog.po",
      setup: (project) => {
        project.write("messages/nb/catalog.po", "");
        mkdirSync(project.path("messages/sv"));
        symlinkSync("../da/../nb/catalog.po", project.path("messages/sv/catalog.po"));
      },
      expected: "none: ENOENT",
    },
    // Once that directory exists, the link reaches nb's catalog.
    {
      path: "messages/sv/catalog.po",
      setup: (project) => {
        project.write("messages/nb/catalog.po", "");
        mkdirSync(project.path("messages/sv"));
        mkdirSync(project.path("messages/da"));
        symlinkSync("../da/../nb/catalog.po", project.path("messages/sv/catalog.po"));
      },
      expected: "messages/nb/catalog.po",
    },
    {
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("sv.po", project.path("messages/sv.po"));
      },
      expected: "none: ELOOP",
    },
    {
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("da.po", project.path("messages/sv.po"));
        symlinkSync("sv.po", project.path("messages/da.po"));
      },
      expected: "none: ELOOP",
    },
    // A link through a file: `nb.po/` names a directory, which `nb.po` is not (macOS's `realpath` resolves it anyway).
    {
      path: "messages/sv.po",
      setup: (project) => {
        project.write("messages/nb.po", "");
        symlinkSync("nb.po/", project.path("messages/sv.po"));
      },
      expected: "none: ENOTDIR",
    },
    // A dangling link naming a directory: no write creates it as a file.
    {
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("nb.po/", project.path("messages/sv.po"));
      },
      expected: "none: ENOENT",
    },
    // A dangling link whose final component is `.` or `..` names a directory too, however `join` would collapse it.
    {
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("missing.po/.", project.path("messages/sv.po"));
      },
      expected: "none: ENOENT",
    },
    {
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("missing/..", project.path("messages/sv.po"));
      },
      expected: "none: ENOENT",
    },
    // Through a second dangling link: `da.po/.` is `absent.po/.`, no file either.
    {
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("da.po/.", project.path("messages/sv.po"));
        symlinkSync("absent.po", project.path("messages/da.po"));
      },
      expected: "none: ENOENT",
    },
  ])("$path after its setup lands on $expected", ({ path, setup, expected }, { project }) => {
    setup(project);

    expect(landing(project, path)).toBe(expected);
  });

  // A chain of links to a file, around the kernel's limit (32 on macOS, 40 on Linux), where macOS's `realpath` follows
  // one more link than its `open`. Oracle: Node's `open` on the chain: what a write through it reaches, or its error.
  withProject.for([31, 32, 33, 36, 40, 41])(
    "a chain of %i links lands where open lands",
    (length, { project }) => {
      project.write("messages/c0.po", "");
      for (let link = 1; link <= length; link += 1) {
        symlinkSync(`c${link - 1}.po`, project.path(`messages/c${link}.po`));
      }

      let opened: string;
      try {
        closeSync(openSync(project.path(`messages/c${length}.po`), "r"));
        opened = "messages/c0.po";
      } catch (error) {
        opened = `none: ${error instanceof Error && "code" in error ? String(error.code) : String(error)}`;
      }

      expect(landing(project, `messages/c${length}.po`)).toBe(opened);
    }
  );
});

// Unit under test: `sharedCatalogs`, pure, over identities written by hand. Oracle: the rule by hand: two catalogs
// share when their targets are one path, or both have one non-zero `(dev, ino)`; a catalog with no identity shares
// nothing; each later catalog names the first it shares with.
describe("sharedCatalogs", () => {
  // An existing file is its own nearest existing ancestor; a missing one's is given, or its directory.
  const at = (
    target: string,
    file?: { readonly dev: bigint; readonly ino: bigint },
    existing = file === undefined ? target.slice(0, target.lastIndexOf("/")) : target
  ): CatalogIdentity => ({ target, existing, file });

  test.for<{
    readonly case: string;
    readonly identities: ReadonlyArray<CatalogIdentity | undefined>;
    readonly expected: ReadonlyArray<{ readonly index: number; readonly first: number }>;
  }>([
    { case: "one target", identities: [at("/m/nb.po"), at("/m/nb.po")], expected: [{ index: 1, first: 0 }] },
    {
      case: "one file id at two targets (a hard link)",
      identities: [at("/m/nb.po", { dev: 1n, ino: 7n }), at("/m/sv.po", { dev: 1n, ino: 7n })],
      expected: [{ index: 1, first: 0 }],
    },
    {
      case: "one inode on two devices",
      identities: [at("/m/nb.po", { dev: 1n, ino: 7n }), at("/m/sv.po", { dev: 2n, ino: 7n })],
      expected: [],
    },
    {
      case: "inode 0 at two targets",
      identities: [at("/m/nb.po", { dev: 1n, ino: 0n }), at("/m/sv.po", { dev: 1n, ino: 0n })],
      expected: [],
    },
    {
      case: "inode 0 at one target",
      identities: [at("/m/nb.po", { dev: 1n, ino: 0n }), at("/m/nb.po", { dev: 1n, ino: 0n })],
      expected: [{ index: 1, first: 0 }],
    },
    { case: "two catalogs with no identity", identities: [undefined, undefined], expected: [] },
    // A volume that folds case makes these one file; one that does not cannot be told apart before either exists.
    {
      case: "two missing names in one directory that differ by case",
      identities: [at("/m/nb.po"), at("/m/NB.po")],
      expected: [{ index: 1, first: 0 }],
    },
    {
      case: "two missing names that differ by Unicode normalization",
      identities: [at("/m/n\u00E5.po"), at("/m/na\u030A.po")],
      expected: [{ index: 1, first: 0 }],
    },
    // Unicode case aliases a volume folding case takes as one name, which lower-casing alone keeps apart: `ſ` (long s)
    // upper-cases to `S`, and final `ς` to `Σ`, as `σ` does.
    {
      case: "two missing names that differ by a long s",
      identities: [at("/m/S.po"), at("/m/\u017F.po")],
      expected: [{ index: 1, first: 0 }],
    },
    {
      case: "two missing names that differ by a final sigma",
      identities: [at("/m/\u03C3.po"), at("/m/\u03C2.po")],
      expected: [{ index: 1, first: 0 }],
    },
    {
      case: "two missing directories that differ by case below one existing one",
      identities: [at("/m/nb/catalog.po", undefined, "/m"), at("/m/NB/catalog.po", undefined, "/m")],
      expected: [{ index: 1, first: 0 }],
    },
    {
      case: "missing names that differ by case in two directories",
      identities: [at("/m/nb.po"), at("/n/NB.po")],
      expected: [],
    },
    {
      case: "a missing name beside an existing one that differs by case",
      identities: [at("/m/nb.po", { dev: 1n, ino: 7n }), at("/m/NB.po")],
      expected: [],
    },
    { case: "no identity beside a file", identities: [undefined, at("/m/nb.po")], expected: [] },
    {
      case: "a group of three and a file of its own",
      identities: [at("/m/nb.po"), at("/m/da.po"), at("/m/nb.po"), at("/m/nb.po")],
      expected: [
        { index: 2, first: 0 },
        { index: 3, first: 0 },
      ],
    },
  ])("$case", ({ identities, expected }) => {
    expect(sharedCatalogs(identities)).toEqual(expected);
  });
});

// Unit under test: `extract` and `check` in process on the project's services on Node, its catalogs linked in a real
// directory. Oracle: the contract by hand (#120): a config whose locales share a file is refused with a `CatalogShared`
// per later locale, naming the first, exit 1, and nothing written; a write that finds its file is another catalog's
// stops there, the writes before it standing.
describe("locales whose catalogs are one file", () => {
  const run = (project: Project, command: OneShotCommand) => {
    let output = "";

    return oneShot(command, { configPath: project.path("elmera-intl.json"), crash: "reject" }).pipe(
      Effect.provide([
        Reporter.layer({
          stdout: (text) => {
            output += text;
          },
          stderr: (text) => {
            output += text;
          },
        }),
        projectServices(CatalogFiles.layer()),
      ]),
      Effect.exit,
      Effect.map((exit) => ({ exit, output }))
    );
  };

  const shared = (at: { locale: string; file: string }, other: { locale: string; file: string }) =>
    `${at.file}: CatalogShared: ${at.locale}'s catalog is the same file as ${other.locale}'s (${other.file}), so each locale's write would replace the other's\n` +
    `  fix: give each locale a PO of its own\n`;

  const NB = { locale: "nb", file: "messages/nb.po" };
  const SV = { locale: "sv", file: "messages/sv.po" };

  it.effect.each<{
    readonly link: string;
    readonly command: OneShotCommand;
    readonly setup: (project: Project) => void;
    readonly summary: string;
    readonly nb: string;
  }>([
    {
      link: "a symbolic link",
      command: "extract",
      setup: (project) => {
        project.write("messages/nb.po", "");
        symlinkSync("nb.po", project.path("messages/sv.po"));
      },
      summary: "1 messages; wrote 0 file(s)\n",
      nb: "",
    },
    {
      link: "a hard link",
      command: "extract",
      setup: (project) => {
        project.write("messages/nb.po", "");
        linkSync(project.path("messages/nb.po"), project.path("messages/sv.po"));
      },
      summary: "1 messages; wrote 0 file(s)\n",
      nb: "",
    },
    {
      link: "a dangling symbolic link",
      command: "extract",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("nb.po", project.path("messages/sv.po"));
      },
      summary: "1 messages; wrote 0 file(s)\n",
      nb: "absent",
    },
    // `NB.po` and `nb.po` are one file on a volume that folds case, and cannot be told apart before either exists.
    {
      link: "a dangling symbolic link to nb's name in another case",
      command: "extract",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("NB.po", project.path("messages/sv.po"));
      },
      summary: "1 messages; wrote 0 file(s)\n",
      nb: "absent",
    },
    // `S.po` and `ſ.po` fold to one name (`ſ` upper-cases to `S`): nb's and sv's dangling links name one missing file.
    {
      link: "a dangling symbolic link to nb's name with a long s",
      command: "extract",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("S.po", project.path("messages/nb.po"));
        symlinkSync("\u017F.po", project.path("messages/sv.po"));
      },
      summary: "1 messages; wrote 0 file(s)\n",
      nb: "absent",
    },
    {
      link: "a symbolic link",
      command: "check",
      setup: (project) => {
        project.write("messages/nb.po", "");
        symlinkSync("nb.po", project.path("messages/sv.po"));
      },
      // The refusal ends the catalog phase: no catalog is read.
      summary: "1 messages; 1 problem(s)\n",
      nb: "",
    },
    {
      link: "a hard link",
      command: "check",
      setup: (project) => {
        project.write("messages/nb.po", "");
        linkSync(project.path("messages/nb.po"), project.path("messages/sv.po"));
      },
      summary: "1 messages; 1 problem(s)\n",
      nb: "",
    },
  ])(
    "refuses sv's catalog as $link to nb's in $command, writing nothing",
    ({ command, setup, summary, nb }, { project }) =>
      Effect.gen(function* () {
        configure(project, { locales: ["nb", "sv"] });
        setup(project);
        const { exit, output } = yield* run(project, command);

        expect({
          exit,
          shared: output.includes(shared(SV, NB)),
          once: output.split("CatalogShared").length - 1,
          summary: output.endsWith(summary),
          nb: existsSync(project.path("messages/nb.po")) ? project.read("messages/nb.po") : "absent",
        }).toEqual({ exit: Exit.succeed("problems"), shared: true, once: 1, summary: true, nb });
      })
  );

  // Unit under test: one-shot `extract` writing sv's catalog through a dangling link whose final component is `.`.
  // Oracle: Node's own write on the path, by hand: `open` follows the links to `missing.po/.` or `absent.po/.`, a
  // directory that does not exist, and fails ENOENT, creating nothing. So the run crashes with ENOENT on sv's write,
  // which comes first, and every entry under `messages` is as the test made it (the code before created `missing.po`,
  // and replaced da's link with a regular file).
  it.effect.each<{
    readonly case: string;
    readonly setup: (project: Project) => void;
    readonly after: Record<string, string>;
  }>([
    {
      case: "missing.po/.",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("missing.po/.", project.path("messages/sv.po"));
      },
      after: { "sv.po": "-> missing.po/." },
    },
    {
      case: "da.po/., da.po a link to absent.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("da.po/.", project.path("messages/sv.po"));
        symlinkSync("absent.po", project.path("messages/da.po"));
      },
      after: { "da.po": "-> absent.po", "sv.po": "-> da.po/." },
    },
  ])(
    "fails sv's write through a link to $case with ENOENT, creating nothing",
    ({ setup, after }, { project }) =>
      Effect.gen(function* () {
        configure(project, { locales: ["sv", "nb"] });
        setup(project);
        const { exit } = yield* run(project, "extract");
        const entries = Object.fromEntries(
          readdirSync(project.path("messages"))
            .toSorted()
            .map((name) => {
              const at = project.path(`messages/${name}`);

              return [
                name,
                lstatSync(at).isSymbolicLink() ? `-> ${readlinkSync(at)}` : project.read(`messages/${name}`),
              ];
            })
        );

        const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : "succeeded";

        expect({
          code: failure instanceof Error && "code" in failure ? failure.code : failure,
          entries,
        }).toEqual({ code: "ENOENT", entries: after });
      })
  );

  // The `:433` sequence in one-shot `extract`: da's write creates `messages/da`, so `sv/catalog.po ->
  // ../da/../nb/catalog.po`, which named no file before, now names nb's catalog: da is written, sv's write is refused
  // naming nb, and nb's is not made.
  it.effect(
    "writes da, then refuses sv's write a link da's directory made reach nb's catalog",
    ({ project }) =>
      Effect.gen(function* () {
        project.write("src/page.tsx", `export const page = "no message";\n`);
        project.write("messages/nb/catalog.po", HAND_WRITTEN_NB);
        mkdirSync(project.path("messages/sv"));
        symlinkSync("../da/../nb/catalog.po", project.path("messages/sv/catalog.po"));
        configure(project, { catalogs: "messages/{locale}/catalog.po", locales: ["da", "sv", "nb"] });
        const { exit, output } = yield* run(project, "extract");

        expect({
          exit,
          output,
          da: names(project.read("messages/da/catalog.po"), "da"),
          nb: project.read("messages/nb/catalog.po"),
        }).toEqual({
          exit: Exit.succeed("problems"),
          output:
            shared(
              { locale: "sv", file: "messages/sv/catalog.po" },
              { locale: "nb", file: "messages/nb/catalog.po" }
            ) + "0 messages; wrote 1 file(s)\n",
          da: true,
          nb: HAND_WRITTEN_NB,
        });
      })
  );

  // Unit under test: one-shot `extract` with `sv/catalog.po -> ../da/../stored/catalog.po` and `messages/da/` absent
  // (#187): sv's catalog reads as absent, and once da's write creates `messages/da/`, sv's link reaches
  // `stored/catalog.po`, a translation the plan never read. Oracle: the contract by hand (`extractCatalogs`: a catalog
  // read as absent is written only while it still is, and a refused write stops the run): da is written; sv's write
  // finds a file where the plan read none, so it is refused with one `CatalogChanged` (its printed form, problem.ts),
  // the translation keeps its bytes (the code before replaced it with an empty sv catalog and exited clean), and fi,
  // after sv, is never written, so `messages/fi/` is never made.
  it.effect(
    "writes da, then refuses sv's write once da's directory made its link reach a file",
    ({ project }) =>
      Effect.gen(function* () {
        const stored = `${HAND_WRITTEN_SV}\nmsgid "Hello"\nmsgstr "Hej"\n`;
        project.write("src/page.tsx", `export const page = "no message";\n`);
        project.write("messages/stored/catalog.po", stored);
        mkdirSync(project.path("messages/sv"));
        symlinkSync("../da/../stored/catalog.po", project.path("messages/sv/catalog.po"));
        configure(project, { catalogs: "messages/{locale}/catalog.po", locales: ["da", "sv", "fi"] });
        const { exit, output } = yield* run(project, "extract");

        expect({
          exit,
          output,
          da: names(project.read("messages/da/catalog.po"), "da"),
          stored: project.read("messages/stored/catalog.po"),
          fi: existsSync(project.path("messages/fi")),
        }).toEqual({
          exit: Exit.succeed("problems"),
          output:
            "messages/sv/catalog.po: CatalogChanged: sv's catalog messages/sv/catalog.po was absent when extract read it, and its write found the path changed since, so extract did not write it\n" +
            "  fix: check where the path leads, through any link on it (the file's or a directory's), and correct it if it reaches a file that is not sv's catalog; then run `elmera-intl extract` again, which reads what is there now\n" +
            "0 messages; wrote 1 file(s)\n",
          da: true,
          stored,
          fi: false,
        });
      })
  );

  // `nb/catalog.po -> ../da/../sv/catalog.po`, with `messages/da/` and `messages/sv/` absent: nb names no file at the
  // read, and once da's write creates `messages/da/` it names where sv's catalog goes. da is written; sv's write finds
  // its file is nb's before it makes a directory, so `messages/sv/` is never created.
  it.effect(
    "refuses sv's write before making its directory once da's made nb's link reach it",
    ({ project }) =>
      Effect.gen(function* () {
        project.write("src/page.tsx", `export const page = "no message";\n`);
        mkdirSync(project.path("messages/nb"), { recursive: true });
        symlinkSync("../da/../sv/catalog.po", project.path("messages/nb/catalog.po"));
        configure(project, { catalogs: "messages/{locale}/catalog.po", locales: ["da", "sv", "nb"] });
        const { exit, output } = yield* run(project, "extract");

        expect({
          exit,
          output,
          da: names(project.read("messages/da/catalog.po"), "da"),
          sv: existsSync(project.path("messages/sv")),
        }).toEqual({
          exit: Exit.succeed("problems"),
          output:
            shared(
              { locale: "sv", file: "messages/sv/catalog.po" },
              { locale: "nb", file: "messages/nb/catalog.po" }
            ) + "0 messages; wrote 1 file(s)\n",
          da: true,
          sv: false,
        });
      })
  );

  // `sv/catalog.po -> ../da/../da/catalog.po`, with da first: da's own directory makes both paths one missing file, so
  // da's write is refused after it made `messages/da/`, and no catalog is written.
  it.effect("refuses da's write once its own directory makes sv's link reach it", ({ project }) =>
    Effect.gen(function* () {
      project.write("src/page.tsx", `export const page = "no message";\n`);
      mkdirSync(project.path("messages/sv"), { recursive: true });
      symlinkSync("../da/../da/catalog.po", project.path("messages/sv/catalog.po"));
      configure(project, { catalogs: "messages/{locale}/catalog.po", locales: ["da", "sv"] });
      const { exit, output } = yield* run(project, "extract");

      expect({ exit, output, da: readdirSync(project.path("messages/da")) }).toEqual({
        exit: Exit.succeed("problems"),
        output:
          shared(
            { locale: "da", file: "messages/da/catalog.po" },
            { locale: "sv", file: "messages/sv/catalog.po" }
          ) + "0 messages; wrote 0 file(s)\n",
        da: [],
      });
    })
  );
});

// Unit under test: `CatalogFiles.write` on Node's files in a real directory, under each guard, with nb's write the one
// running and another configured catalog's path becoming nb's file between the write's own identity checks and its
// rename: sv's path relinked to nb.po while nb's bytes flush, or nb's path relinked to ja.po (a file holding the same
// bytes as nb's) after the checks, before the bytes are staged. Oracle: the contract by hand: the rename would show
// nb's text through the other locale's path, so the write ends `Shared`, naming both locales and paths.
// The file the other locale's path names keeps the bytes it held.
describe("a write whose file becomes another catalog's before its rename", () => {
  const OLD = new TextEncoder().encode(HAND_WRITTEN_NB);
  const NEW = `${HAND_WRITTEN_NB}\nmsgid "Ready"\nmsgstr ""\n`;
  const GUARDS: ReadonlyArray<readonly [string, WriteGuard]> = [
    ["Overwrite", { _tag: "Overwrite" }],
    ["IfHolds", { _tag: "IfHolds", bytes: OLD }],
  ];

  const write = (project: Project, fs: CatalogFileSystem, guard: WriteGuard) => {
    configure(project, { locales: ["nb", "sv", "ja"] });
    const config = projectConfig(project);

    return Effect.runPromise(
      CatalogFiles.use((files) => files.write({ config, locale: "nb", text: NEW, guard })).pipe(
        Effect.provide(projectServices(CatalogFiles.layer(fs)))
      )
    );
  };

  const conflict = (project: Project, other: string) => ({
    _tag: "Shared",
    other: project.path(`messages/${other}.po`),
    problem: {
      code: "CatalogShared",
      locale: "nb",
      file: "messages/nb.po",
      message: `nb's catalog is the same file as ${other}'s (messages/${other}.po), so each locale's write would replace the other's`,
      fix: "give each locale a PO of its own",
    },
  });

  withProject.for(GUARDS)(
    "refuses nb's write once sv's path is linked to it while it flushes, %s",
    async ([, guard], { project }) => {
      project.write("messages/nb.po", HAND_WRITTEN_NB);
      project.write("messages/sv.po", HAND_WRITTEN_SV);
      const sv = project.path("messages/sv.po");
      const ops: CatalogWriteOps = {
        ...NODE_CATALOG_WRITE_OPS,
        fsync: (fd) => {
          NODE_CATALOG_WRITE_OPS.fsync(fd);
          symlinkSync("nb.po", project.path("messages/sv.next"));
          renameSync(project.path("messages/sv.next"), sv);
        },
      };
      const fs: CatalogFileSystem = {
        ...NODE_CATALOG_FILES,
        write: (path, bytes, check) => writeCatalogFile(ops, path, bytes, check),
      };

      expect({
        outcome: await write(project, fs, guard),
        nb: project.read("messages/nb.po"),
        files: readdirSync(project.path("messages")).toSorted(),
      }).toEqual({ outcome: conflict(project, "sv"), nb: HAND_WRITTEN_NB, files: ["nb.po", "sv.po"] });
    }
  );

  withProject.for(GUARDS)(
    "refuses nb's write once its path is linked to ja's same bytes, %s",
    async ([, guard], { project }) => {
      project.write("messages/nb.po", HAND_WRITTEN_NB);
      project.write("messages/ja.po", HAND_WRITTEN_NB);
      const nb = project.path("messages/nb.po");
      const fs: CatalogFileSystem = {
        ...NODE_CATALOG_FILES,
        write: (path, bytes, check) => {
          renameSync(nb, project.path("messages/old-nb.po"));
          symlinkSync("ja.po", nb);

          return NODE_CATALOG_FILES.write(path, bytes, check);
        },
      };

      expect({
        outcome: await write(project, fs, guard),
        ja: project.read("messages/ja.po"),
        files: readdirSync(project.path("messages")).toSorted(),
      }).toEqual({
        outcome: conflict(project, "ja"),
        ja: HAND_WRITTEN_NB,
        files: ["ja.po", "nb.po", "old-nb.po"],
      });
    }
  );
});

// Unit under test: `CatalogFiles.write` on Node's files in a real directory, under `IfHolds`, with catalogs at
// `versions/current/{locale}.po` and `current` relinked from `one` to `two` while nb's bytes flush: `two/nb.po` holds
// the same bytes as `one/nb.po`, and `two/ja.po` links to `../one/nb.po`, so ja's path now lands on the file nb's
// bytes were staged for while nb's own path has left it. Oracle: the contract by hand: the path no longer lands on the
// staged target, which is a change for the caller's guarded retry to re-plan, not a sharing to refuse, so the write
// ends `Changed`; `one/nb.po` keeps the bytes it held and no temporary file is left beside it.
describe("a guarded write whose path is retargeted onto a file another catalog's path reaches", () => {
  withProject("ends Changed, not Shared", async ({ project }) => {
    project.write("versions/one/nb.po", HAND_WRITTEN_NB);
    project.write("versions/two/nb.po", HAND_WRITTEN_NB);
    symlinkSync("../one/nb.po", project.path("versions/two/ja.po"));
    symlinkSync("one", project.path("versions/current"));
    const ops: CatalogWriteOps = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);
        symlinkSync("two", project.path("versions/current.next"));
        renameSync(project.path("versions/current.next"), project.path("versions/current"));
      },
    };
    const fs: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) => writeCatalogFile(ops, path, bytes, check),
    };
    configure(project, { catalogs: "versions/current/{locale}.po", locales: ["nb", "ja"] });
    const config = projectConfig(project);
    const OLD = new TextEncoder().encode(HAND_WRITTEN_NB);
    const outcome = await Effect.runPromise(
      CatalogFiles.use((files) =>
        files.write({
          config,
          locale: "nb",
          text: `${HAND_WRITTEN_NB}\nmsgid "Ready"\nmsgstr ""\n`,
          guard: { _tag: "IfHolds", bytes: OLD },
        })
      ).pipe(Effect.provide(projectServices(CatalogFiles.layer(fs))))
    );

    expect({
      outcome,
      one: project.read("versions/one/nb.po"),
      files: readdirSync(project.path("versions/one")),
    }).toEqual({ outcome: { _tag: "Changed" }, one: HAND_WRITTEN_NB, files: ["nb.po"] });
  });
});

// Unit under test: `CatalogFiles.write` on Node's files in a real directory, under `IfHolds`, with catalogs at
// `versions/current/{locale}.po` and `current` relinked from `one` to `two` during the final check's peer lookup, once
// that lookup has resolved ja's path: `two/nb.po` holds the same bytes as `one/nb.po`, and `two/ja.po` links to
// `../one/nb.po`, so the file nb's bytes were staged for is now ja's. Then the write the caller's guarded retry
// re-plans, with the same guard. Oracle: the contract by hand: the path no longer lands on the staged target when the
// rename would run, so the first write ends `Changed` and `one/nb.po`, ja's file now, keeps the bytes it held; the
// retry lands on `two/nb.po`, which holds what the guard may replace, and writes it, reporting the bytes it renamed in:
// its text's UTF-8 encoding (`TextEncoder`).
describe("a guarded write whose path is retargeted during its final peer lookup", () => {
  withProject("ends Changed, and its retry writes the file the path now lands on", async ({ project }) => {
    project.write("versions/one/nb.po", HAND_WRITTEN_NB);
    project.write("versions/two/nb.po", HAND_WRITTEN_NB);
    symlinkSync("../one/nb.po", project.path("versions/two/ja.po"));
    symlinkSync("one", project.path("versions/current"));
    let switched = false;
    const fs: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) =>
        NODE_CATALOG_FILES.write(path, bytes, {
          ...check,
          sharedWith: (target) => {
            const other = check.sharedWith(target);

            if (!switched) {
              switched = true;
              symlinkSync("two", project.path("versions/current.next"));
              renameSync(project.path("versions/current.next"), project.path("versions/current"));
            }

            return other;
          },
        }),
    };
    configure(project, { catalogs: "versions/current/{locale}.po", locales: ["nb", "ja"] });
    const config = projectConfig(project);
    const OLD = new TextEncoder().encode(HAND_WRITTEN_NB);
    // Not ASCII, so the bytes the write reports are those of its UTF-8 encoding, not of any single-byte one.
    const NEW = `${HAND_WRITTEN_NB}\nmsgid "Ready"\nmsgstr "Klar for sjåføren"\n`;
    const write = () =>
      Effect.runPromise(
        CatalogFiles.use((files) =>
          files.write({
            config,
            locale: "nb",
            text: NEW,
            guard: { _tag: "IfHolds", bytes: OLD },
          })
        ).pipe(Effect.provide(projectServices(CatalogFiles.layer(fs))))
      );
    const first = await write();
    const one = project.read("versions/one/nb.po");
    const retry = await write();

    expect({
      first,
      one,
      // The bytes as values: `Written.bytes` is a `Uint8Array`, whatever writer encodes it.
      retry: retry._tag === "Written" ? { _tag: retry._tag, bytes: [...retry.bytes] } : retry,
      two: project.read("versions/two/nb.po"),
      ja: project.read("versions/current/ja.po"),
      files: readdirSync(project.path("versions/one")),
    }).toEqual({
      first: { _tag: "Changed" },
      one: HAND_WRITTEN_NB,
      retry: { _tag: "Written", bytes: [...new TextEncoder().encode(NEW)] },
      two: NEW,
      ja: HAND_WRITTEN_NB,
      files: ["nb.po"],
    });
  });
});
