import * as Cause from "effect/Cause";
import * as CliConfig from "effect/cli/CliConfig";
import * as CliOutput from "effect/cli/CliOutput";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process, { execPath } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";

import { CliPlatform, cliProgram, exitCodeOf } from "../src/cli-run";
import { projectServices } from "../src/project-services";
import { Reporter } from "../src/reporter";
import { CatalogSync } from "../src/watch";
import { FileEvents } from "../src/watch-trees";
import { AS_VALUE, NOT_BOUND, UNTRACED_T } from "./extract-expectations";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";

const CONFIG = { include: ["src/**/*.{ts,tsx}"], catalogs: "messages/{locale}.po", locales: ["nb"] };
const PAGE = `import { T, Val, useT, msg } from "@elmeragroup/intl/react";
const STATUS = { open: msg("Open", { context: "status" }) };
export function Page({ name }: { name: string }) {
  const t = useT();
  return <p title={t("Order {id}", { id: "1" })}><T>Hello <Val name={name} />, read the <a href="/t">terms</a>.</T>{t.from(STATUS.open)}</p>;
}
`;
const HEADER = `msgid ""
msgstr ""
"Content-Type: text/plain; charset=utf-8\\n"
"Content-Transfer-Encoding: 8bit\\n"
"Language: nb\\n"
"X-Elmera-Serializer: 1\\n"
`;
const TRANSLATIONS: ReadonlyArray<readonly [string, string]> = [
  ["Hello {name}, read the <x0>terms</x0>.", "Hei {name}, les <x0>vilkårene</x0>."],
  ["Open", "Åpen"],
  ["Order {id}", "Ordre {id}"],
];

// Each test owns its project (see `Project`): every helper below takes it, and no test reads a shared root after an
// await, so one that overruns cannot touch the next test's files. Every wait ends by the project's deadline.
const it = test.extend("project", ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-cli-", task.timeout);
  onCleanup(close);
  project.write("elmera-intl.json", JSON.stringify(CONFIG));
  project.write("src/page.tsx", PAGE);

  return project;
});

type CliRun = { readonly code: number; readonly stdout: string; readonly stderr: string };

// The built `elmera-intl` executable, spawned as a user's shell runs it: its bytes on stdout and stderr and its exit
// code are the CLI's contract, whatever runs behind them.
const BIN = fileURLToPath(new URL("../bin/elmera-intl.js", import.meta.url));

// The timeout of a test that spawns the executable. Every spawn's hang guard is the project's deadline (a CLI that
// starts watching never exits on its own, and one that outlives a signal is still blocked), so the guard decides and
// the test fails before its timeout.
const BIN_TEST = { timeout: 20_000 };

function bin(project: Project, ...args: Array<string>): CliRun {
  const run = spawnSync(execPath, [BIN, ...args], {
    cwd: project.root,
    encoding: "utf8",
    ...project.spawnGuard(),
  });

  return { code: run.status ?? Number.NaN, stdout: run.stdout, stderr: run.stderr };
}

// `cliProgram` in-process, under `settings` (a host's own effect/cli settings, as a host runtime that provides Node's
// services may), its exit read as the executable reads it. A crash rejects with the thrown Error, so a test fails on
// the crash itself, not on what a later step finds missing; the bin tests own a crash's exit 2.
async function inProcess<ROut>(
  project: Project,
  args: ReadonlyArray<string>,
  settings: Layer.Layer<ROut>
): Promise<CliRun> {
  let stdout = "";
  let stderr = "";
  const io = Reporter.layer({
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  const exit = await project.within(
    Effect.runPromiseExit(
      cliProgram(args, { cwd: project.root }).pipe(
        Effect.provide([
          CliPlatform,
          settings,
          io,
          Layer.provideMerge(CatalogSync.layer(), projectServices()),
          FileEvents.layer(),
        ])
      )
    ),
    `elmera-intl ${args.join(" ")}`
  );

  if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) {
    throw Cause.squash(exit.cause);
  }

  return { code: exitCodeOf(exit), stdout, stderr };
}

async function cli(project: Project, ...args: Array<string>): Promise<CliRun> {
  return inProcess(project, args, Layer.empty);
}

type CheckReport = {
  readonly schemaVersion: number;
  readonly ok: boolean;
  readonly problems: ReadonlyArray<{
    readonly code: string;
    readonly message: string;
    readonly key?: string;
    readonly fix: string;
    readonly file?: string;
    readonly line?: number;
    readonly column?: number;
    readonly locale?: string;
  }>;
  readonly messages: number;
  readonly unreachable: ReadonlyArray<object>;
};
type CheckRun = { readonly code: number; readonly report: CheckReport };

function readReport(text: string): CheckReport {
  const value: unknown = JSON.parse(text);

  // SAFETY: text is the CLI's --json report, the contract these tests assert; a wrong shape fails the expectations
  // that read it.
  return value as CheckReport;
}

async function check(project: Project): Promise<CheckRun> {
  const { code, stdout } = await cli(project, "check", "--json");
  const report = readReport(stdout);

  return { code, report };
}

async function translateAll(project: Project): Promise<void> {
  let po = project.read("messages/nb.po");
  for (const [source, translation] of TRANSLATIONS) {
    po = po.replace(
      `msgid ${JSON.stringify(source)}\nmsgstr ""`,
      `msgid ${JSON.stringify(source)}\nmsgstr ${JSON.stringify(translation)}`
    );
  }
  project.write("messages/nb.po", po);
  expect((await cli(project, "extract")).code).toBe(0);
}

// Unit under test: the elmera-intl CLI. Oracle: the PO text and problem codes written out per case.
describe("extract", () => {
  it("writes a sorted PO with tag comments and line-free references, and nothing else", async ({
    project,
  }) => {
    const { code, stdout } = await cli(project, "extract");
    expect(code).toBe(0);
    expect(stdout).toBe("3 messages; wrote 1 file(s)\n");
    expect(project.read("messages/nb.po")).toBe(`${HEADER}
#. <x0> = <a href>
#: src/page.tsx
msgid "Hello {name}, read the <x0>terms</x0>."
msgstr ""

#: src/page.tsx
msgctxt "status"
msgid "Open"
msgstr ""

#: src/page.tsx
msgid "Order {id}"
msgstr ""
`);
    expect(readdirSync(project.path("messages"))).toEqual(["nb.po"]);
  });

  it("keeps translations, and rewrites nothing on an unchanged rerun", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    const before = project.read("messages/nb.po");
    // A fixed past mtime: a rewrite of the same bytes still moves it, and watchers key off it.
    const past = new Date("2001-02-03T04:05:06Z");
    utimesSync(project.path("messages/nb.po"), past, past);
    expect((await cli(project, "extract")).stdout).toBe("3 messages; wrote 0 file(s)\n");
    expect(project.read("messages/nb.po")).toBe(before);
    expect(statSync(project.path("messages/nb.po")).mtime).toEqual(past);
  });

  it("drops entries no source uses", async ({ project }) => {
    await cli(project, "extract");
    project.write(
      "src/page.tsx",
      `import { useT } from "@elmeragroup/intl/react";\nexport function P() { const t = useT(); return t("Order {id}", { id: "1" }); }\n`
    );
    await cli(project, "extract");
    expect(project.read("messages/nb.po")).not.toContain("Open");
  });

  it("writes nothing when a source cannot be extracted, and points at it", async ({ project }) => {
    project.write(
      "src/bad.tsx",
      `import { useT } from "@elmeragroup/intl/react";\nexport function B(label: string) {\n  const t = useT();\n  return t(label);\n}\n`
    );
    const { code, stderr } = await cli(project, "extract");
    expect(code).toBe(1);
    expect(stderr).toContain("src/bad.tsx:4:9: ExtractFailed: t() takes a string literal");
    expect(() => project.read("messages/nb.po")).toThrow();
  });

  // A catalog path that cannot be read as a file (a symbolic link that loops, a path through a regular file) reads as
  // absent, as the layer 4 CLI read it (62bfdb1): a malformed catalog beside it is the one problem, exit 1, and nothing
  // is written. Neither path is looked up before its read.
  it.for([
    {
      blocked: "a self-looping symbolic link",
      catalogs: "messages/{locale}.po",
      nb: "messages/nb.po",
      block: (project: Project) => {
        symlinkSync("sv.po", project.path("messages/sv.po"));
      },
    },
    {
      blocked: "a regular file where its directory goes",
      catalogs: "messages/{locale}/catalog.po",
      nb: "messages/nb/catalog.po",
      block: (project: Project) => {
        project.write("messages/sv", "");
      },
    },
  ])("reports a malformed catalog beside $blocked", async ({ catalogs, nb, block }, { project }) => {
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, catalogs, locales: ["nb", "sv"] }));
    project.write(nb, `msgid "Broken\n`);
    block(project);
    const { code, stdout } = await cli(project, "extract", "--json");
    const report = readReport(stdout);

    // A refusal is the same envelope, its schema version included.
    expect({
      code,
      schemaVersion: report.schemaVersion,
      problems: report.problems.map(({ code: problem }) => problem),
    }).toEqual({
      code: 1,
      schemaVersion: 1,
      problems: ["CatalogUnreadable"],
    });
    expect(project.read(nb)).toBe(`msgid "Broken\n`);
  });

  // #18: `messages/{locale}/../catalog.po` with `messages/sv/` present and `messages/nb/` absent reads nb's catalog as
  // absent; writing it creates `messages/nb/`, so nb's path then reaches the catalog sv names, and nb's catalog, merged
  // from nothing, replaces sv's translation. A `..` after a `{locale}` segment is where a created directory can change
  // the file a path names, so the config refuses it. Oracle: the contract by hand: the problem names the field, and the
  // translation of a message the sources use is still there (on the code before, both modes ended with nb's empty one).
  it.for(["extract", "extract --watch"])(
    "refuses a catalogs pattern that climbs out of a {locale} directory, keeping the translation (%s)",
    BIN_TEST,
    (command, { project }) => {
      project.write(
        "elmera-intl.json",
        JSON.stringify({
          ...CONFIG,
          catalogs: `${project.root}/messages/{locale}/../catalog.po`,
          locales: ["sv", "nb"],
        })
      );
      project.write("messages/sv/.keep", "");
      project.write("messages/catalog.po", 'msgctxt "status"\nmsgid "Open"\nmsgstr "Öppen"\n');
      const run = bin(project, ...command.split(" "));

      expect({ code: run.code, catalog: project.read("messages/catalog.po") }).toEqual({
        code: 1,
        catalog: 'msgctxt "status"\nmsgid "Open"\nmsgstr "Öppen"\n',
      });
      expect(run.stderr).toContain(
        '"catalogs" must not hold a ".." segment anywhere after the first segment holding {locale} (a directory the sync creates could make two locales\' paths name one catalog)'
      );
    }
  );

  it("refuses to overwrite a PO it cannot read", async ({ project }) => {
    await cli(project, "extract");
    project.write("messages/nb.po", `# translator note\n${project.read("messages/nb.po")}`);
    const { code, stderr } = await cli(project, "extract");
    expect(code).toBe(1);
    expect(stderr).toContain("CatalogUnreadable");
    expect(project.read("messages/nb.po")).toContain("# translator note");
  });
});

