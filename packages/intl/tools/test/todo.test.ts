import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { Buffer } from "node:buffer";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import type { CatalogFileSystem } from "../src/catalog-files";
import { CatalogFiles, NODE_CATALOG_FILES } from "../src/catalog-files";
import { CliPlatform, cliProgram, exitCodeOf } from "../src/cli-run";
import { entryBasis } from "../src/entry-basis";
import { projectServices } from "../src/project-services";
import { Reporter } from "../src/reporter";
import { CatalogSync } from "../src/watch";
import { FileEvents } from "../src/watch-trees";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";

// Three sources: `Order {id}` is used in all three (only the first two sites are listed), the `<T>` message in two, one
// of them spread over lines, and `Open` (with a context) in one. Files scan in sorted order: list, menu, page.
const CONFIG = { include: ["src/**/*.tsx"], catalogs: "messages/{locale}.po", locales: ["nb", "oc", "en"] };
const PAGE = `import { T, Val, useT, msg } from "@elmeragroup/intl/react";
const STATUS = { open: msg("Open", { context: "status" }) };
export function Page({ name }: { name: string }) {
  const t = useT();
  return <p title={t("Order {id}", { id: "1" })}><T>Hello <Val name={name} />, read the <a href="/t">terms</a>.</T>{t.from(STATUS.open)}</p>;
}
`;
const LIST = `import { T, Val, useT } from "@elmeragroup/intl/react";
export function List({ name }: { name: string }) {
  const t = useT();
  return (
    <ul>
      <li>{t("Order {id}", { id: "2" })}</li>
      <li>
        <T>
          Hello <Val name={name} />, read the <a href="/t">terms</a>.
        </T>
      </li>
    </ul>
  );
}
`;
const MENU = `import { useT } from "@elmeragroup/intl/react";
export function Menu() {
  const t = useT();
  return t("Order {id}", { id: "3" });
}
`;
const HELLO = "Hello {name}, read the <x0>terms</x0>.";

// Each test owns its project (see `Project`).
const it = test.extend("project", ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-todo-", task.timeout);
  onCleanup(close);
  project.write("elmera-intl.json", JSON.stringify(CONFIG));
  project.write("src/page.tsx", PAGE);
  project.write("src/list.tsx", LIST);
  project.write("src/menu.tsx", MENU);

  return project;
});

type CliRun = { readonly code: number; readonly stdout: string; readonly stderr: string };

// `cliProgram` in-process, its exit read as the executable reads it; a crash rejects with the thrown Error.
async function cli(project: Project, ...args: Array<string>): Promise<CliRun> {
  return cliWith(project, NODE_CATALOG_FILES, args);
}