describe("check", () => {
  it("passes a fully translated, extracted project", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    const { code, report } = await check(project);
    expect([code, report.ok, report.problems]).toEqual([0, true, []]);
  });

  const codes = async (project: Project): Promise<Array<string>> =>
    (await check(project)).report.problems.map((problem) => problem.code);

  it("reports untranslated messages", async ({ project }) => {
    await cli(project, "extract");
    expect((await check(project)).code).toBe(1);
    expect(await codes(project)).toEqual(["TranslationMissing", "TranslationMissing", "TranslationMissing"]);
  });

  it("reports a catalog missing a new source message, and an obsolete entry", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write("src/page.tsx", PAGE.replace("Order {id}", "Ordered {id}"));
    expect((await check(project)).report.problems.map((problem) => [problem.code, problem.key])).toEqual([
      ["CatalogOutOfSync", "Ordered {id}"],
      ["CatalogOutOfSync", "Order {id}"],
    ]);
  });

  // A `CatalogShared` refusal ends the catalog phase before any catalog is read, as `extract`'s does: a shared file the
  // user cannot read is refused, never a crash. Oracle: the contract by hand: exit 1, the JSON envelope with sv's one
  // `CatalogShared` and the page's three messages; the code before read nb's catalog and crashed (exit 2, no stdout).
  it.for([
    { access: "unreadable", mode: 0o000 },
    { access: "write-only", mode: 0o200 },
  ])(
    "refuses hard-linked catalogs that are $access with the JSON envelope",
    async ({ mode }, { project }) => {
      project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, locales: ["nb", "sv"] }));
      project.write("messages/nb.po", "");
      linkSync(project.path("messages/nb.po"), project.path("messages/sv.po"));
      chmodSync(project.path("messages/nb.po"), mode);
      const { code, stdout } = await cli(project, "check", "--json");
      const report = readReport(stdout);

      expect({
        code,
        schemaVersion: report.schemaVersion,
        problems: report.problems.map(({ code: problem, file }) => [problem, file]),
        messages: report.messages,
      }).toEqual({ code: 1, schemaVersion: 1, problems: [["CatalogShared", "messages/sv.po"]], messages: 3 });
    }
  );

  // Oracle: a pair found by search (the 36^7 hash space makes one rare, so it is pinned here, not searched for).
  it("reports two messages that share a wire key", async ({ project }) => {
    project.write(
      "src/collide.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const A = msg("Order 577786");\nexport const B = msg("Order 634976");\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    expect((await check(project)).report.problems.filter(({ code }) => code === "KeyCollision")).toEqual([
      expect.objectContaining({ key: "Order 634976" }),
    ]);
  });

  // The compiled artifact, dry-formatted as the loaders compile it: a currency Intl rejects parses fine and passes
  // every slot check, and would throw only when rendered.
  it("reports a translation that throws when formatted", async ({ project }) => {
    project.write(
      "src/price.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const P = msg("{n, number, ::currency/NOK}");\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          'msgid "{n, number, ::currency/NOK}"\nmsgstr ""',
          'msgid "{n, number, ::currency/NOK}"\nmsgstr "{n, number, ::currency/NOKK}"'
        )
    );
    expect((await check(project)).report.problems.map(({ code, key }) => [code, key])).toEqual([
      ["TranslationUnformattable", "{n, number, ::currency/NOK}"],
    ]);
  });

  // Each translation is dry-formatted with the other rules, not only once they all passed: one run names both fixes.
  // Oracle: Intl rejects the currency NOKK, and `{nr}` is not the source's `{id}`.
  it("reports a translation that throws beside another entry's slot problem", async ({ project }) => {
    project.write(
      "src/price.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const P = msg("{n, number, ::currency/NOK}");\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace('msgstr "Ordre {id}"', 'msgstr "Ordre {nr}"')
        .replace(
          'msgid "{n, number, ::currency/NOK}"\nmsgstr ""',
          'msgid "{n, number, ::currency/NOK}"\nmsgstr "{n, number, ::currency/NOKK}"'
        )
    );
    expect((await check(project)).report.problems.map(({ code, key }) => [code, key])).toEqual([
      ["PlaceholderMismatch", "Order {id}"],
      ["TranslationUnformattable", "{n, number, ::currency/NOK}"],
    ]);
  });

  // Oracle: CLDR's plural rules, as the category table in plural-categories.test.ts holds them: nb cardinals are one and
  // other, nb ordinals other alone, so no count selects `few` or an ordinal `one`; exact `=0` always applies.
  it("reports a translation's arm keyed by a category its locale never selects", async ({ project }) => {
    const plural = "{n, plural, one {# item} other {# items}}";
    const ordinal = "{n, selectordinal, one {#st} other {#th}}";
    project.write(
      "src/count.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const P = msg(${JSON.stringify(plural)});\nexport const O = msg(${JSON.stringify(ordinal)});\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          `msgid ${JSON.stringify(plural)}\nmsgstr ""`,
          `msgid ${JSON.stringify(plural)}\nmsgstr "{n, plural, =0 {ingen} one {# vare} few {# varer} other {# varer}}"`
        )
        .replace(
          `msgid ${JSON.stringify(ordinal)}\nmsgstr ""`,
          `msgid ${JSON.stringify(ordinal)}\nmsgstr "{n, selectordinal, one {#.} other {#.}}"`
        )
    );
    const { code, report } = await check(project);

    expect(code).toBe(1);
    expect(
      report.problems.map(({ code: problem, key, message, fix }) => [problem, key, message, fix])
    ).toEqual([
      [
        "PluralCategoryUnreachable",
        plural,
        "{n, plural} arm `few` is a category nb never selects (its cardinal categories: one, other)",
        "remove the `few` arm from the msgstr in messages/nb.po, or key it `=N` for an exact number",
      ],
      [
        "PluralCategoryUnreachable",
        ordinal,
        "{n, selectordinal} arm `one` is a category nb never selects (its ordinal categories: other)",
        "remove the `one` arm from the msgstr in messages/nb.po, or key it `=N` for an exact number",
      ],
    ]);
  });

  // An English source is judged in en, apart from its translations: `zero` is no English cardinal category, and `many`
  // no English ordinal one (CLDR: one, two, few, other), while the translation's arms are nb's own.
  it("reports a source's arm keyed by a category English never selects", async ({ project }) => {
    const plural = "{n, plural, zero {none} one {# item} other {# items}}";
    const ordinal = "{n, selectordinal, one {#st} two {#nd} few {#rd} many {#th!} other {#th}}";
    project.write(
      "src/count.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const P = msg(${JSON.stringify(plural)});\nexport const O = msg(${JSON.stringify(ordinal)});\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          `msgid ${JSON.stringify(plural)}\nmsgstr ""`,
          `msgid ${JSON.stringify(plural)}\nmsgstr "{n, plural, =0 {ingen} one {# vare} other {# varer}}"`
        )
        .replace(
          `msgid ${JSON.stringify(ordinal)}\nmsgstr ""`,
          `msgid ${JSON.stringify(ordinal)}\nmsgstr "{n, selectordinal, other {#.}}"`
        )
    );

    expect(
      (await check(project)).report.problems.map(({ code, file, locale, key, message }) => [
        code,
        file,
        locale,
        key,
        message,
      ])
    ).toEqual([
      [
        "PluralCategoryUnreachable",
        "src/count.tsx",
        undefined,
        plural,
        "{n, plural} arm `zero` is a category en never selects (its cardinal categories: one, other)",
      ],
      [
        "PluralCategoryUnreachable",
        "src/count.tsx",
        undefined,
        ordinal,
        "{n, selectordinal} arm `many` is a category en never selects (its ordinal categories: one, two, few, other)",
      ],
    ]);
  });

  // Oracle: CLDR's nb cardinals (0 and 2 are `other`, 1 is `one`) and the runtime's dispatch, by hand: the msgstr's
  // `other` renders "mål" alone for 0, 2 and up, where the source shows the count, and keeps no `=0` for the source's.
  it("reports a translation that drops its source's count or exact case", async ({ project }) => {
    const plural = "{n, plural, =0 {No goals} one {# goal} other {# goals}}";
    project.write(
      "src/goals.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const G = msg(${JSON.stringify(plural)});\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          `msgid ${JSON.stringify(plural)}\nmsgstr ""`,
          `msgid ${JSON.stringify(plural)}\nmsgstr "{n, plural, one {# mål} other {mål}}"`
        )
    );
    const { code, report } = await check(project);

    expect(code).toBe(1);
    expect(
      report.problems.map(({ code: problem, locale, key, message, fix }) => [
        problem,
        locale,
        key,
        message,
        fix,
      ])
    ).toEqual([
      [
        "PluralCountDropped",
        "nb",
        plural,
        "{n, plural} arm `other` renders one text for 0 and 2 without showing the count, where the source tells them apart",
        "show the count in that arm (`#` or {n, number}), or give the counts it covers arms of their own (`=N` for one number) in the msgstr in messages/nb.po",
      ],
      [
        "ExactCaseDropped",
        "nb",
        plural,
        "the source's {n, plural} arm `=0` renders for n = 0, and the translation renders no `=0` arm of a {n, plural} there",
        "add a `=0` arm to {n, plural} in the msgstr in messages/nb.po, in every branch that renders for n = 0",
      ],
    ]);
  });

  // `ignore-same` lets the English stand, not its plural arms: copied into ja, whose only cardinal category is other
  // (CLDR), the English `one` arm is text no count renders.
  it("judges the arms of an identical translation flagged ignore-same in its locale", async ({ project }) => {
    const plural = "{n, plural, one {# item} other {# items}}";
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, locales: ["ja"] }));
    project.write(
      "src/page.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const P = msg(${JSON.stringify(plural)});\n`
    );
    await cli(project, "extract");
    project.write(
      "messages/ja.po",
      project
        .read("messages/ja.po")
        .replace(
          `msgid ${JSON.stringify(plural)}\nmsgstr ""`,
          `#, ignore-same\nmsgid ${JSON.stringify(plural)}\nmsgstr ${JSON.stringify(plural)}`
        )
    );

    expect(
      (await check(project)).report.problems.map(({ code, locale, key, message }) => [
        code,
        locale,
        key,
        message,
      ])
    ).toEqual([
      [
        "PluralCategoryUnreachable",
        "ja",
        plural,
        "{n, plural} arm `one` is a category ja never selects (its cardinal categories: other)",
      ],
    ]);
  });

  // Oracle: Intl rejects `currency: "NOKK"`; the named style is only invalid through the app's formats module.
  it("dry-formats with the formats module the config names, and reports one that does not load", async ({
    project,
  }) => {
    project.write(
      "src/price.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const P = msg("{n, number, money}");\n`
    );
    project.write(
      "intl-formats.ts",
      `export const formats = { number: { money: { style: "currency", currency: "NOKK" } } };\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          'msgid "{n, number, money}"\nmsgstr ""',
          'msgid "{n, number, money}"\nmsgstr "{n, number, money} kr"'
        )
    );
    expect(await codes(project)).toEqual([]);

    // The source is judged with the sources, before any catalog, so its problem comes first.
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "intl-formats.ts" }));
    expect((await check(project)).report.problems.map(({ code, key }) => [code, key])).toEqual([
      ["SourceUnformattable", "{n, number, money}"],
      ["TranslationUnformattable", "{n, number, money}"],
    ]);

    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "missing.ts" }));
    expect(await codes(project)).toEqual(["FormatsInvalid"]);
  });

  // A read that fails reads as Node's synchronous read words it, as the layer 5 CLI's reads were (963d3e4): a directory
  // where the config or the formats module goes, and a NUL in the formats path. Oracle: 963d3e4's JSON reasons, as
  // literals (Node's asynchronous read names the directory's path on Linux; the synchronous one never does).
  it("words a config or formats module it cannot read as Node's synchronous read does", async ({
    project,
  }) => {
    mkdirSync(project.path("dir.ts"));
    const reasons = async (formats: string) => {
      project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats }));
      const { code, report } = await check(project);

      return [code, report.problems.map(({ code: problem, message }) => [problem, message])];
    };

    expect(await reasons("dir.ts")).toEqual([
      1,
      [["FormatsInvalid", "cannot load: EISDIR: illegal operation on a directory, read"]],
    ]);
    expect(await reasons("f\u0000.ts")).toEqual([
      1,
      [
        [
          "FormatsInvalid",
          `cannot load: The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received '${project.root}/f\\x00.ts'`,
        ],
      ],
    ]);

    rmSync(project.path("elmera-intl.json"));
    mkdirSync(project.path("elmera-intl.json"));
    const { code, report } = await check(project);
    expect([code, report.problems.map(({ message }) => message)]).toEqual([
      1,
      ["not JSON: EISDIR: illegal operation on a directory, read"],
    ]);
  });

  // The child's output fits spawnSync's 1 MiB cap when the formats themselves do: it prints the formats as JSON and
  // nothing else, as 963d3e4's did. Oracle: 963d3e4, where these formats, about 30 bytes under the cap once printed,
  // load, and a clean project's check passes.
  it("loads a formats module whose printed formats fit just under the 1 MiB cap", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write("intl-formats.ts", `export const formats = { number: { ["x".repeat(1_048_510)]: {} } };\n`);
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "intl-formats.ts" }));
    const { code, report } = await check(project);

    expect([code, report.problems]).toEqual([0, []]);
  });

  // The formats module is evaluated by `spawnSync`, whose semantics the CLI's output carries (963d3e4): its 1 MiB
  // output cap and ENOBUFS, stdout decoded with a byte order mark kept, and stderr kept when a signal ends the child.
  // Oracle: 963d3e4's reasons, as literals.
  it.for([
    [
      "more than 1 MiB of output",
      `process.stdout.write("x".repeat(1_100_000));\nexport const formats = {};\n`,
      `cannot load: spawnSync ${execPath} ENOBUFS`,
    ],
    [
      "a byte order mark before the export",
      `process.stdout.write("\\uFEFF");\nexport const formats = {};\n`,
      "cannot load: the module writes to stdout when loaded",
    ],
    [
      "stderr, then a SIGTERM",
      `import { writeSync } from "node:fs";\nwriteSync(2, "formats init stopped\\n");\nprocess.kill(process.pid, "SIGTERM");\nexport const formats = {};\n`,
      "cannot load: formats init stopped",
    ],
  ] as const)(
    "reports a formats module that loads with %s",
    async ([_label, module, reason], { project }) => {
      await cli(project, "extract");
      await translateAll(project);
      project.write("intl-formats.ts", module);
      project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "intl-formats.ts" }));
      const { code, report } = await check(project);

      expect([code, report.problems.map(({ code: problem, message }) => [problem, message])]).toEqual([
        1,
        [["FormatsInvalid", reason]],
      ]);
    }
  );

  // The evaluating Node's diagnostics name its own script: a stable module whose top-level await never settles is
  // reported with Node's warning, which quotes the line of that script. Oracle: 963d3e4's script and the stack's base
  // (c2cf828), whose text this is, line 2 of `[eval1]` in the child's working directory (the project root); the
  // comparison with the text read lives in a preload, so the script and its diagnostics stay as they were.
  it(
    "reports a formats module whose top-level await never settles as the base did",
    BIN_TEST,
    ({ project }) => {
      project.write("package.json", `{ "type": "module" }\n`);
      project.write("formats.js", "await new Promise(() => {});\nexport const formats = {};\n");
      project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "formats.js" }));
      const run = bin(project, "check", "--json");

      expect([run.code, readReport(run.stdout).problems.map(({ message }) => message)]).toEqual([
        1,
        [
          `cannot load: Warning: Detected unsettled top-level await at ${pathToFileURL(realpathSync(project.root)).href}/[eval1]:2\nconst { formats } = await import(process.argv[1]);\n                    ^`,
        ],
      ]);
    }
  );

  // The child reads the module's text from stdin to EOF before the module loads, so the module sees stdin at EOF, as
  // it did when stdin carried nothing. Oracle: the contract by hand: a module that reads stdin gets "".
  it("gives the formats module stdin at EOF", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "intl-formats.ts",
      `import { readFileSync } from "node:fs";\nconst stdin = readFileSync(0, "utf8");\nif (stdin !== "") throw new Error(\`stdin held \${stdin.length} characters\`);\nexport const formats = {};\n`
    );
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "intl-formats.ts" }));
    const { code, report } = await check(project);

    expect([code, report.problems]).toEqual([0, []]);
  });

  // The host's NODE_OPTIONS belong to the host: the evaluating Node runs without them. Oracle: the contract by hand: a
  // preload in NODE_OPTIONS that records each process it runs in records the executable alone (no Node flags), never
  // the evaluating Node (run with --input-type=module), and the check passes. The executable, so the host's environment
  // is its own. The module binds a name, outside the static subset, so a Node evaluates it.
  it("evaluates the formats module without the host's NODE_OPTIONS", BIN_TEST, async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "intl-formats.ts",
      `const currency = "NOK";\nexport const formats = { number: { money: { style: "currency", currency } } };\n`
    );
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "intl-formats.ts" }));
    const log = project.path("preloaded.log");
    project.write(
      "preload.cjs",
      `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.execArgv) + "\\n");\n`
    );
    const run = spawnSync(execPath, [BIN, "check", "--json"], {
      cwd: project.root,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: `--require=${project.path("preload.cjs")}` },
      ...project.spawnGuard(),
    });

    expect({
      status: run.status,
      problems: readReport(run.stdout).problems,
      preloaded: project
        .read("preloaded.log")
        .split("\n")
        .filter((line) => line !== ""),
    }).toEqual({ status: 0, problems: [], preloaded: ["[]"] });
  });

  // Oracle: CLDR's nb and en `one`, which is 1 alone among integers: the exact arms take it, and the search cannot
  // prove that, so check lists the arm as information and passes.
  it("lists an arm no sample reaches, and passes", async ({ project }) => {
    const source = "{n, plural, =1 {exactly one} =-1 {minus one} one {one} other {#}}";
    project.write(
      "src/count.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const C = msg(${JSON.stringify(source)});\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          `msgid ${JSON.stringify(source)}\nmsgstr ""`,
          `msgid ${JSON.stringify(source)}\nmsgstr ${JSON.stringify(source.replace("exactly one", "nøyaktig én"))}`
        )
    );

    const { code, report } = await check(project);

    expect([code, report.ok, report.problems, report.unreachable]).toEqual([
      0,
      true,
      [],
      [
        { locale: "nb", key: source, arm: "n:one", reason: "not-sampled" },
        { locale: "en", key: source, arm: "n:one", reason: "not-sampled" },
      ],
    ]);
  });

  // Oracle: JSON, which the formats cross to reach the runtime: it turns Infinity and NaN into null (which Intl rejects
  // as out of range) and a Date into a string.
  it.for([
    ["Infinity", "Infinity"],
    ["NaN", "NaN"],
    ["a Date", "new Date(0)"],
  ])("reports a formats option that is not JSON: %s", async ([_label, value], { project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "intl-formats.ts",
      `export const formats = { number: { precise: { maximumFractionDigits: ${value} } } };\n`
    );
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "intl-formats.ts" }));

    expect((await check(project)).report.problems.map(({ code, message }) => [code, message])).toEqual([
      ["FormatsInvalid", expect.stringContaining("formats.number.precise.maximumFractionDigits")],
    ]);
  });

  it.for([
    ["a translation that does not compile", "Ordre {id", "TranslationInvalid"],
    ["a renamed placeholder", "Ordre {nr}", "PlaceholderMismatch"],
    // `{id}` takes text: a number or date format rejects "A-1" at runtime.
    ["a text placeholder formatted as a number", "Ordre {id, number}", "ArgumentKindMismatch"],
    ["a text placeholder formatted as a date", "Ordre {id, date, short}", "ArgumentKindMismatch"],
    ["a text placeholder used as a plural", "{id, plural, other {Ordre #}}", "ArgumentKindMismatch"],
  ] as const)("reports %s", async ([_label, translation, code], { project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project.read("messages/nb.po").replace('msgstr "Ordre {id}"', `msgstr ${JSON.stringify(translation)}`)
    );
    await cli(project, "extract");
    expect(await codes(project)).toEqual([code]);
  });

  // The reviewer's mutation: an msgstr left as the English renders English and passed every slot check.
  it("reports a translation identical to its source", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project.read("messages/nb.po").replace('msgstr "Ordre {id}"', 'msgstr "Order {id}"')
    );
    expect((await check(project)).report.problems.map(({ code, key }) => [code, key])).toEqual([
      ["TranslationIdenticalToSource", "Order {id}"],
    ]);
  });

  const flagged = '#, ignore-same\nmsgid "Order {id}"';

  it("accepts an identical translation flagged ignore-same, and extract keeps the flag", async ({
    project,
  }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace('msgid "Order {id}"', flagged)
        .replace('msgstr "Ordre {id}"', 'msgstr "Order {id}"')
    );
    expect((await cli(project, "extract")).code).toBe(0);
    expect(project.read("messages/nb.po")).toContain(flagged);
    const { code, report } = await check(project);
    expect([code, report.problems]).toEqual([0, []]);
  });

  // The flag answers only whether the English may stand: the msgstr is still formatted in nb, so an identical translation
  // that throws there is reported for nb as well as for its source. Oracle: Intl rejects the currency NOKK.
  it("dry-formats an identical translation flagged ignore-same", async ({ project }) => {
    const price = "{n, number, ::currency/NOKK}";
    project.write(
      "src/price.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const P = msg(${JSON.stringify(price)});\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          `msgid ${JSON.stringify(price)}\nmsgstr ""`,
          `#, ignore-same\nmsgid ${JSON.stringify(price)}\nmsgstr ${JSON.stringify(price)}`
        )
    );
    expect(
      (await check(project)).report.problems.map(({ code, file, locale }) => [code, file, locale])
    ).toEqual([
      ["SourceUnformattable", "src/price.tsx", undefined],
      ["TranslationUnformattable", "messages/nb.po", "nb"],
    ]);
  });

  // Oracle: GNU msgcat 1.0, which reads every `#,` line of an entry and writes one, comma-separated, `fuzzy` first.
  it.for([
    ["split, ignore-same first", "#, ignore-same\n#, fuzzy"],
    ["split, fuzzy first", "#, fuzzy\n#, ignore-same"],
    ["one line", "#, ignore-same, fuzzy"],
  ])("keeps every flag when they are %s", async ([_label, flagLines], { project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace('msgid "Order {id}"', `${flagLines}\nmsgid "Order {id}"`)
        .replace('msgstr "Ordre {id}"', 'msgstr "Order {id}"')
    );
    expect((await check(project)).report.problems).toEqual([]);
    expect((await cli(project, "extract")).code).toBe(0);
    expect(project.read("messages/nb.po")).toContain('#, fuzzy, ignore-same\nmsgid "Order {id}"');
    const { code, report } = await check(project);
    expect([code, report.problems]).toEqual([0, []]);
  });

  // Oracle: GNU msgcat 1.0, run on each input: an entry ends where the next one starts, blank line or not, and an
  // obsolete (`#~`) entry keeps its own comments, comments after the last entry are dropped, and a comment-only block
  // between blank lines goes to the next entry. Extract drops obsolete entries, as it drops every unused one. The
  // first case is the bugs reviewer's input, with the fixture's message for their `Admin`.
  const openEntry = '#: src/page.tsx\nmsgctxt "status"\nmsgid "Open"\nmsgstr "Åpen"\n';
  const orderEntry = '#: src/page.tsx\nmsgid "Order {id}"\nmsgstr "Ordre {id}"\n';
  const fuzzyOrder = '#, fuzzy\nmsgid "Order {id}"\nmsgstr "Order {id}"\n';
  const obsoleteEntry = '#~ msgid "Old"\n#~ msgstr "Old"\n';
  const obsolete = `#, ignore-same\n${obsoleteEntry}`;
  it.for([
    [
      "an obsolete entry runs into the next",
      `${openEntry}\n${obsolete}${fuzzyOrder}`,
      `${openEntry}\n#: src/page.tsx\n${fuzzyOrder}`,
    ],
    [
      "an obsolete entry ends at a blank line",
      `${openEntry}\n${obsolete}\n${fuzzyOrder}`,
      `${openEntry}\n#: src/page.tsx\n${fuzzyOrder}`,
    ],
    [
      "an obsolete entry sits between two entries with no blank line",
      `${openEntry}${obsoleteEntry}${fuzzyOrder}`,
      `${openEntry}\n#: src/page.tsx\n${fuzzyOrder}`,
    ],
    [
      "two entries have no blank line between them",
      `#, ignore-same\nmsgctxt "status"\nmsgid "Open"\nmsgstr "Open"\n${fuzzyOrder}`,
      `#: src/page.tsx\n#, ignore-same\nmsgctxt "status"\nmsgid "Open"\nmsgstr "Open"\n\n#: src/page.tsx\n${fuzzyOrder}`,
    ],
    [
      "an extracted comment follows the last entry",
      `${openEntry}\n${fuzzyOrder}#. trailing note\n`,
      `${openEntry}\n#: src/page.tsx\n${fuzzyOrder}`,
    ],
    [
      "a reference follows the last entry",
      `${openEntry}\n${fuzzyOrder}#: src/old.tsx\n`,
      `${openEntry}\n#: src/page.tsx\n${fuzzyOrder}`,
    ],
    [
      "a flag follows the last entry",
      `${openEntry}\n${fuzzyOrder}#, ignore-same\n`,
      `${openEntry}\n#: src/page.tsx\n${fuzzyOrder}`,
    ],
    [
      "a comment-only block sits between blank lines",
      `${openEntry}\n#, fuzzy\n\nmsgid "Order {id}"\nmsgstr "Order {id}"\n`,
      `${openEntry}\n#: src/page.tsx\n${fuzzyOrder}`,
    ],
  ] as const)(
    "keeps each entry's flags to itself when %s",
    async ([_label, entries, extracted], { project }) => {
      await cli(project, "extract");
      await translateAll(project);
      project.write(
        "messages/nb.po",
        project.read("messages/nb.po").replace(`${openEntry}\n${orderEntry}`, entries)
      );
      const problems = async (): Promise<[number, Array<[string, string | undefined]>]> => {
        const { code, report } = await check(project);

        return [code, report.problems.map((problem) => [problem.code, problem.key])];
      };
      const identical = [1, [["TranslationIdenticalToSource", "Order {id}"]]];
      expect(await problems()).toEqual(identical);
      expect((await cli(project, "extract")).code).toBe(0);
      expect(project.read("messages/nb.po").slice(-extracted.length - 2)).toBe(`\n\n${extracted}`);
      expect(await problems()).toEqual(identical);
    }
  );

  // Oracle: GNU msgcat 1.0, which reads a keyword followed by a tab, a form feed, a vertical tab, a carriage return or
  // nothing before its quote as it reads one followed by a space: each case writes back as `msgctxt "status"\nmsgid
  // "Open"\nmsgstr "Åpen"`. The page's "Open" in context "status" and the verb file's "Open" without one keep their own
  // translations through check and extract.
  it.for([
    ["a tab follows msgctxt", 'msgctxt\t"status"\nmsgid "Open"\nmsgstr "Åpen"'],
    ["a tab follows every keyword", 'msgctxt\t"status"\nmsgid\t"Open"\nmsgstr\t"Åpen"'],
    ["a tab and spaces follow msgctxt", 'msgctxt\t  "status"\nmsgid "Open"\nmsgstr "Åpen"'],
    ["msgctxt meets its quote", 'msgctxt"status"\nmsgid "Open"\nmsgstr "Åpen"'],
    ["a carriage return follows every keyword", 'msgctxt\r"status"\nmsgid\r"Open"\nmsgstr\r"Åpen"'],
    [
      "a form feed and a vertical tab follow every keyword",
      'msgctxt\f\v"status"\nmsgid\f\v"Open"\nmsgstr\f\v"Åpen"',
    ],
  ] as const)("keeps each entry's context when %s", async ([_label, status], { project }) => {
    project.write(
      "src/verb.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const OPEN = msg("Open");\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    // `translateAll` gave the first "Open", the verb file's, the status's "Åpen": the verb takes "Åpne" of its own.
    const verb = '#: src/verb.tsx\nmsgid "Open"\nmsgstr "Åpne"';
    const translated = project
      .read("messages/nb.po")
      .replace('#: src/verb.tsx\nmsgid "Open"\nmsgstr "Åpen"', verb);
    const spaced = 'msgctxt "status"\nmsgid "Open"\nmsgstr "Åpen"';
    project.write("messages/nb.po", translated.replace('msgctxt "status"\nmsgid "Open"\nmsgstr ""', status));
    const problems = async () => {
      const { code, report } = await check(project);

      return [code, report.problems.map((problem) => problem.code)];
    };
    const expected = translated.replace('msgctxt "status"\nmsgid "Open"\nmsgstr ""', spaced);

    expect([expected.includes(verb), expected.includes(spaced)]).toEqual([true, true]);
    expect(await problems()).toEqual([0, []]);
    expect((await cli(project, "extract")).code).toBe(0);
    expect(project.read("messages/nb.po")).toBe(expected);
    expect(await problems()).toEqual([0, []]);
  });

  // Oracle: GNU msgcat 1.0, which joins the quoted strings of one keyword line and reads `\"` in one as a quote: each
  // case writes back as the entry's one string (`msgctxt "statusverb"`), so its context, and with it its translation,
  // is kept through extract.
  it.for([
    ["two strings meet msgctxt", "statusverb", 'msgctxt"status" "verb"\nmsgid\t"Open"\nmsgstr\t"Åpne"'],
    [
      "a split context before a tabbed msgid",
      "statusverb",
      'msgctxt "status" "verb"\nmsgid\t"Open"\nmsgstr\t"Åpne"',
    ],
    [
      "a split msgid after a tabbed context",
      "statusverb",
      'msgctxt\t"statusverb"\nmsgid "Op" "en"\nmsgstr\t"Åpne"',
    ],
    ["two strings follow a tab", 'ver" "b', 'msgctxt\t"ver\\" " "\\"b"\nmsgid\t"Open"\nmsgstr\t"Åpne"'],
    ["an escaped quote follows a tab", 'say "hi"', 'msgctxt\t"say \\"hi\\""\nmsgid\t"Open"\nmsgstr\t"Åpne"'],
    [
      "two strings continue a tabbed context",
      "statusverb",
      'msgctxt\t"status"\n"ve"\t"rb"\nmsgid\t"Open"\nmsgstr\t"Åpne"',
    ],
    [
      "two strings continue a context",
      "statusverb",
      'msgctxt "status"\n"ve" "rb"\nmsgid "Open"\nmsgstr "Åpne"',
    ],
    [
      "two strings continue a tabbed msgid",
      "statusverb",
      'msgctxt\t"statusverb"\nmsgid\t"O"\n"p"\t"en"\nmsgstr\t"Åpne"',
    ],
  ] as const)("reads one context from %s", async ([_label, context, written], { project }) => {
    project.write(
      "src/verb.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const OPEN = msg("Open", { context: ${JSON.stringify(context)} });\n`
    );
    await cli(project, "extract");
    const entry = `msgctxt ${JSON.stringify(context)}\nmsgid "Open"\nmsgstr`;
    const translated = project.read("messages/nb.po").replace(`${entry} ""`, `${entry} "Åpne"`);
    project.write("messages/nb.po", translated.replace(`${entry} "Åpne"`, written));

    expect(translated).toContain(`${entry} "Åpne"`);
    expect((await cli(project, "extract")).code).toBe(0);
    expect(project.read("messages/nb.po")).toBe(translated);
  });

  // Oracle: the catalog key, `keyOf`, which joins a context and its source with U+0004: a hand-edited `msgid
  // "verb\u0004Open"` would be the key of "Open" in context "verb", whose entry it replaced, and carry "Wrong" to it.
  // A first entry with an empty msgid and msgstr is the header only without a context, so an entry with a context there,
  // after the header's blank line, is a message whose context is a key's too. Check and extract refuse the file, which
  // extract leaves as it was.
  const verb = 'msgctxt "verb"\nmsgid "Open"\nmsgstr ""';
  it.for([
    [
      "its msgid",
      (text: string) => text.replace(verb, 'msgid "verb\u0004Open"\nmsgstr "Wrong"'),
      'msgid "verb\\u0004Open" holds U+0004, which separates a context from its source in the catalog key, so it could name another message; remove the character',
    ],
    [
      "the context of a first entry with an empty msgid",
      (text: string) => text.replace("\n\n", '\n\nmsgctxt "verb\u0004Open"\nmsgid ""\nmsgstr ""\n\n'),
      'msgctxt "verb\\u0004Open" holds U+0004, which separates a context from its source in the catalog key, so it could name another message; remove the character',
    ],
  ] as const)("refuses a catalog with U+0004 in %s", async ([_label, alias, reason], { project }) => {
    project.write(
      "src/verb.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const OPEN = msg("Open", { context: "verb" });\n`
    );
    await cli(project, "extract");
    const aliased = alias(project.read("messages/nb.po"));
    project.write("messages/nb.po", aliased);
    const { code, report } = await check(project);

    expect(aliased).toContain("verb\u0004Open");
    expect([
      code,
      report.problems
        .filter((problem) => problem.code === "CatalogUnreadable")
        .map(({ locale, message }) => [locale, message]),
    ]).toEqual([1, [["nb", reason]]]);
    expect((await cli(project, "extract")).code).toBe(1);
    expect(project.read("messages/nb.po")).toBe(aliased);
  });

  it("reports an ignore-same flag on a translation that differs from its source", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write("messages/nb.po", project.read("messages/nb.po").replace('msgid "Order {id}"', flagged));
    expect((await check(project)).report.problems.map(({ code, key }) => [code, key])).toEqual([
      ["IgnoreSameUnused", "Order {id}"],
    ]);
  });

  it("extracts a <Select> inside <T> and checks its translation", async ({ project }) => {
    project.write(
      "src/pick.tsx",
      `import { T, Select } from "@elmeragroup/intl/react";\nexport const Pick = ({ kind }: { kind: string }) => <T>Pick <b><Select kind={kind} _a="A" other="O" /></b></T>;\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    const source = 'msgid "Pick <x0>{kind, select, a {A} other {O}}</x0>"\nmsgstr ""';
    expect(project.read("messages/nb.po")).toContain(source);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          source,
          source.replace('msgstr ""', 'msgstr "Velg <x0>{kind, select, a {Å} other {Ø}}</x0>"')
        )
    );
    const { code, report } = await check(project);
    expect([code, report.problems]).toEqual([0, []]);
  });

  it("accepts a text placeholder used as a select", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace('msgstr "Ordre {id}"', 'msgstr "Ordre {id, select, other {{id}}}"')
    );
    await cli(project, "extract");
    expect(await codes(project)).toEqual([]);
  });

  // A plain `{x}` takes text only, so a number or date shown plainly fails at runtime, and so does text that is no number
  // formatted as a number.
  it.for([
    [
      "{n} inside a plural",
      "{n, plural, one {# order} other {# orders}}",
      "{n, plural, one {{n} ordre} other {{n} ordrer}}",
      ["ArgumentKindConflict"],
    ],
    ["a number shown plainly", "{n, number} orders", "{n} ordrer", ["ArgumentKindMismatch"]],
    // The source's plain `{n}` takes text, so the translation may not demand a number.
    ["a plain argument formatted as a number", "{n} orders", "{n, number} ordrer", ["ArgumentKindMismatch"]],
    ["a date shown plainly", "Due {d, date, short}", "Forfall {d}", ["ArgumentKindMismatch"]],
    ["a number formatted as a date", "{n, number} orders", "{n, date} ordrer", ["ArgumentKindMismatch"]],
    // No one value renders in every use: text fails `{n, number}`, a number fails `{n}`.
    [
      "a source using an argument as text and as a number",
      "{state, select, count {{n, number} items} other {Item {n}}}",
      "{state, select, count {{n} varer} other {Vare {n}}}",
      ["ArgumentKindConflict"],
    ],
    [
      "a source using an argument as a number and as a date",
      "{d, number} on {d, date}",
      "{d, number} den {d, date}",
      ["ArgumentKindConflict"],
    ],
    [
      "a translation using a number argument plainly in one branch",
      "{state, select, count {{n, number} items} other {Item {n, number}}}",
      "{state, select, count {{n, number} varer} other {Vare {n}}}",
      ["ArgumentKindConflict"],
    ],
    [
      "{n, number} in every branch",
      "{state, select, count {{n, number} items} other {Item {n, number}}}",
      "{state, select, count {{n, number} varer} other {Vare {n, number}}}",
      [],
    ],
    [
      "# and {n, number} in a plural",
      "{n, plural, one {# item} other {{n, number} items}}",
      "{n, plural, one {# vare} other {{n, number} varer}}",
      [],
    ],
    [
      "a select and a plain use of one argument",
      "{s, select, a {A} other {{s}}}",
      "{s, select, a {Å} other {{s}}}",
      [],
    ],
  ] as const)("judges %s", async ([_label, source, translation, expected], { project }) => {
    project.write(
      "src/kinds.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const d = msg(${JSON.stringify(source)});\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          `msgid ${JSON.stringify(source)}\nmsgstr ""`,
          `msgid ${JSON.stringify(source)}\nmsgstr ${JSON.stringify(translation)}`
        )
    );
    await cli(project, "extract");
    expect(await codes(project)).toEqual(expected);
  });

  it("reports a dropped tag", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    const po = project.read("messages/nb.po");
    project.write(
      "messages/nb.po",
      po.replace("Hei {name}, les <x0>vilkårene</x0>.", "Hei {name}, les vilkårene.")
    );
    await cli(project, "extract");
    expect(await codes(project)).toEqual(["TagMismatch"]);
  });

  // A `t.rich` source may hold a tag inside a selector's arms, where one arm renders at a time: the tag is dropped or
  // added by what a render shows, not by how often it is written.
  it.for([
    ["a dropped tag", "Read the <b>terms</b>", "Les vilkårene", ["TagMismatch"]],
    ["an invented tag", "Read the terms", "Les <b>vilkårene</b>", ["TagMismatch"]],
    ["one of two dropped", "<b>Now</b> or <b>later</b>", "<b>Nå</b> eller senere", ["TagMismatch"]],
    ["moved tags", "Hi <b>{name}</b>, <a>pay</a>", "<a>Betal <b>nå</b></a>, {name}", []],
    [
      "a tag moved out of the arms",
      "{n, plural, one {<b>#</b> item} other {<b>#</b> items}}",
      "<b>{n, plural, one {# vare} other {# varer}}</b>",
      [],
    ],
    [
      "a tag dropped from one arm",
      "{n, plural, one {<b>#</b> item} other {<b>#</b> items}}",
      "{n, plural, one {# vare} other {<b>#</b> varer}}",
      ["TagMismatch"],
    ],
    [
      "a tag only one arm has",
      "{n, plural, =0 {None} other {<b>#</b> items}}",
      "{n, plural, =0 {Ingen} one {<b>#</b> vare} other {<b>#</b> varer}}",
      [],
    ],
  ] as const)("judges %s of t.rich", async ([_label, source, translation, expected], { project }) => {
    project.write(
      "src/rich.ts",
      `import { createIntl } from "@elmeragroup/intl/core";\nexport const rich = (options, values) => { const { t } = createIntl(options); return t.rich(${JSON.stringify(source)}, values); };\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(
          `msgid ${JSON.stringify(source)}\nmsgstr ""`,
          `msgid ${JSON.stringify(source)}\nmsgstr ${JSON.stringify(translation)}`
        )
    );
    expect(await codes(project)).toEqual(expected);
  });

  it("accepts reordered tags", async ({ project }) => {
    project.write(
      "src/two.tsx",
      `import { T } from "@elmeragroup/intl/react";\nexport const two = <T>Read <a href="/a">this</a> and <b>that</b></T>;\n`
    );
    await cli(project, "extract");
    await translateAll(project);
    const source = "Read <x0>this</x0> and <x1>that</x1>";
    const po = project.read("messages/nb.po");
    project.write(
      "messages/nb.po",
      po.replace(
        `msgid "${source}"\nmsgstr ""`,
        `msgid "${source}"\nmsgstr "Les <x1>det</x1> og <x0>dette</x0>"`
      )
    );
    await cli(project, "extract");
    expect(await codes(project)).toEqual([]);
  });

  it("reports a catalog keyed by another serializer version, and extract refuses to rewrite it", async ({
    project,
  }) => {
    await cli(project, "extract");
    await translateAll(project);
    const stale = project.read("messages/nb.po").replace("X-Elmera-Serializer: 1", "X-Elmera-Serializer: 0");
    project.write("messages/nb.po", stale);
    const { report } = await check(project);
    expect(report.problems.map((problem) => problem.code)).toEqual(["SerializerMismatch"]);
    expect(report.problems[0]?.fix).toContain("move each msgstr to its re-keyed msgid by hand");
    expect((await cli(project, "extract")).code).toBe(1);
    expect(project.read("messages/nb.po")).toBe(stale);
  });

  it("reports a missing catalog", async ({ project }) => {
    expect(await codes(project)).toEqual(["CatalogMissing"]);
  });

  it("reports an include pattern that matches no file, and extract writes nothing", async ({ project }) => {
    project.write(
      "elmera-intl.json",
      JSON.stringify({ ...CONFIG, include: [...CONFIG.include, "missing/**/*.tsx"] })
    );
    expect(await codes(project)).toContain("IncludeUnmatched");
    expect((await cli(project, "extract")).code).toBe(1);
    expect(existsSync(project.path("messages/nb.po"))).toBe(false);
  });

  it("skips a directory whose name matches an include pattern", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    project.write("src/odd.tsx/readme.md", "a directory named like a source file");
    const { code, report } = await check(project);
    expect([code, report.ok]).toEqual([0, true]);
  });

  it("skips a dangling symlink that matches an include pattern", async ({ project }) => {
    await cli(project, "extract");
    await translateAll(project);
    symlinkSync(project.path("src/deleted.tsx"), project.path("src/dangling.tsx"));
    const { code, report } = await check(project);
    expect([code, report.ok]).toEqual([0, true]);
  });

  // Oracle: the report tooling parses, written out by hand: two-space indentation, keys in the order schemaVersion, ok,
  // problems, messages, written, unreachable, and a trailing newline. Each keyed problem's `wire` is its key's wire key
  // as a reference cyrb53 computes it (bryc's published function, reduced mod 36^7 to seven base-36 digits as
  // `hashKey`'s documentation states), run apart from this package.
  it("writes only the JSON report to stdout", BIN_TEST, async ({ project }) => {
    await cli(project, "extract");
    const untranslated = (key: string, wire: string) => `    {
      "code": "TranslationMissing",
      "message": "untranslated",
      "fix": "translate it in messages/nb.po, then run \`elmera-intl extract\`",
      "file": "messages/nb.po",
      "locale": "nb",
      "key": ${key},
      "wire": "${wire}"
    }`;
    const { code, stdout, stderr } = bin(project, "check", "--json");
    expect([code, stderr]).toEqual([1, ""]);
    expect(stdout).toBe(`{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
${[untranslated('"Hello {name}, read the <x0>terms</x0>."', "ly2632c"), untranslated('"status\\u0004Open"', "z7q0321"), untranslated('"Order {id}"', "0yj642b")].join(",\n")}
  ],
  "messages": 3,
  "written": [],
  "unreachable": []
}
`);
  });

  // Unit under test: `check --json` on a project that was never extracted. Oracle: the document written out by hand: a
  // file-level problem carries no key, so no `wire`.
  it("reports a file-level problem without a wire key", async ({ project }) => {
    const { code, stdout } = await cli(project, "check", "--json");
    expect(code).toBe(1);
    expect(stdout).toBe(`{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
    {
      "code": "CatalogMissing",
      "message": "messages/nb.po does not exist",
      "fix": "run \`elmera-intl extract\`",
      "file": "messages/nb.po",
      "locale": "nb"
    }
  ],
  "messages": 3,
  "written": [],
  "unreachable": []
}
`);
  });
});