// `cli`, its catalogs read and written through `files`.
async function cliWith(
  project: Project,
  files: CatalogFileSystem,
  args: ReadonlyArray<string>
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
          io,
          Layer.provideMerge(CatalogSync.layer(), projectServices(CatalogFiles.layer(files))),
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

async function todo(project: Project, ...args: Array<string>): Promise<{ code: number; document: unknown }> {
  const { code, stdout, stderr } = await cli(project, "todo", ...args, "--json");
  expect(stderr).toBe("");

  return { code, document: JSON.parse(stdout) };
}

// Sets the msgstr of the entry whose msgid line is `msgid` in the locale's catalog, as a translator would.
function translate(project: Project, locale: string, msgid: string, msgstr: string): void {
  const path = `messages/${locale}.po`;
  const from = `msgid ${JSON.stringify(msgid)}\nmsgstr ""`;
  const po = project.read(path);
  expect(po).toContain(from);
  project.write(path, po.replace(from, `msgid ${JSON.stringify(msgid)}\nmsgstr ${JSON.stringify(msgstr)}`));
}

// Hand-written expectations. Wire keys as `check --json` pins them (cli.test.ts); sites counted
// by hand in the sources above (1-based line, 0-based column of the call or of `<T`).
const HELLO_ITEM = {
  wire: "ly2632c",
  source: HELLO,
  context: null,
  translation: "",
  // sha256 of `[null,"Hello {name}, read the <x0>terms</x0>.","",[]]`, base64url, first 8 characters (`node -e`).
  basis: "X8yClQtr",
  problems: [],
  tags: ["<x0> = <a href>"],
  sites: [
    { file: "src/list.tsx", line: 8, column: 8 },
    { file: "src/page.tsx", line: 5, column: 49 },
  ],
};
const OPEN_SITES = [{ file: "src/page.tsx", line: 2, column: 23 }];

// Unit under test: the `elmera-intl` to-do command with `--json`, the agent's view of the work. Oracle: the documents
// written out by hand from the plan's contract (`.ref/agentic-intl/plan.md`, "PR 4"), for the fixture project above.
describe("todo", () => {
  // Summary mode counts each locale's work, `en` left out though the config lists it. Pinned as bytes: tooling parses
  // the document, so its field order is the contract too.
  it("counts each configured locale's work, en left out", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    translate(project, "nb", "Open", "Åpen");
    expect(await cli(project, "todo", "--json")).toStrictEqual({
      code: 0,
      stdout: `{
  "schemaVersion": 1,
  "ok": true,
  "problems": [],
  "locales": {
    "nb": 2,
    "oc": 3
  }
}
`,
      stderr: "",
    });
  });

  // The summary looks each configured catalog up once (the `CatalogShared` check), not once per locale it preflights:
  // the config's three locales (`en` among them) give three lookups through the real seam, where one per pair of
  // locales gave six.
  it("looks each catalog's identity up once per summary", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    const looked: Array<string> = [];
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      identity: (path) => {
        looked.push(path);

        return NODE_CATALOG_FILES.identity(path);
      },
    };

    expect((await cliWith(project, files, ["todo", "--json"])).code).toBe(0);
    expect(looked.map((path) => path.slice(project.root.length + 1))).toStrictEqual([
      "messages/nb.po",
      "messages/oc.po",
      "messages/en.po",
    ]);
  });

  // Locale mode: an empty entry and a failing one are work, in the catalog's order; a passing entry and an entry no
  // source uses (here untranslated, the one a careless count would include) are not, and count nowhere. Pinned as
  // bytes, in the plan's field order; every item carries its `basis`.
  it("lists a locale's empty and failing entries, with their sites, tags and basis", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    translate(project, "nb", "Open", "Åpen");
    translate(project, "nb", "Order {id}", "Ordre");
    project.write("messages/nb.po", `${project.read("messages/nb.po")}\nmsgid "Old"\nmsgstr ""\n`);

    // Each `basis` is sha256 of `[context, msgid, msgstr, flags]` as JSON, base64url, first 8 characters, computed apart
    // from the code under test (`node -e` over node:crypto): `[null,"Hello {name}, read the <x0>terms</x0>.","",[]]`
    // and `[null,"Order {id}","Ordre",[]]`.
    expect(await cli(project, "todo", "--locale", "nb", "--json")).toStrictEqual({
      code: 0,
      stdout: `{
  "schemaVersion": 1,
  "ok": true,
  "problems": [],
  "locale": "nb",
  "plural": {
    "cardinal": [
      "one",
      "other"
    ],
    "ordinal": [
      "other"
    ]
  },
  "items": [
    {
      "wire": "ly2632c",
      "source": "Hello {name}, read the <x0>terms</x0>.",
      "context": null,
      "translation": "",
      "basis": "X8yClQtr",
      "problems": [],
      "tags": [
        "<x0> = <a href>"
      ],
      "sites": [
        {
          "file": "src/list.tsx",
          "line": 8,
          "column": 8
        },
        {
          "file": "src/page.tsx",
          "line": 5,
          "column": 49
        }
      ]
    },
    {
      "wire": "0yj642b",
      "source": "Order {id}",
      "context": null,
      "translation": "Ordre",
      "basis": "Nv6Nt5Ig",
      "problems": [
        {
          "code": "PlaceholderMismatch",
          "message": "translation uses {}, the source {id}",
          "fix": "use exactly the source's placeholders in the msgstr in messages/nb.po",
          "file": "messages/nb.po",
          "locale": "nb",
          "key": "Order {id}",
          "wire": "0yj642b"
        }
      ],
      "tags": [],
      "sites": [
        {
          "file": "src/list.tsx",
          "line": 6,
          "column": 11
        },
        {
          "file": "src/menu.tsx",
          "line": 4,
          "column": 9
        }
      ]
    }
  ],
  "remaining": 2
}
`,
      stderr: "",
    });
  });

  // Wire keys are 7-character hashes: `Order 577786` and `Order 634976` share `pp1p7wo` (the runtime's
  // `hashKey(keyOf(source))`, run on the built package). A fill's `basis` tells them apart, so a value prepared for the
  // old source cannot pass for the new one after `extract`. Bases computed apart from the code under test (`node -e`):
  // sha256 of `[null,"Order 577786","",[]]` and `[null,"Order 634976","",[]]`, base64url, first 8 characters.
  it("gives a fill a basis that tells apart two sources sharing a wire key", async ({ project }) => {
    const order = (source: string) => `import { useT } from "@elmeragroup/intl/react";
export function Order() {
  const t = useT();
  return t(${JSON.stringify(source)});
}
`;
    // The item under the shared wire key, as the document's bytes hold it (the field order the other tests pin).
    const item = (source: string, basis: string) =>
      `"wire": "pp1p7wo",\n      "source": ${JSON.stringify(source)},\n      "context": null,\n      "translation": "",\n      "basis": "${basis}",\n`;
    const listed = async () => (await cli(project, "todo", "--locale", "nb", "--json")).stdout;
    project.write("src/order.tsx", order("Order 577786"));
    expect((await cli(project, "extract")).code).toBe(0);
    expect(await listed()).toContain(item("Order 577786", "CBbxvX9S"));

    project.write("src/order.tsx", order("Order 634976"));
    expect((await cli(project, "extract")).code).toBe(0);
    expect(await listed()).toContain(item("Order 634976", "Ar0WaXIT"));
  });

  // `--limit` cuts the list, never the count; a stood-down locale's categories are null.
  it("lists at most --limit items and still counts them all; plural is null where the guard stands down", async ({
    project,
  }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    expect(await todo(project, "--locale", "oc", "--limit", "2")).toStrictEqual({
      code: 0,
      document: {
        schemaVersion: 1,
        ok: true,
        problems: [],
        locale: "oc",
        plural: null,
        items: [
          HELLO_ITEM,
          {
            wire: "z7q0321",
            source: "Open",
            context: "status",
            translation: "",
            // sha256 of `["status","Open","",[]]`, base64url, first 8 characters (`node -e`).
            basis: "xhUORqjB",
            problems: [],
            tags: [],
            sites: OPEN_SITES,
          },
        ],
        remaining: 3,
      },
    });
  });

  // A refusal is the envelope alone: no `remaining` an agent could read as "done".
  it("refuses a locale the config does not list, with the envelope alone", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    const { code, stdout } = await cli(project, "todo", "--locale", "nb-NO", "--json");
    expect(code).toBe(1);
    expect(stdout).toBe(`{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
    {
      "code": "LocaleNotTranslatable",
      "message": "\\"nb-NO\\" is not a configured locale (the locales are nb, oc, en)",
      "fix": "pass a locale exactly as \\"locales\\" in elmera-intl.json spells it, or add it there and run \`elmera-intl extract\`",
      "locale": "nb-NO"
    }
  ]
}
`);
  });

  // A refusal: exit 1, `ok: false` with problems matching `problems` one for one, and none of the command's fields.
  const refused = async (project: Project, args: ReadonlyArray<string>, problems: ReadonlyArray<object>) => {
    const { code, stdout } = await cli(project, "todo", ...args, "--json");
    const document: unknown = JSON.parse(stdout);
    expect(code).toBe(1);
    expect(document).toMatchObject({ schemaVersion: 1, ok: false, problems });
    // The envelope's fields are the document's only top-level ones (two-space indented in it).
    expect(stdout.match(/^ {2}"\w+"/gmu)).toEqual(['  "schemaVersion"', '  "ok"', '  "problems"']);
  };

  it("refuses en, the source locale, though the config lists it", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    await refused(
      project,
      ["--locale", "en"],
      [{ code: "LocaleNotTranslatable", locale: "en", fix: "pass a locale to translate into: nb, oc" }]
    );
  });

  // The precondition: every source message is in the catalog, so no work hides behind a stale one.
  it("refuses a catalog missing a source message", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    project.write(
      "src/new.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const NEW = msg("Order {id}", { context: "new" });\n`
    );
    await refused(
      project,
      ["--locale", "nb"],
      [{ code: "CatalogOutOfSync", locale: "nb", key: "new\u0004Order {id}", file: "messages/nb.po" }]
    );
  });

  // Each preflight refusal, in locale mode and in the summary (which is refused when any locale is).
  it.for([
    [
      "a missing catalog",
      (project: Project) => rmSync(project.path("messages/oc.po")),
      "oc",
      [{ code: "CatalogMissing", file: "messages/oc.po" }],
    ],
    [
      "a catalog that does not parse",
      (project: Project) => project.write("messages/oc.po", 'msgid "x"\nmsgstr'),
      "oc",
      [{ code: "CatalogUnreadable", file: "messages/oc.po" }],
    ],
    [
      "a catalog keyed by another serializer",
      (project: Project) =>
        project.write(
          "messages/oc.po",
          project.read("messages/oc.po").replace("X-Elmera-Serializer: 1", "X-Elmera-Serializer: 0")
        ),
      "oc",
      [{ code: "SerializerMismatch", file: "messages/oc.po" }],
    ],
    [
      "a catalog holding a message twice",
      (project: Project) =>
        project.write(
          "messages/oc.po",
          `${project.read("messages/oc.po")}\nmsgid "Order {id}"\nmsgstr "x"\n`
        ),
      "oc",
      [{ code: "CatalogDuplicateEntry", key: "Order {id}", file: "messages/oc.po" }],
    ],
    [
      // Two keys whose wire keys collide (as cli.test.ts pins them): one a source uses, one obsolete.
      "a catalog whose entries share a wire key",
      (project: Project) =>
        project.write(
          "messages/oc.po",
          `${project.read("messages/oc.po")}\nmsgid "Order 577786"\nmsgstr ""\n\nmsgid "Order 634976"\nmsgstr ""\n`
        ),
      "oc",
      [{ code: "KeyCollision", key: "Order 634976", file: "messages/oc.po" }],
    ],
  ] as const)("refuses %s", async ([, damage, locale, problems], { project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    damage(project);
    await refused(project, ["--locale", locale], problems);
    await refused(project, [], problems);
  });

  // `sharedCatalogProblems` names only the later locale of a pair; the preflight refuses either.
  it.for(["nb", "oc"])(
    "refuses %s when another locale's catalog is the same file",
    async (locale, { project }) => {
      expect((await cli(project, "extract")).code).toBe(0);
      project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, locales: ["nb", "oc"] }));
      rmSync(project.path("messages/oc.po"));
      symlinkSync("nb.po", project.path("messages/oc.po"));
      await refused(
        project,
        ["--locale", locale],
        [{ code: "CatalogShared", locale, file: `messages/${locale}.po` }]
      );
    }
  );

  // A source problem refuses before any catalog is read: no work handed out against a broken or colliding wire key.
  // A directory where the catalog goes is the project's state, not a crash: the envelope names the path.
  it("refuses a catalog path that holds a directory as CatalogUnreadable", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    rmSync(project.path("messages/nb.po"));
    project.write("messages/nb.po/.keep", "");

    expect(await todo(project, "--locale", "nb")).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [
          {
            code: "CatalogUnreadable",
            message: "messages/nb.po cannot be read: EISDIR: illegal operation on a directory, read",
            fix: "put the locale's PO file at messages/nb.po, readable by you (run `elmera-intl extract` once nothing else is there)",
            file: "messages/nb.po",
            locale: "nb",
          },
        ],
      },
    });
  });

  // A catalog saved in Windows-1252 (Open's msgstr `Café`, its `é` the single byte E9): read leniently it would be
  // U+FFFD, and `apply`'s write of that text would replace the byte for good. Oracle: the envelope written out by hand
  // from the preflight's rule, as bytes; the catalog's bytes stay as saved.
  it("refuses a catalog that is not UTF-8 as CatalogUnreadable", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    const po = readFileSync(project.path("messages/nb.po"));
    const at = po.indexOf('msgid "Open"\nmsgstr ""');
    expect(at).toBeGreaterThan(0);
    const saved = Buffer.concat([
      po.subarray(0, at),
      Buffer.from('msgid "Open"\nmsgstr "Caf\u00E9"', "latin1"),
      po.subarray(at + 'msgid "Open"\nmsgstr ""'.length),
    ]);
    writeFileSync(project.path("messages/nb.po"), saved);

    expect(await cli(project, "todo", "--locale", "nb", "--json")).toStrictEqual({
      code: 1,
      stdout: `{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
    {
      "code": "CatalogUnreadable",
      "message": "messages/nb.po cannot be read: not UTF-8 text",
      "fix": "save messages/nb.po as UTF-8",
      "file": "messages/nb.po",
      "locale": "nb"
    }
  ]
}
`,
      stderr: "",
    });
    expect(readFileSync(project.path("messages/nb.po"))).toStrictEqual(saved);
  });

  it("refuses a source that does not compile", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    project.write(
      "src/bad.tsx",
      `import { msg } from "@elmeragroup/intl/react";\nexport const BAD = msg("{n, plural}");\n`
    );
    await refused(project, ["--locale", "nb"], [{ code: "SourceInvalid", file: "src/bad.tsx" }]);
  });

  // Without --json: the work as text on stdout, exit 0.
  it("prints the work as text", async ({ project }) => {
    expect((await cli(project, "extract")).code).toBe(0);
    translate(project, "nb", "Open", "Åpen");
    translate(project, "nb", "Order {id}", "Ordre");
    expect(await cli(project, "todo", "--locale", "nb", "--limit", "1")).toStrictEqual({
      code: 0,
      stdout: `ly2632c "${HELLO}"\nnb: 2 to translate or fix, 1 shown\n`,
      stderr: "",
    });
    expect(await cli(project, "todo")).toStrictEqual({
      code: 0,
      // nb: `Hello …` is empty and `Order {id}` fails; `Open` passes.
      stdout: "nb: 2 to translate or fix\noc: 3 to translate or fix\n",
      stderr: "",
    });
  });

  // On POSIX a backslash is a character of a file name, not a separator: the site names the file as it is, where the
  // PO reference spells every backslash as `/`. Oracle: the file's name as the test wrote it, and its call counted by
  // hand (line 2, column 20).
  it.skipIf(process.platform === "win32")(
    "names a site's file with a backslash in its name as it is",
    async ({ project }) => {
      // The one source, so the list holds its item alone.
      for (const source of ["page", "list", "menu"]) {
        rmSync(project.path(`src/${source}.tsx`));
      }
      project.write(
        "src/with\\backslash.tsx",
        `import { msg } from "@elmeragroup/intl/react";\nexport const BACK = msg("Back");\n`
      );
      expect((await cli(project, "extract")).code).toBe(0);

      expect(await todo(project, "--locale", "nb")).toMatchObject({
        code: 0,
        document: {
          items: [{ source: "Back", sites: [{ file: "src/with\\backslash.tsx", line: 2, column: 20 }] }],
        },
      });
    }
  );
});