describe("usage", BIN_TEST, () => {
  // Oracle: the usage text, written out by hand.
  const USAGE = `usage: elmera-intl <extract|check> [--json] [--config <path to elmera-intl.json>]
       elmera-intl extract --watch [--poll <ms>] [--config <path to elmera-intl.json>]
       elmera-intl todo [--locale <locale> [--limit <n> | --inherited]] [--json] [--config <path to elmera-intl.json>]
       elmera-intl apply [<patch file> | -] [--json] [--config <path to elmera-intl.json>]
       elmera-intl init --agent [--json] [--config <path to elmera-intl.json>]
       elmera-intl explain <problem code | agents>
`;
  // Oracle: every problem code, written out by hand in the registry's order.
  const CODES =
    "the codes are AgentsBlockInvalid, ArgumentKindConflict, ArgumentKindMismatch, ArmProbeMismatch, CatalogChanged, CatalogClimbsMissing, CatalogCodecMismatch, CatalogDuplicateEntry, CatalogInvalid, CatalogMissing, CatalogOutOfSync, CatalogShared, CatalogUnreadable, ConfigInvalid, EmptyMessage, EntryAlreadyTranslated, EntryChanged, EntryUnknown, ExactCaseDropped, ExtractFailed, FormatsInvalid, IgnoreSameUnused, IncludeUnmatched, KeyCollision, LocaleNotTranslatable, OutsideTurbopackRoots, PatchInvalid, PlaceholderMismatch, PluralCategoryUnreachable, PluralCountDropped, SerializerMismatch, SourceInvalid, SourceUnformattable, SyncFailed, TagMismatch, TranslationIdenticalToSource, TranslationInvalid, TranslationMissing, TranslationUnformattable, WatchFailed";

  it.for([
    ["an unknown command", ["translate"], "unknown command: translate"],
    ["no command", [], "unknown command: (none)"],
    ["an unknown flag", ["check", "--unknown", "--json"], "unexpected argument: --unknown"],
    ["--config without a value", ["check", "--config"], "--config needs a path"],
    ["--config followed by a flag", ["check", "--config", "--json"], "--config needs a path"],
    ["a stray argument", ["check", "extra"], "unexpected argument: extra"],
    ["a repeated flag", ["check", "--json", "--json"], "unexpected argument: --json"],
    // Flag values only as separate arguments, and no `--` terminator: both are arguments the parser rejects.
    ["a flag with an inline value", ["check", "--json=yes"], "unexpected argument: --json=yes"],
    ["an argument terminator", ["check", "--"], "unexpected argument: --"],
    // effect/cli's lexer would read each of these differently: a flag given its value, `--` as the end of the flags
    // (leaving `--json` an argument), and `-hj` as two short flags. Bytes from the layer 1 parser.
    [
      "a value flag with an inline value",
      ["check", "--config=x.json"],
      "unexpected argument: --config=x.json",
    ],
    ["a boolean flag with an inline false", ["check", "--json=false"], "unexpected argument: --json=false"],
    ["an argument terminator before a flag", ["check", "--", "--json"], "unexpected argument: --"],
    ["a cluster of short flags", ["check", "-hj"], "unexpected argument: -hj"],
    ["an inline value in the command's place", ["--json=1", "check"], "unknown command: --json=1"],
    // The first failing argument, reading left to right, where effect/cli reports flags before arguments.
    ["a stray argument before an unknown flag", ["check", "extra", "--jsn"], "unexpected argument: extra"],
    [
      "a repeated --config with no value",
      ["check", "--config", "a", "--config"],
      "unexpected argument: --config",
    ],
    [
      "an out-of-range --poll before its repeat",
      ["extract", "--watch", "--poll", "5", "--poll", "9"],
      "--poll 5: the interval must be between 10 and 2147483647 milliseconds",
    ],
    // effect/cli's lexer reads `-5` as a value, which a numeric flag would parse; the contract takes digits only.
    // The booleans are presence-only: no negated form, and a value never attaches to one. Bytes from layer 1.
    ["a negated --json", ["extract", "--no-json"], "unexpected argument: --no-json"],
    ["a value after --json", ["extract", "--json", "false"], "unexpected argument: false"],
    ["a value after --watch", ["extract", "--watch", "false"], "unexpected argument: false"],
    ["a negated --watch", ["extract", "--no-watch"], "unexpected argument: --no-watch"],
    // A --poll value is judged as an interval, whatever it reads like.
    [
      "--poll with words for an interval",
      ["extract", "--watch", "--poll", "2 occurrences"],
      "--poll needs an interval in milliseconds, such as --poll 200",
    ],
    [
      "--poll with a negative interval",
      ["extract", "--watch", "--poll", "-5"],
      "--poll needs an interval in milliseconds, such as --poll 200",
    ],
    // --watch runs instead of exiting; with check or --json it is refused before anything starts.
    ["--watch with check", ["check", "--watch"], "--watch goes with extract only, without --json"],
    [
      "--watch with --json",
      ["extract", "--watch", "--json"],
      "--watch goes with extract only, without --json",
    ],
    // `--poll` takes a whole number of milliseconds from 10 to 2^31 - 1, and only with `--watch`: Node turns a delay
    // past 2^31 - 1 ms into 1 ms, which would scan without pause, and under 10 ms a walk per tick is a continuous scan.
    ["--poll without --watch", ["extract", "--poll", "50"], "--poll goes with extract --watch only"],
    [
      "--poll with no interval",
      ["extract", "--watch", "--poll"],
      "--poll needs an interval in milliseconds, such as --poll 200",
    ],
    [
      "--poll with a zero interval",
      ["extract", "--watch", "--poll", "0"],
      "--poll 0: the interval must be between 10 and 2147483647 milliseconds",
    ],
    [
      "--poll with a fraction",
      ["extract", "--watch", "--poll", "1.5"],
      "--poll needs an interval in milliseconds, such as --poll 200",
    ],
    [
      "--poll past Node's timer range",
      ["extract", "--watch", "--poll", "2147483648"],
      "--poll 2147483648: the interval must be between 10 and 2147483647 milliseconds",
    ],
    [
      "--poll under the 10 ms floor",
      ["extract", "--watch", "--poll", "5"],
      "--poll 5: the interval must be between 10 and 2147483647 milliseconds",
    ],
    // The to-do command reads `extract` and `check`'s syntax, with `--locale` and `--limit` its own: `check` does not know them,
    // and `--limit` (a whole number of items, at least 1) goes with `--locale`.
    ["--locale with check", ["check", "--locale", "nb"], "unexpected argument: --locale"],
    ["--watch with todo", ["todo", "--watch"], "unexpected argument: --watch"],
    ["todo --locale without a locale", ["todo", "--locale"], "--locale needs a locale, such as --locale nb"],
    [
      "todo --locale followed by a flag",
      ["todo", "--locale", "--json"],
      "--locale needs a locale, such as --locale nb",
    ],
    ["todo --limit without --locale", ["todo", "--limit", "5"], "--limit goes with --locale only"],
    [
      "todo --inherited without --locale",
      ["todo", "--inherited"],
      "--inherited goes with --locale only, without --limit",
    ],
    [
      "todo --inherited with --limit",
      ["todo", "--locale", "nb", "--limit", "5", "--inherited"],
      "--inherited goes with --locale only, without --limit",
    ],
    [
      "todo --limit 0",
      ["todo", "--locale", "nb", "--limit", "0"],
      "--limit needs a number of items, at least 1, such as --limit 40",
    ],
    [
      "todo --limit with a fraction",
      ["todo", "--locale", "nb", "--limit", "1.5"],
      "--limit needs a number of items, at least 1, such as --limit 40",
    ],
    [
      "a repeated todo --locale",
      ["todo", "--locale", "nb", "--locale", "sv"],
      "unexpected argument: --locale",
    ],
    // `apply` takes at most one patch file (`-`, or none, is standard input), then the to-do list's flags but `--locale`.
    ["apply with two patch files", ["apply", "a.json", "b.json"], "unexpected argument: b.json"],
    ["apply with a file and -", ["apply", "-", "a.json"], "unexpected argument: a.json"],
    ["apply --locale", ["apply", "--locale", "nb"], "unexpected argument: --locale"],
    ["apply --watch", ["apply", "--watch"], "unexpected argument: --watch"],
    ["apply --config without a path", ["apply", "a.json", "--config"], "--config needs a path"],
    ["a repeated apply --json", ["apply", "--json", "--json"], "unexpected argument: --json"],
    // `init` writes the agent block only, so `--agent` is required; it reads the to-do list's flags but `--locale`.
    ["init without --agent", ["init"], "init needs --agent: it writes the agent block to AGENTS.md"],
    [
      "init --json without --agent",
      ["init", "--json"],
      "init needs --agent: it writes the agent block to AGENTS.md",
    ],
    [
      "init --agent with a stray argument",
      ["init", "--agent", "AGENTS.md"],
      "unexpected argument: AGENTS.md",
    ],
    ["a repeated init --agent", ["init", "--agent", "--agent"], "unexpected argument: --agent"],
    ["init --agent --config without a path", ["init", "--agent", "--config"], "--config needs a path"],
    // `explain` takes one problem code, exactly as problems carry it, and names the codes near one it does not know.
    ["explain without a code", ["explain"], `explain needs a problem code; ${CODES}`],
    [
      "explain with a misspelled code",
      ["explain", "TranslationMising"],
      "unknown problem code: TranslationMising; did you mean TranslationMissing?",
    ],
    [
      "explain with part of several codes",
      ["explain", "catalog"],
      "unknown problem code: catalog; did you mean CatalogChanged, CatalogClimbsMissing, CatalogCodecMismatch, CatalogDuplicateEntry, CatalogInvalid, CatalogMissing, CatalogOutOfSync, CatalogShared, CatalogUnreadable?",
    ],
    // A path is no code: the page is looked up only for a code the registry holds.
    ["explain with a path", ["explain", "../../README"], `unknown problem code: ../../README; ${CODES}`],
    ["explain with a flag", ["explain", "TranslationMissing", "--json"], "unexpected argument: --json"],
    [
      "explain with two codes",
      ["explain", "TranslationMissing", "TagMismatch"],
      "unexpected argument: TagMismatch",
    ],
  ] as const)("exits 2 with usage on %s", ([_label, args, reason], { project }) => {
    const { code, stdout, stderr } = bin(project, ...args);
    expect([code, stdout]).toEqual([2, ""]);
    expect(stderr).toBe(`${reason}\n${USAGE}`);
    // Refused before anything runs: no catalog is written.
    expect(existsSync(project.path("messages"))).toBe(false);
  });

  // `--config` takes the next argument as its path unless it starts with `--`, so `-x` is a path (one that does not
  // exist), where effect/cli's lexer would read a short flag and report the path missing.
  it("takes an argument that looks like a short flag as the --config path", ({ project }) => {
    const { code, stdout, stderr } = bin(project, "check", "--config", "-x");
    const path = join(realpathSync(project.root), "-x");
    expect([code, stdout]).toEqual([1, "0 messages; 1 problem(s)\n"]);
    expect(stderr.split("\n")[0]).toBe(`${path}: ConfigInvalid: ${path} not found`);
  });

  // Unit under test: `cliProgram` under a host's own effect/cli settings, as a host runtime that provides Node's
  // services may (layer 4). Oracle: the usage row for `--poll abc` above. The host's built-in flags and presenter must
  // change neither the grammar nor where the output goes: its presenter is never called.
  it("keeps its usage errors to the Reporter under a host's effect/cli settings", async ({ project }) => {
    const presented: Array<string> = [];
    const settings = Layer.merge(
      CliConfig.layer(),
      CliOutput.layerPresenter({
        present: (event) =>
          Effect.sync(() => {
            presented.push(event._tag);
          }),
      })
    );
    const { code, stdout, stderr } = await inProcess(
      project,
      ["extract", "--watch", "--poll", "abc"],
      settings
    );

    expect([code, presented, stdout]).toEqual([2, [], ""]);
    expect(stderr).toBe(`--poll needs an interval in milliseconds, such as --poll 200\n${USAGE}`);
  });

  // Unit under test: `cliProgram` under a host runtime whose effect/cli settings carry a global setting of its own, one
  // whose flag is required. Oracle: the usage row for `check --watch` above: no setting a host provides is part of the
  // CLI's grammar.
  it("keeps its grammar under a host's own global setting", async ({ project }) => {
    // A setting in the place of effect/cli's `--log-level`, with a flag of its own that every invocation would need.
    const hostSetting = GlobalFlag.Setting("log-level")({
      flag: Flag.String("region").pipe(Flag.map(() => Option.none<LogLevel.LogLevel>())),
    });
    const { code, stdout, stderr } = await inProcess(
      project,
      ["check", "--watch"],
      CliConfig.layer({ builtIns: [hostSetting] })
    );

    expect([code, stdout]).toEqual([2, ""]);
    expect(stderr).toBe(`--watch goes with extract only, without --json\n${USAGE}`);
  });

  it("names the fix for a missing config", async ({ project }) => {
    rmSync(project.path("elmera-intl.json"));
    const { code, stderr } = await cli(project, "check");
    expect(code).toBe(1);
    expect(stderr).toContain("ConfigInvalid");
    expect(stderr).toContain('fix: write elmera-intl.json as { "include"');
  });

  // The watcher never sees a file outside the root, so extraction must not scan one either.
  it.for([
    ["include", "src/../../shared/**/*.tsx", '"../shared/**/*.tsx"'],
    ["exclude", "/abs/**", '"/abs/**"'],
  ] as const)(
    "rejects an %s pattern reaching outside the project root",
    async ([field, pattern, reported], { project }) => {
      project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, [field]: [pattern] }));
      const { code, stderr } = await cli(project, "check");
      expect(code).toBe(1);
      expect(stderr).toContain(`glob ${reported} reaches outside the project root`);
    }
  );
});

// Unit under test: `elmera-intl explain`. Oracle: the committed page, docs/problems/<code>.md, printed byte for byte on
// stdout, from the sources (in-process) and from the build (the executable).
describe("explain", BIN_TEST, () => {
  const page = (code: string) =>
    readFileSync(fileURLToPath(new URL(`../../docs/problems/${code}.md`, import.meta.url)), "utf8");

  it("prints a problem's page from the sources", async ({ project }) => {
    const run = await cli(project, "explain", "TranslationMissing");
    expect(run).toEqual({ code: 0, stdout: page("TranslationMissing"), stderr: "" });
  });

  it("prints a problem's page from the build", ({ project }) => {
    expect(bin(project, "explain", "CatalogOutOfSync")).toEqual({
      code: 0,
      stdout: page("CatalogOutOfSync"),
      stderr: "",
    });
  });

  // The agent guide, a topic beside the codes: the committed docs/agents.md, from the sources and from the build.
  it("prints the agent guide", async ({ project }) => {
    const guide = readFileSync(fileURLToPath(new URL("../../docs/agents.md", import.meta.url)), "utf8");
    expect(await cli(project, "explain", "agents")).toEqual({ code: 0, stdout: guide, stderr: "" });
    expect(bin(project, "explain", "agents")).toEqual({ code: 0, stdout: guide, stderr: "" });
  });
});