// Unit under test: `check` on a project that configures `en`, the source locale, beside the locales translated into.
// Oracle: the compiler's rule (compile.ts renders `en` from its msgids and ignores its msgstrs), so a loop the to-do
// list reports done passes `check` with `en.po` untranslated, while `en.po`'s sync with the sources is still checked.
describe("check with en configured", () => {
  const filled = async (project: Project, locales: ReadonlyArray<string> = ["en", "nb"]) => {
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, locales }));
    expect((await cli(project, "extract")).code).toBe(0);
    translate(project, "nb", "Open", "Åpen");
    translate(project, "nb", "Order {id}", "Ordre {id}");
    translate(project, "nb", HELLO, "Hei {name}, les <x0>vilkårene</x0>.");
  };

  it("passes once the to-do list shows no work, en.po untranslated", async ({ project }) => {
    await filled(project);

    expect(await todo(project)).toStrictEqual({
      code: 0,
      document: { schemaVersion: 1, ok: true, problems: [], locales: { nb: 0 } },
    });
    expect(await cli(project, "check")).toStrictEqual({
      code: 0,
      stdout: "3 messages; 0 problem(s)\n",
      stderr: "",
    });
  });

  // `en` is checked and compiled from its own PO wherever the config lists it, so a message en.po holds twice (`Open`,
  // its context included) is one problem naming en.po, whether `en` comes first or second; the clean pair passes in
  // either order.
  it.for([
    ["en", "nb"],
    ["nb", "en"],
  ] as const)("refuses a message en.po holds twice, with locales %j", async (locales, { project }) => {
    await filled(project, locales);
    expect(await cli(project, "check")).toStrictEqual({
      code: 0,
      stdout: "3 messages; 0 problem(s)\n",
      stderr: "",
    });
    project.write(
      "messages/en.po",
      `${project.read("messages/en.po")}\nmsgctxt "status"\nmsgid "Open"\nmsgstr ""\n`
    );
    const run = await cli(project, "check", "--json");

    expect(run.code).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({
      ok: false,
      problems: [
        {
          code: "CatalogDuplicateEntry",
          message: "the catalog holds this message more than once",
          fix: "delete all but one of its entries in messages/en.po, keeping the msgstr you want",
          file: "messages/en.po",
          locale: "en",
          // `keyOf`'s form: the context, U+0004, the msgid.
          key: "status\u0004Open",
        },
      ],
    });
  });

  it("still refuses an en.po entry no source uses", async ({ project }) => {
    await filled(project);
    project.write("messages/en.po", `${project.read("messages/en.po")}\nmsgid "Old"\nmsgstr ""\n`);
    const run = await cli(project, "check", "--json");

    expect(run.code).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({
      ok: false,
      problems: [{ code: "CatalogOutOfSync", file: "messages/en.po", locale: "en", key: "Old" }],
    });
  });
});