describe("bin", BIN_TEST, () => {
  it("writes a JSON report larger than a pipe buffer in full", async ({ project }) => {
    project.write(
      "src/many.ts",
      `import { msg } from "@elmeragroup/intl/react";\n${Array.from({ length: 1500 }, (_, i) => `msg("Message number ${i} with some padding text");`).join("\n")}\n`
    );
    // Every message untranslated: one problem each.
    expect((await cli(project, "extract")).code).toBe(0);
    const run = spawnSync(execPath, [BIN, "check", "--json"], {
      cwd: project.root,
      encoding: "utf8",
      ...project.spawnGuard(),
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(run.stdout.length).toBeGreaterThan(65536);
    expect([run.status, readReport(run.stdout).problems.length]).toEqual([1, 1503]);
  });

  // The failure surfaces where the write fails, as the layer 4 CLI's did (62bfdb1): nb's catalog is written first, then
  // sv's directory cannot be made through the regular file at its place.
  it("writes the catalogs before one whose directory cannot be made, then exits 2 with that failure", ({
    project,
  }) => {
    project.write(
      "elmera-intl.json",
      JSON.stringify({ ...CONFIG, catalogs: "messages/{locale}/catalog.po", locales: ["nb", "sv"] })
    );
    project.write("messages/sv", "");
    const run = bin(project, "extract");

    expect({
      code: run.code,
      stdout: run.stdout,
      written: existsSync(project.path("messages/nb/catalog.po")),
    }).toEqual({
      code: 2,
      stdout: "",
      written: true,
    });
    expect(run.stderr).toMatch(/^elmera-intl failed: Error: E[A-Z]+: .*mkdir/u);
  });

  // A catalog where a directory stands: check's read of it fails, a crash whose first line is Node's synchronous read's
  // error, as the layer 5 CLI printed it (963d3e4), never with the directory's path after it.
  it("crashes on a catalog that is a directory with Node's synchronous read error", ({ project }) => {
    mkdirSync(project.path("messages/nb.po"), { recursive: true });
    const run = bin(project, "check");

    expect([run.code, run.stdout, run.stderr.split("\n")[0]]).toEqual([
      2,
      "",
      "elmera-intl failed: Error: EISDIR: illegal operation on a directory, read",
    ]);
  });

  // Under Node's permission model, a path the model denies is the crash it was in the layer 5 CLI (963d3e4): its
  // existence check throws ERR_ACCESS_DENIED where it ran, never reading as a missing file, and before any catalog is
  // written. Oracle: 963d3e4's exit 2, stdout and the files written, and its stderr's first line, Node's own message
  // (its sentence after "restricted." varies by Node version).
  const DENIED = "elmera-intl failed: Error: Access to this API has been restricted.";
  const REPOSITORY = fileURLToPath(new URL("../../../..", import.meta.url));
  const permitted = (
    project: Project,
    grants: { readonly read: ReadonlyArray<string>; readonly write: ReadonlyArray<string> },
    ...args: Array<string>
  ): CliRun => {
    const run = spawnSync(
      execPath,
      [
        "--permission",
        "--no-warnings",
        // The extractor's parser is a native addon.
        "--allow-addons",
        ...[REPOSITORY, ...grants.read].map((path) => `--allow-fs-read=${path}`),
        ...grants.write.map((path) => `--allow-fs-write=${path}`),
        BIN,
        ...args,
      ],
      { cwd: realpathSync(project.root), encoding: "utf8", ...project.spawnGuard() }
    );

    return { code: run.status ?? Number.NaN, stdout: run.stdout, stderr: run.stderr };
  };

  it.for(["extract", "check"])(
    "crashes on a config the permission model denies (%s)",
    (command, { project }) => {
      const root = realpathSync(project.root);
      const run = permitted(project, { read: [join(root, "src")], write: [root] }, command);

      expect([run.code, run.stdout, run.stderr.split("\n")[0]?.startsWith(DENIED)]).toEqual([2, "", true]);
    }
  );

  it.for(["extract", "check"])(
    "crashes on a second catalog the permission model denies, writing none (%s)",
    (command, { project }) => {
      const catalogs = realpathSync(mkdtempSync(join(tmpdir(), "elmera-intl-catalogs-")));
      project.defer(() => {
        rmSync(catalogs, { recursive: true, force: true });
      });
      writeFileSync(join(catalogs, "sv.po"), 'msgid ""\nmsgstr ""\n');
      project.write(
        "elmera-intl.json",
        JSON.stringify({ ...CONFIG, catalogs: join(catalogs, "{locale}.po"), locales: ["nb", "sv"] })
      );
      const run = permitted(
        project,
        { read: [realpathSync(project.root), join(catalogs, "nb.po")], write: [catalogs] },
        command
      );

      expect([
        run.code,
        run.stdout,
        run.stderr.split("\n")[0]?.startsWith(DENIED),
        existsSync(join(catalogs, "nb.po")),
      ]).toEqual([2, "", true, false]);
    }
  );

  // On POSIX a backslash is part of a file name: the scan keeps the name as found for every file-system operation, and
  // the catalog's reference spells each backslash as `/`, as it always has. Oracle: 963d3e4, which extracted the one
  // source and wrote its PO, exit 0.
  it.skipIf(process.platform === "win32")("extracts a source whose name holds a backslash", ({ project }) => {
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, include: ["src/**/*.ts"] }));
    project.write(
      "src/odd\\name.ts",
      `import { msg } from "@elmeragroup/intl/react";\nexport const M = msg("Odd");\n`
    );
    const run = bin(project, "extract");

    expect([run.code, run.stdout, run.stderr]).toEqual([0, "1 messages; wrote 1 file(s)\n", ""]);
    expect(project.read("messages/nb.po")).toContain('#: src/odd/name.ts\nmsgid "Odd"\nmsgstr ""\n');
  });

  it("exits 2 and names the failure when the CLI throws", ({ project }) => {
    // A file where the catalog directory goes: extract's mkdir throws, an I/O failure the CLI does not classify.
    project.write("messages", "");
    const run = bin(project, "extract");
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(/^elmera-intl failed: Error:/u);
  });

  // Only a running watch takes SIGINT and SIGTERM: a one-shot command, and a watch still reading its config, keep Node's
  // default, so a signal ends the process at once, with no output. Oracle: the layer 1 executable, which installed its
  // handlers only once a watch's config had loaded: killed by the signal, no exit code, nothing written. The config is
  // a FIFO the test opens and never writes, so the CLI is blocked reading it when the signal lands (the writer's open
  // resolves once the CLI opens it to read), and stays blocked unless the signal ends it.
  it.for([
    ["a check", "SIGINT", ["check"]],
    ["a check", "SIGTERM", ["check"]],
    ["a watch reading its config", "SIGINT", ["extract", "--watch"]],
    ["a watch reading its config", "SIGTERM", ["extract", "--watch"]],
  ] as const)("ends %s at once on %s", async ([_label, signal, args], { project }) => {
    execFileSync("mkfifo", [project.path("fifo.json")]);
    // A hang guard: a CLI that outlived the signal is still blocked on the config, and ends by SIGKILL instead.
    const child = spawn(execPath, [BIN, ...args, "--config", "fifo.json"], {
      cwd: project.root,
      ...project.spawnGuard(),
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
    const closed = new Promise<readonly [number | null, NodeJS.Signals | null]>((done) => {
      child.on("close", (code, killedBy) => {
        done([code, killedBy]);
      });
    });
    const config = await project.openFifoWriter("fifo.json");
    child.kill(signal);
    const ended = await closed;
    config.close();

    expect([...ended, output]).toEqual([null, signal, ""]);
  });

  it("exits quietly when the reader closes the pipe early", async ({ project }) => {
    project.write(
      "src/many.ts",
      `import { msg } from "@elmeragroup/intl/react";\n${Array.from({ length: 1500 }, (_, i) => `msg("Message number ${i} with some padding text");`).join("\n")}\n`
    );
    expect((await cli(project, "extract")).code).toBe(0);
    const child = spawn(execPath, [BIN, "check", "--json"], { cwd: project.root, ...project.spawnGuard() });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    // `| head -c 60`: take the first chunk, then close the pipe while the report is still being written.
    child.stdout.once("data", () => {
      child.stdout.destroy();
    });
    const code = await new Promise<number | null>((done) => {
      child.on("close", (status) => {
        done(status);
      });
    });
    expect([code, stderr]).toEqual([1, ""]);
  });
});

// The built oxlint executable and the plugin as a consumer's `.oxlintrc.json` loads it: lint's file overrides are applied
// by oxlint itself, which RuleTester does not run.
const OXLINT = fileURLToPath(new URL("../../node_modules/.bin/oxlint", import.meta.url));
const OXLINT_PLUGIN = fileURLToPath(new URL("../../dist/tools/oxlint.js", import.meta.url));
// A Next.js dynamic segment: both tools read `[lng]` as a glob class matching one letter, so the configs escape its `[`.
const LEGACY = "src/app/[lng]/page.tsx";
const LEGACY_GLOB = "src/app/[[]lng]/page.tsx";
// Beside the legacy file, and the path the unescaped class `[lng]` matches instead of it.
const SIBLINGS = ["src/app/[lng]/current.tsx", "src/app/l/page.tsx"];

/** One oxlint run: its exit code and the files it reported, sorted. */
type OxlintRun = { readonly code: number; readonly reported: ReadonlyArray<string> };

function oxlint(
  project: Project,
  overrides: ReadonlyArray<{ readonly files: ReadonlyArray<string>; readonly rules: Record<string, string> }>
): OxlintRun {
  project.write(
    ".oxlintrc.json",
    JSON.stringify({
      // Only this rule reports, so every reported file is one extraction rejects.
      categories: { correctness: "off" },
      plugins: [],
      jsPlugins: [{ name: "elmera-intl", specifier: OXLINT_PLUGIN }],
      rules: { "elmera-intl/extractable": "error" },
      overrides,
    })
  );
  const run = spawnSync(OXLINT, ["-c", ".oxlintrc.json", "-f", "unix"], {
    cwd: project.root,
    encoding: "utf8",
    ...project.spawnGuard(),
  });
  const reported = new Set(
    run.stdout.split("\n").flatMap((line) => /^(.+?):\d+:\d+: /u.exec(line)?.[1] ?? [])
  );

  return { code: run.status ?? Number.NaN, reported: [...reported].toSorted() };
}

// Unit under test: the `/ui` rename rule through the built plugin as oxlint loads it, where a TypeScript file's unused
// import may be gone before any reference is walked. Oracle: the exit code and the reported file, written out: the
// README rejects a renamed import of `/ui`'s data exports, used or not, and a file without one passes.
describe("a renamed effect/ui import", BIN_TEST, () => {
  it("fails a file that imports IntlProvider under another name and never uses it", ({ project }) => {
    project.write(
      "src/ui.ts",
      `import { IntlProvider as P } from "@elmeragroup/intl/ui";\nexport const x = 1;\n`
    );
    project.write("src/page.tsx", "export const x = 1;\n");

    expect(oxlint(project, [])).toEqual({ code: 1, reported: ["src/ui.ts"] });
  });
});

// Unit under test: a bare `t(…)` whose translator comes from an app module (#30), through the `elmera-intl` executable
// and the `oxlint` executable. Oracle: the exit codes, and the file, line and specifier each failure must name, written
// out per case: a page that calls such a `t` extracts nothing from it, so it fails wherever the module lives.
describe("a bare t from an app module", BIN_TEST, () => {
  it("fails the including page when the wrapper module is outside include", ({ project }) => {
    project.write(
      "src/page.tsx",
      `import { translator } from "../shared/wrap";\nexport async function Page() {\n  const t = await translator();\n  return t("Hello through a wrapper");\n}\n`
    );
    project.write(
      "shared/wrap.ts",
      `import { getT } from "@elmeragroup/intl/server";\nexport async function translator() {\n  return getT();\n}\n`
    );
    const extracted = bin(project, "extract");
    const checked = bin(project, "check");

    expect([extracted.code, checked.code]).toEqual([1, 1]);
    for (const run of [extracted, checked]) {
      expect(run.stderr).toContain(
        "src/page.tsx:4:9: ExtractFailed: cannot trace `t` to useT() or getT(), or to the `.t` of an IntlInstance from useIntl(), getIntl(), createIntl(), intlOf() or `yield* CurrentIntl`, in this file; it comes from `../shared/wrap`, so `t(…)` is not extracted"
      );
    }
  });

  // The README's migration remedy for a file still on another library: list it in `exclude` and turn the rule off for it,
  // which leaves the files beside it and the one an unescaped bracket would match checked, by lint and by `check` alike.
  it("passes a legacy file excluded from extraction and lint, and still lints its siblings", async ({
    project,
  }) => {
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, exclude: [LEGACY_GLOB] }));
    project.write(
      LEGACY,
      `import { useTranslation } from "../../i18n";\nexport default async function Page({ lng }: { lng: string }) {\n  const { t } = await useTranslation(lng);\n  return <h1>{t("legacy.title")}</h1>;\n}\n`
    );
    project.write(
      "src/i18n.ts",
      `import i18next from "i18next";\nexport async function useTranslation(lng: string) {\n  return { t: i18next.getFixedT(lng) };\n}\n`
    );
    // The fixture's page too: no file holds a message, so the catalog needs no translations.
    for (const clean of ["src/page.tsx", ...SIBLINGS]) {
      project.write(clean, "export const x = 1;\n");
    }
    await cli(project, "extract");
    const off = [{ files: [LEGACY_GLOB], rules: { "elmera-intl/extractable": "off" } }];

    expect(oxlint(project, [])).toEqual({ code: 1, reported: [LEGACY] });
    expect([oxlint(project, off), bin(project, "check").code]).toEqual([{ code: 0, reported: [] }, 0]);
    for (const sibling of SIBLINGS) {
      project.write(
        sibling,
        `export function f(intl: { t(s: string): string }) {\n  return intl.t("P");\n}\n`
      );
    }
    const checked = await check(project);
    const extractFailed = checked.report.problems.flatMap((problem) =>
      problem.code === "ExtractFailed" && problem.file !== undefined ? [problem.file] : []
    );

    expect(oxlint(project, off)).toEqual({ code: 1, reported: SIBLINGS });
    expect([checked.code, extractFailed.toSorted()]).toEqual([1, SIBLINGS]);
  });
});