// Unit under test: `entryBasis`. Oracle: its contract, by hand: one value per msgstr and canonical flag set.
describe("entryBasis", () => {
  test("ignores the flags' order and repeats, and changes with the source, context, msgstr or flag set", () => {
    const entry = {
      context: undefined,
      source: "Order {id}",
      translation: "Ordre",
      flags: ["ignore-same", "fuzzy"],
    };
    const basis = entryBasis(entry);
    expect(entryBasis({ ...entry, flags: ["fuzzy", "ignore-same", "fuzzy"] })).toBe(basis);
    expect(entryBasis({ ...entry, translation: "Ordre " })).not.toBe(basis);
    expect(entryBasis({ ...entry, flags: ["ignore-same"] })).not.toBe(basis);
    expect(entryBasis({ ...entry, source: "Order {ref}" })).not.toBe(basis);
    expect(entryBasis({ ...entry, context: "" })).not.toBe(basis);
    // sha256 of `[null,"Order {id}","Ordre",["fuzzy"]]` and `["status","Open","Ordre",["fuzzy"]]`, base64url, first 8
    // characters: computed apart from the code under test.
    expect(entryBasis({ ...entry, flags: ["fuzzy"] })).toBe("y4Cbf9I0");
    expect(entryBasis({ context: "status", source: "Open", translation: "Ordre", flags: ["fuzzy"] })).toBe(
      "fupj8Zu-"
    );
  });
});