// Unit under test: `elmera-intl check` on the two files of #40. Oracle: the exit code and the whole report, written out:
// the child (untyped, so it reads as another library's `{ t }`) extracts nothing, so the page fails where the instance
// is bound. Each file has its own `include` entry, which fails as unmatched if the file is not scanned, and the child is
// first written importing the package, which fails at the child, so the report shows the child is read.
describe("an IntlInstance passed to another file", () => {
  const ROW = `export function Row({ intl }) { const { t } = intl; return <td>{t("Due date")}</td>; }\n`;
  const at = (report: CheckReport) =>
    report.problems.map(({ code, file, line, column, message }) => ({ code, file, line, column, message }));

  it("fails the page that passes it, not the child that reads it", async ({ project }) => {
    project.write(
      "elmera-intl.json",
      JSON.stringify({ ...CONFIG, include: ["src/page.tsx", "src/row.jsx"] })
    );
    // An empty catalog, as neither file has a message the extractor reads: without the instance check the run is #40's
    // silent green (exit 0, no problems), not a missing catalog.
    project.write("messages/nb.po", HEADER);
    project.write(
      "src/page.tsx",
      `import { useIntl } from "@elmeragroup/intl/react";\nimport { Row } from "./row";\nexport function Page() { const intl = useIntl(); return <Row intl={intl} />; }\n`
    );
    const page = {
      code: "ExtractFailed",
      file: "src/page.tsx",
      line: 3,
      column: 67,
      message: AS_VALUE("intl"),
    };
    project.write(
      "src/row.jsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const D = msg("Row");\n${ROW}`
    );
    const importing = await check(project);
    project.write("src/row.jsx", ROW);
    const { code, report } = await check(project);

    expect([importing.code, at(importing.report)]).toEqual([
      1,
      [
        page,
        { code: "ExtractFailed", file: "src/row.jsx", line: 3, column: 38, message: NOT_BOUND },
        { code: "ExtractFailed", file: "src/row.jsx", line: 3, column: 64, message: UNTRACED_T },
      ],
    ]);
    expect({ code, problems: at(report), messages: report.messages }).toEqual({
      code: 1,
      problems: [page],
      messages: 0,
    });
  });
});
