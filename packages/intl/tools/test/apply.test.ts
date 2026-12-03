import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

import type { CatalogFileSystem } from "../src/catalog-files";
import { CatalogFiles, NODE_CATALOG_FILES } from "../src/catalog-files";
import { NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "../src/catalog-write";
import { cliProgram, exitCodeOf } from "../src/cli-run";
import { projectServices } from "../src/project-services";
import { Reporter } from "../src/reporter";
import { CatalogSync } from "../src/watch";
import { FileEvents } from "../src/watch-trees";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";

// One source file declaring four messages. `ja` selects only the `other` plural category, so an English `one` arm is
// a category it never selects.
const CONFIG = { include: ["src/**/*.tsx"], catalogs: "messages/{locale}.po", locales: ["nb", "ja", "en"] };
const PLURAL = "{n, plural, one {# item} other {# items}}";
const page = (hello: string) => `import { useT } from "@elmeragroup/intl/react";
export function Page({ name, n }: { name: string; n: number }) {
  const t = useT();
  return [t(${JSON.stringify(hello)}, { name }), t("Order {id}", { id: "1" }), t("OK"), t(${JSON.stringify(PLURAL)}, { n })];
}
`;

// Wire keys, as the runtime's `hashKey(keyOf(source))` gives them (`Order {id}`'s as cli.test.ts pins it), written
// down once.
const HELLO = "iyu33mo";
const ORDER = "0yj642b";
const OK = "ual5uhc";
const COUNT = "935497j";
// Bases, each sha256 of `[context, msgid, msgstr, [flags]]` as JSON, base64url, first 8 characters, computed apart from
// the code under test (`node -e` over node:crypto): `[null,"Order {id}","Ordre",[]]` (the one the to-do list's tests
// pin), `[null,"Order {id}","Ordre {id}",[]]` and `[null,"Hello {name}","",[]]`.
const BASIS_ORDRE = "Nv6Nt5Ig";
const BASIS_ORDRE_ID = "pcw3ot2N";
const BASIS_HELLO_EMPTY = "kSf7InA7";

const HEADER = (locale: string) => `msgid ""
msgstr ""
"Content-Type: text/plain; charset=utf-8\\n"
"Content-Transfer-Encoding: 8bit\\n"
"Language: ${locale}\\n"
"X-Elmera-Serializer: 1\\n"
`;

// Each test owns its project (see `Project`).
const it = test.extend("project", ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-apply-", task.timeout);
  onCleanup(close);
  project.write("elmera-intl.json", JSON.stringify(CONFIG));
  project.write("src/page.tsx", page("Hello {name}"));

  return project;
});

type CliRun = { readonly code: number; readonly stdout: string; readonly stderr: string };

/** What a run reads on standard input: its chunks of bytes, and the catalog writes it runs, when a test holds them. */
type RunOptions = {
  readonly stdin?: ReadonlyArray<Uint8Array>;
  readonly files?: CatalogFileSystem;
};

// `cliProgram` in-process, its exit read as the executable reads it, standard input the given chunks; a crash
// rejects with the thrown Error.
async function cli(project: Project, args: ReadonlyArray<string>, options: RunOptions = {}): Promise<CliRun> {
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
  // @effect-diagnostics-next-line unstableApiUsage:off -- the executable reads standard input through Stdio, so a test stands its own in through Stdio's test layer
  const stdio = Stdio.layerTest({ stdin: Stream.fromIterable(options.stdin ?? []) });
  const exit = await project.within(
    Effect.runPromiseExit(
      cliProgram(args, { cwd: project.root }).pipe(
        Effect.provide([
          stdio,
          io,
          Layer.provideMerge(CatalogSync.layer(), projectServices(CatalogFiles.layer(options.files))),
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

const utf8 = (text: string) => new TextEncoder().encode(text);

// `apply --json` of a patch piped in whole: the exit code and the parsed document; nothing on stderr.
async function apply(
  project: Project,
  patch: string,
  options: Omit<RunOptions, "stdin"> = {}
): Promise<{ code: number; document: unknown }> {
  const { code, stdout, stderr } = await cli(project, ["apply", "--json"], {
    ...options,
    stdin: [utf8(patch)],
  });
  expect(stderr).toBe("");

  return { code, document: JSON.parse(stdout) };
}

/** A patch value as JSON writes it: a fill, a repair, or an intentional identical. */
type PatchJson =
  | string
  | { readonly text: string; readonly basis: string }
  | { readonly same: true; readonly basis?: string };

const patchOf = (locale: string, translations: Readonly<Record<string, PatchJson>>) => ({
  schemaVersion: 1,
  locale,
  translations,
});

// A patch's text, as an agent writes it.
const patchText = (locale: string, translations: Readonly<Record<string, PatchJson>>) =>
  JSON.stringify(patchOf(locale, translations));

// Sets the msgstr of the entry whose msgid line is `msgid` in the locale's catalog, as a translator would.
function translate(project: Project, locale: string, msgid: string, msgstr: string, from = ""): void {
  const path = `messages/${locale}.po`;
  const before = `msgid ${JSON.stringify(msgid)}\nmsgstr ${JSON.stringify(from)}`;
  const po = project.read(path);
  expect(po).toContain(before);
  project.write(path, po.replace(before, `msgid ${JSON.stringify(msgid)}\nmsgstr ${JSON.stringify(msgstr)}`));
}

// nb's catalog as extract writes it (entries sorted by msgid, in code-point order), with these msgstrs and flags.
const nbCatalog = (msgstr: {
  readonly hello: string;
  readonly ok: string;
  readonly okFlags?: string;
  readonly order: string;
  readonly count: string;
}) => `${HEADER("nb")}
#: src/page.tsx
msgid "Hello {name}"
msgstr ${JSON.stringify(msgstr.hello)}

#: src/page.tsx
${msgstr.okFlags === undefined ? "" : `#, ${msgstr.okFlags}\n`}msgid "OK"
msgstr ${JSON.stringify(msgstr.ok)}

#: src/page.tsx
msgid "Order {id}"
msgstr ${JSON.stringify(msgstr.order)}

#: src/page.tsx
msgid ${JSON.stringify(PLURAL)}
msgstr ${JSON.stringify(msgstr.count)}
`;

// The fix every PatchInvalid names, written out by hand.
const PATCH_FIX =
  'write the patch as { "schemaVersion": 1, "locale": "nb", "translations": { "<wire key>": "<text>" | { "text": "<text>", "basis": "<basis>" } | { "same": true } } }; `elmera-intl explain agents` describes it';

// The PlaceholderMismatch the plural with a renamed argument fails, as `check` words it.
const RENAMED_PLURAL = "{n, plural, one {# ting til {navn}} other {# ting til {navn}}}";
const renamedProblem = {
  code: "PlaceholderMismatch",
  message: "translation uses {n}, {navn}, the source {n}",
  fix: "use exactly the source's placeholders in the msgstr in messages/nb.po",
  file: "messages/nb.po",
  locale: "nb",
  key: PLURAL,
  wire: COUNT,
};
const unknownProblem = (wire: string) => ({
  code: "EntryUnknown",
  message: `no entry in messages/nb.po has wire key ${wire}`,
  fix: "rerun `elmera-intl todo --locale nb --json`, and name each entry by a wire key it lists",
  file: "messages/nb.po",
  locale: "nb",
});
const MIXED = patchOf("nb", {
  [HELLO]: "Hei på deg, {name}",
  [ORDER]: { text: "Ordre {id}", basis: BASIS_ORDRE },
  [OK]: { same: true },
  [COUNT]: RENAMED_PLURAL,
  zzzzzzz: "x",
});

// Unit under test: `elmera-intl apply --json`, from the patch to the document and the catalog it writes. Oracle: the
// documents and catalogs written out by hand from the plan's contract (`.ref/agentic-intl/plan.md`, "PR 5"), for the
// fixture project above.
describe("apply", () => {
  // A fill, a repair echoing the to-do list's basis, an intentional identical, a failing text and an unknown wire key: each its
  // own result, in the patch's order, and one write of what passed. The patch arrives in two chunks split inside `å`.
  it("applies what passes and rejects the rest, each entry once", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "Order {id}", "Ordre");
    const bytes = utf8(JSON.stringify(MIXED));
    const split = bytes.indexOf(0xc3) + 1;
    const run = await cli(project, ["apply", "-", "--json"], {
      stdin: [bytes.slice(0, split), bytes.slice(split)],
    });

    expect(run).toStrictEqual({
      code: 1,
      stdout: `${JSON.stringify(
        {
          schemaVersion: 1,
          ok: false,
          problems: [],
          applied: [HELLO, ORDER, OK],
          unchanged: [],
          rejected: [
            { wire: COUNT, problems: [renamedProblem] },
            { wire: "zzzzzzz", problems: [unknownProblem("zzzzzzz")] },
          ],
        },
        null,
        2
      )}\n`,
      stderr: "",
    });
    expect(project.read("messages/nb.po")).toBe(
      nbCatalog({
        hello: "Hei på deg, {name}",
        ok: "OK",
        okFlags: "ignore-same",
        order: "Ordre {id}",
        count: "",
      })
    );
  });

  // Replays: a fully applied patch is every entry unchanged, exit 0, the catalog's bytes as they were; a patch with
  // an entry still rejected exits 1, the rest unchanged.
  it("replays an applied patch as unchanged", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "Order {id}", "Ordre");
    expect((await apply(project, JSON.stringify(MIXED))).code).toBe(1);
    const written = project.read("messages/nb.po");
    const { [COUNT]: _count, zzzzzzz: _unknown, ...passing } = MIXED.translations;

    expect(await apply(project, patchText("nb", passing))).toStrictEqual({
      code: 0,
      document: {
        schemaVersion: 1,
        ok: true,
        problems: [],
        applied: [],
        unchanged: [HELLO, ORDER, OK],
        rejected: [],
      },
    });
    expect(await apply(project, JSON.stringify(MIXED))).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [],
        applied: [],
        unchanged: [HELLO, ORDER, OK],
        rejected: [
          { wire: COUNT, problems: [renamedProblem] },
          { wire: "zzzzzzz", problems: [unknownProblem("zzzzzzz")] },
        ],
      },
    });
    expect(project.read("messages/nb.po")).toBe(written);
  });

  // `{ same: true }` is judged in its locale: ja never selects `one`, so the English plural is rejected there.
  it("rejects an intentional identical whose plural arms the locale lacks", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const before = project.read("messages/ja.po");

    expect(await apply(project, patchText("ja", { [COUNT]: { same: true } }))).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [],
        applied: [],
        unchanged: [],
        rejected: [
          {
            wire: COUNT,
            problems: [
              {
                code: "PluralCategoryUnreachable",
                message:
                  "{n, plural} arm `one` is a category ja never selects (its cardinal categories: other)",
                fix: "remove the `one` arm from the msgstr in messages/ja.po, or key it `=N` for an exact number",
                file: "messages/ja.po",
                locale: "ja",
                key: PLURAL,
                wire: COUNT,
              },
            ],
          },
        ],
      },
    });
    expect(project.read("messages/ja.po")).toBe(before);
  });

  // `apply` scans no source: a msgid the catalog holds that does not parse rejects its entry (an obsolete entry here,
  // which the preflight allows).
  it("rejects an entry whose msgid does not compile as SourceInvalid", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    project.write("messages/nb.po", `${project.read("messages/nb.po")}\nmsgid "{n, plural}"\nmsgstr ""\n`);

    expect(await apply(project, patchText("nb", { "1lu6cgq": "x" }))).toMatchObject({
      code: 1,
      document: {
        ok: false,
        applied: [],
        rejected: [
          {
            wire: "1lu6cgq",
            problems: [
              {
                code: "SourceInvalid",
                fix: "fix the message in the source file, then run `elmera-intl extract`",
                file: "messages/nb.po",
                key: "{n, plural}",
                wire: "1lu6cgq",
              },
            ],
          },
        ],
      },
    });
  });

  // JSON carries a lone surrogate; the UTF-8 catalog cannot, so the text read back would differ from the text sent.
  it("rejects text that is not well-formed Unicode", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const before = project.read("messages/nb.po");

    expect(
      await apply(
        project,
        `{"schemaVersion":1,"locale":"nb","translations":{"${HELLO}":"Hei {name} \\ud800"}}`
      )
    ).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [],
        applied: [],
        unchanged: [],
        rejected: [
          {
            wire: HELLO,
            problems: [
              {
                code: "TranslationInvalid",
                message: "translation is not well-formed Unicode: a lone surrogate at code unit 11",
                fix: "send the text as well-formed Unicode: pair the surrogate, or drop it",
                file: "messages/nb.po",
                locale: "nb",
                key: "Hello {name}",
                wire: HELLO,
              },
            ],
          },
        ],
      },
    });
    expect(project.read("messages/nb.po")).toBe(before);
  });

  // The value's precondition: a repair whose basis no longer matches, a basis that names another entry's state (here an
  // empty entry's), and a plain fill for an entry a translator filled after the to-do list showed it empty, are each
  // EntryChanged; nothing is written.
  it("rejects entries changed since todo as EntryChanged", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "Order {id}", "Ordre");
    const listed = await cli(project, ["todo", "--locale", "nb", "--json"]);
    expect(JSON.parse(listed.stdout)).toMatchObject({
      items: [
        { wire: HELLO, translation: "" },
        { wire: OK },
        { wire: ORDER, basis: BASIS_ORDRE },
        { wire: COUNT },
      ],
    });
    // The saves landing between the to-do list and apply.
    translate(project, "nb", "Order {id}", "Ordre nr", "Ordre");
    translate(project, "nb", "Hello {name}", "Hei, {name}!");
    const before = project.read("messages/nb.po");
    const changed = (message: string, fix: string, key: string, wire: string) => ({
      wire,
      problems: [{ code: "EntryChanged", message, fix, file: "messages/nb.po", locale: "nb", key, wire }],
    });

    expect(
      await apply(
        project,
        patchText("nb", {
          [ORDER]: { text: "Ordre {id}", basis: BASIS_ORDRE },
          [OK]: { text: "Greit", basis: BASIS_ORDRE },
          [HELLO]: "Hei {name}",
        })
      )
    ).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [],
        applied: [],
        unchanged: [],
        rejected: [
          changed(
            `the entry's source, translation or flags changed since basis ${BASIS_ORDRE} was handed out`,
            "rerun `elmera-intl todo --locale nb --json`, and write the entry as it stands now, with the basis it lists",
            "Order {id}",
            ORDER
          ),
          changed(
            `the entry's source, translation or flags changed since basis ${BASIS_ORDRE} was handed out`,
            "rerun `elmera-intl todo --locale nb --json`, and write the entry as it stands now, with the basis it lists",
            "OK",
            OK
          ),
          changed(
            "the entry holds a translation, and a value without a basis fills only an empty entry",
            'rerun `elmera-intl todo --locale nb --json`, and repair the entry with { "text", "basis" } and the basis it lists',
            "Hello {name}",
            HELLO
          ),
        ],
      },
    });
    expect(project.read("messages/nb.po")).toBe(before);
  });

  // The value defines the entry's flags: any text clears `ignore-same` and keeps the rest (`fuzzy`); `same` sets
  // `ignore-same` and writes the msgid, with a basis when it repairs. Bases computed apart, as above: `y4Cbf9I0` is
  // `[null,"Order {id}","Ordre",["fuzzy"]]` (the to-do list's tests pin it), `_Ccq12WQ`
  // `[null,"OK","Greit",["ignore-same"]]` and `7AT4ePn5` `[null,"Hello {name}","Hello {name}",[]]`.
  it("clears ignore-same on text, keeps other flags, and sets ignore-same on same", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const po = project.read("messages/nb.po");
    project.write(
      "messages/nb.po",
      po
        .replace('msgid "Order {id}"\nmsgstr ""', '#, fuzzy\nmsgid "Order {id}"\nmsgstr "Ordre"')
        .replace('msgid "OK"\nmsgstr ""', '#, ignore-same\nmsgid "OK"\nmsgstr "Greit"')
        .replace('msgid "Hello {name}"\nmsgstr ""', 'msgid "Hello {name}"\nmsgstr "Hello {name}"')
    );

    expect(
      await apply(
        project,
        patchText("nb", {
          [ORDER]: { text: "Ordre {id}", basis: "y4Cbf9I0" },
          [OK]: { text: "Greit", basis: "_Ccq12WQ" },
          [HELLO]: { same: true, basis: "7AT4ePn5" },
        })
      )
    ).toStrictEqual({
      code: 0,
      document: {
        schemaVersion: 1,
        ok: true,
        problems: [],
        applied: [ORDER, OK, HELLO],
        unchanged: [],
        rejected: [],
      },
    });
    expect(project.read("messages/nb.po")).toBe(`${HEADER("nb")}
#: src/page.tsx
#, ignore-same
msgid "Hello {name}"
msgstr "Hello {name}"

#: src/page.tsx
msgid "OK"
msgstr "Greit"

#: src/page.tsx
#, fuzzy
msgid "Order {id}"
msgstr "Ordre {id}"

#: src/page.tsx
msgid ${JSON.stringify(PLURAL)}
msgstr ""
`);
  });

  // A matching basis on a translation that passes: never overwritten.
  it("never overwrites a passing translation", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "Order {id}", "Ordre {id}");

    expect(
      await apply(project, patchText("nb", { [ORDER]: { text: "Bestilling {id}", basis: BASIS_ORDRE_ID } }))
    ).toMatchObject({
      code: 1,
      document: {
        applied: [],
        rejected: [{ wire: ORDER, problems: [{ code: "EntryAlreadyTranslated", key: "Order {id}" }] }],
      },
    });
    expect(project.read("messages/nb.po")).toContain('msgid "Order {id}"\nmsgstr "Ordre {id}"');
  });

  // A fill that echoes the basis the to-do list gave the empty entry is written, as a plain string is.
  it("fills an empty entry whose basis the value echoes", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    expect((await cli(project, ["todo", "--locale", "nb", "--json"])).stdout).toContain(
      `"wire": "${HELLO}",\n      "source": "Hello {name}",\n      "context": null,\n      "translation": "",\n      "basis": "${BASIS_HELLO_EMPTY}",`
    );

    expect(
      await apply(project, patchText("nb", { [HELLO]: { text: "Hei {name}", basis: BASIS_HELLO_EMPTY } }))
    ).toStrictEqual({
      code: 0,
      document: { schemaVersion: 1, ok: true, problems: [], applied: [HELLO], unchanged: [], rejected: [] },
    });
    expect(project.read("messages/nb.po")).toContain('msgid "Hello {name}"\nmsgstr "Hei {name}"');
  });

  // Wire keys are 7-character hashes: `Order 577786` and `Order 634976` share `pp1p7wo` (the runtime's
  // `hashKey(keyOf(source))`, run on the built package). A fill prepared for the old source, with its basis, is refused
  // once `extract` put the new source under the same wire key; without its basis it is not, as the wire key alone
  // names the entry then. Basis `CBbxvX9S` is sha256 of `[null,"Order 577786","",[]]`, computed apart (`node -e`).
  it("refuses a fill whose basis names the source another one replaced under the same wire key", async ({
    project,
  }) => {
    const order = (source: string) => `import { useT } from "@elmeragroup/intl/react";
export function Order() {
  const t = useT();
  return t(${JSON.stringify(source)});
}
`;
    project.write("src/order.tsx", order("Order 577786"));
    expect((await cli(project, ["extract"])).code).toBe(0);
    expect((await cli(project, ["todo", "--locale", "nb", "--json"])).stdout).toContain(
      '"wire": "pp1p7wo",\n      "source": "Order 577786",\n      "context": null,\n      "translation": "",\n      "basis": "CBbxvX9S",'
    );
    project.write("src/order.tsx", order("Order 634976"));
    expect((await cli(project, ["extract"])).code).toBe(0);
    const before = project.read("messages/nb.po");

    expect(
      await apply(project, patchText("nb", { pp1p7wo: { text: "Ordre 577786", basis: "CBbxvX9S" } }))
    ).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [],
        applied: [],
        unchanged: [],
        rejected: [
          {
            wire: "pp1p7wo",
            problems: [
              {
                code: "EntryChanged",
                message:
                  "the entry's source, translation or flags changed since basis CBbxvX9S was handed out",
                fix: "rerun `elmera-intl todo --locale nb --json`, and write the entry as it stands now, with the basis it lists",
                file: "messages/nb.po",
                locale: "nb",
                key: "Order 634976",
                wire: "pp1p7wo",
              },
            ],
          },
        ],
      },
    });
    expect(project.read("messages/nb.po")).toBe(before);
  });

  // A wire key the to-do list showed, which a reworded source and the next extract retired.
  it("rejects a stale wire key as EntryUnknown", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const listed = await cli(project, ["todo", "--locale", "nb", "--json"]);
    expect(listed.stdout).toContain(`"wire": "${HELLO}"`);
    project.write("src/page.tsx", page("Thanks {name}"));
    expect((await cli(project, ["extract"])).code).toBe(0);

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }))).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [],
        applied: [],
        unchanged: [],
        rejected: [{ wire: HELLO, problems: [unknownProblem(HELLO)] }],
      },
    });
  });

  // Another writer saving before each guarded read: the run reads, judges and writes again once, then writes nothing.
  // The intruder's second save is what the catalog holds.
  it("writes nothing when the catalog changes under both guarded writes", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    let saves = 0;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        saves += 1;
        translate(project, "nb", "OK", `Greit ${saves}`, saves === 1 ? "" : `Greit ${saves - 1}`);

        return NODE_CATALOG_FILES.read(path);
      },
    };

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files })).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [
          {
            code: "CatalogChanged",
            message: "messages/nb.po changed while apply wrote it, on the retry too; nothing was written",
            fix: "rerun `elmera-intl todo --locale nb --json` and apply again, with one writer per catalog at a time (no second apply, editor or one-shot extract saving it meanwhile)",
            file: "messages/nb.po",
            locale: "nb",
          },
        ],
        applied: [],
        unchanged: [],
        rejected: [],
      },
    });
    expect(saves).toBe(2);
    expect(project.read("messages/nb.po")).toBe(
      nbCatalog({ hello: "", ok: "Greit 2", order: "", count: "" })
    );
  });

  // A save before the first guarded read only: the retry judges the saved catalog and writes over it, keeping the save.
  it("keeps another writer's save when the retry's write lands", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    let saves = 0;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        if (saves === 0) {
          saves += 1;
          translate(project, "nb", "OK", "Greit");
        }

        return NODE_CATALOG_FILES.read(path);
      },
    };

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files })).toStrictEqual({
      code: 0,
      document: { schemaVersion: 1, ok: true, problems: [], applied: [HELLO], unchanged: [], rejected: [] },
    });
    expect(project.read("messages/nb.po")).toBe(
      nbCatalog({ hello: "Hei {name}", ok: "Greit", order: "", count: "" })
    );
  });

  // A save landing after the first write's temporary file is flushed, before its rename, through Node's own write
  // operations: the check asked last sees it, so nothing is renamed over it; the retry judges the saved catalog and
  // writes over it, keeping the save.
  it("keeps a save made while its write flushed", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    let saves = 0;
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (saves === 0) {
          saves += 1;
          translate(project, "nb", "OK", "Greit");
        }
      },
    };
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, text, holds) => writeCatalogFile(ops, path, text, holds),
    };

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files })).toStrictEqual({
      code: 0,
      document: { schemaVersion: 1, ok: true, problems: [], applied: [HELLO], unchanged: [], rejected: [] },
    });
    expect(saves).toBe(1);
    expect(project.read("messages/nb.po")).toBe(
      nbCatalog({ hello: "Hei {name}", ok: "Greit", order: "", count: "" })
    );
  });

  // Saves that change only bytes the lenient decoding reads alike: a literal U+FFFD (EF BF BD) in OK's msgstr becomes
  // a Windows-1252 `é` (E9) before the first guarded read, and U+FFFD again before the retry's. Both decode to the
  // same text, so only a byte comparison sees either save: nothing is written, and the file holds the last save.
  it("takes a save of bytes that decode alike for a change", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "OK", "Gr\uFFFDit");
    const literal = readFileSync(project.path("messages/nb.po"));
    const windows1252 = Buffer.from(
      literal.toString("latin1").replace("\u00EF\u00BF\u00BD", "\u00E9"),
      "latin1"
    );
    expect(windows1252.length).toBe(literal.length - 2);
    let saves = 0;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        if (saves < 2) {
          saves += 1;
          writeFileSync(path, saves === 1 ? windows1252 : literal);
        }

        return NODE_CATALOG_FILES.read(path);
      },
    };

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files })).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [
          {
            code: "CatalogChanged",
            message: "messages/nb.po changed while apply wrote it, on the retry too; nothing was written",
            fix: "rerun `elmera-intl todo --locale nb --json` and apply again, with one writer per catalog at a time (no second apply, editor or one-shot extract saving it meanwhile)",
            file: "messages/nb.po",
            locale: "nb",
          },
        ],
        applied: [],
        unchanged: [],
        rejected: [],
      },
    });
    expect(readFileSync(project.path("messages/nb.po"))).toStrictEqual(literal);
  });

  // A run that judged its entries keeps their results: a directory replaces the catalog just before the first guarded
  // read, which Node's own read then fails on (EISDIR), a change; the retry's preflight refuses the path. The document
  // is the first judgment (OK unchanged, Order rejected), nothing applied, with the refusal as the run's problem.
  // Pinned as bytes.
  it("keeps the judged results when the retry's preflight refuses the catalog", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "OK", "Greit");
    let replaced = false;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        if (!replaced) {
          replaced = true;
          rmSync(path);
          mkdirSync(path);
        }

        return NODE_CATALOG_FILES.read(path);
      },
    };
    const run = await cli(project, ["apply", "--json"], {
      stdin: [utf8(patchText("nb", { [HELLO]: "Hei {name}", [OK]: "Greit", [ORDER]: "Ordre" }))],
      files,
    });

    expect(run).toStrictEqual({
      code: 1,
      stdout: `{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
    {
      "code": "CatalogUnreadable",
      "message": "messages/nb.po cannot be read: EISDIR: illegal operation on a directory, read",
      "fix": "put the locale's PO file at messages/nb.po, readable by you (run \`elmera-intl extract\` once nothing else is there)",
      "file": "messages/nb.po",
      "locale": "nb"
    }
  ],
  "applied": [],
  "unchanged": [
    "${OK}"
  ],
  "rejected": [
    {
      "wire": "${ORDER}",
      "problems": [
        {
          "code": "PlaceholderMismatch",
          "message": "translation uses {}, the source {id}",
          "fix": "use exactly the source's placeholders in the msgstr in messages/nb.po",
          "file": "messages/nb.po",
          "locale": "nb",
          "key": "Order {id}",
          "wire": "${ORDER}"
        }
      ]
    }
  ]
}
`,
      stderr: "",
    });
  });

  // A refusal is the envelope alone, as the to-do list's is: nothing was judged.
  it("refuses a patch of the wrong shape with the envelope alone", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const run = await cli(project, ["apply", "--json"], { stdin: [utf8("[]")] });

    expect(run).toStrictEqual({
      code: 1,
      stdout: `{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
    {
      "code": "PatchInvalid",
      "message": "the patch does not parse: Expected object",
      "fix": "write the patch as { \\"schemaVersion\\": 1, \\"locale\\": \\"nb\\", \\"translations\\": { \\"<wire key>\\": \\"<text>\\" | { \\"text\\": \\"<text>\\", \\"basis\\": \\"<basis>\\" } | { \\"same\\": true } } }; \`elmera-intl explain agents\` describes it"
    }
  ]
}
`,
      stderr: "",
    });
  });

  // Every way a patch is malformed, each a PatchInvalid refusal (the envelope alone) naming what is wrong.
  it.for([
    ["not JSON", "{", '"message": "the patch does not parse: Expected a valid JSON string"'],
    // JSON.parse keeps the last of two members with one name: read so, this patch would write the ja catalog.
    [
      "the locale named twice",
      `{"schemaVersion":1,"locale":"nb","locale":"ja","translations":{"${HELLO}":"Hei {name}"}}`,
      '"message": "the patch names the member \\"locale\\" twice"',
    ],
    [
      "a wire key named twice",
      `{"schemaVersion":1,"locale":"nb","translations":{"${HELLO}":"Hei {name}","${HELLO}":"Hallo {name}"}}`,
      `"message": "the patch names the member \\"${HELLO}\\" twice at [\\"translations\\"]"`,
    ],
    [
      "an unknown field",
      '{"schemaVersion":1,"locale":"nb","translations":{},"extra":1}',
      '"message": "the patch does not parse: Expected no excess property at [\\"extra\\"]"',
    ],
    [
      "no schemaVersion",
      '{"locale":"nb","translations":{}}',
      '"message": "the patch does not parse: Missing key at [\\"schemaVersion\\"]"',
    ],
    [
      "an empty locale",
      '{"schemaVersion":1,"locale":"","translations":{}}',
      '"message": "the patch does not parse: Expected a value with a length of at least 1 at [\\"locale\\"]"',
    ],
    [
      "no translations",
      '{"schemaVersion":1,"locale":"nb"}',
      '"message": "the patch does not parse: Missing key at [\\"translations\\"]"',
    ],
    [
      "a text without its basis",
      `{"schemaVersion":1,"locale":"nb","translations":{"${HELLO}":{"text":"Hei {name}"}}}`,
      `"message": "the patch does not parse: Missing key at [\\"translations\\"][\\"${HELLO}\\"][\\"basis\\"]"`,
    ],
    // A Schema union reports the last form it tried: the wording is effect's, the path names the value.
    [
      "same that is not true",
      `{"schemaVersion":1,"locale":"nb","translations":{"${HELLO}":{"same":false}}}`,
      `at [\\"translations\\"][\\"${HELLO}\\"][\\"same\\"]"`,
    ],
  ] as const)("refuses a patch with %s", async ([, text, message], { project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const before = project.read("messages/nb.po");
    const { code, stdout } = await cli(project, ["apply", "--json"], { stdin: [utf8(text)] });

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      schemaVersion: 1,
      ok: false,
      problems: [{ code: "PatchInvalid" }],
    });
    expect(stdout.match(/^ {2}"\w+"/gmu)).toEqual(['  "schemaVersion"', '  "ok"', '  "problems"']);
    expect(stdout).toContain(message);
    expect(project.read("messages/nb.po")).toBe(before);
  });

  // Results follow the patch's text: an all-digit wire key after another stays after it (an object's own keys would put
  // it first).
  it("reports entries in the patch's textual order, all-digit wire keys included", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);

    expect(
      await apply(project, '{"schemaVersion":1,"locale":"nb","translations":{"zzzzzzz":"a","1234567":"b"}}')
    ).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [],
        applied: [],
        unchanged: [],
        rejected: [
          { wire: "zzzzzzz", problems: [unknownProblem("zzzzzzz")] },
          { wire: "1234567", problems: [unknownProblem("1234567")] },
        ],
      },
    });
  });

  // A patch file is read in the working directory; one that is missing is the patch's problem, naming the file.
  it("reads a patch file, and refuses one it cannot read", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    project.write("patch.json", patchText("nb", { [HELLO]: "Hei {name}" }));
    const applied = await cli(project, ["apply", "patch.json", "--json"]);
    expect(JSON.parse(applied.stdout)).toMatchObject({ ok: true, applied: [HELLO] });

    const missing = await cli(project, ["apply", "missing.json", "--json"]);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toStrictEqual({
      schemaVersion: 1,
      ok: false,
      problems: [
        {
          code: "PatchInvalid",
          message: `the patch cannot be read: ENOENT: no such file or directory, open '${project.path("missing.json")}'`,
          fix: PATCH_FIX,
          file: "missing.json",
        },
      ],
    });
  });

  // A patch is JSON, so UTF-8 text: bytes in another encoding are refused, never written as U+FFFD. Latin-1 `å` is the
  // lone byte 0xE5 and Windows-1252 `é` the lone byte 0xE9, neither a UTF-8 sequence (each needs two bytes there).
  it.for([
    ["Latin-1 `På plass` on standard input", "-", "P\u00E5 plass", undefined],
    ["Windows-1252 `Café` in a file", "patch.json", "Caf\u00E9", "patch.json"],
  ] as const)("refuses %s as PatchInvalid, writing nothing", async ([, from, text, file], { project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const before = project.read("messages/nb.po");
    // Each character below U+0100 as its one Latin-1 byte, as Latin-1 and Windows-1252 both encode these two.
    const bytes = Uint8Array.from(
      patchText("nb", { [HELLO]: text }),
      (character) => character.codePointAt(0) ?? 0
    );
    expect(bytes).toContain(text.endsWith("plass") ? 0xe5 : 0xe9);

    if (file !== undefined) {
      writeFileSync(project.path(file), bytes);
    }

    const run = await cli(project, ["apply", from, "--json"], { stdin: file === undefined ? [bytes] : [] });

    expect(run).toStrictEqual({
      code: 1,
      stdout: `${JSON.stringify(
        {
          schemaVersion: 1,
          ok: false,
          problems: [
            {
              code: "PatchInvalid",
              message: "the patch is not UTF-8 text: save it as UTF-8",
              fix: PATCH_FIX,
              // JSON.stringify drops an undefined field: standard input names no file.
              file,
            },
          ],
        },
        null,
        2
      )}\n`,
      stderr: "",
    });
    expect(project.read("messages/nb.po")).toBe(before);
  });

  // A byte order mark before the JSON (as some Windows editors save) is dropped, from a file as from standard input.
  it("reads a patch that starts with a byte order mark", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    writeFileSync(project.path("patch.json"), `\uFEFF${patchText("nb", { [HELLO]: "Hei {name}" })}`);

    expect(JSON.parse((await cli(project, ["apply", "patch.json", "--json"])).stdout)).toMatchObject({
      ok: true,
      applied: [HELLO],
    });
  });

  // The preflight the to-do list shares, and the locale rule: refused with the envelope alone, nothing written.
  it.for([
    ["en, the source locale", "en", () => undefined, { code: "LocaleNotTranslatable", locale: "en" }],
    ["an unconfigured locale", "nb-NO", () => undefined, { code: "LocaleNotTranslatable", locale: "nb-NO" }],
    [
      "a catalog holding a message twice",
      "nb",
      (project: Project) =>
        project.write("messages/nb.po", `${project.read("messages/nb.po")}\nmsgid "OK"\nmsgstr "Greit"\n`),
      { code: "CatalogDuplicateEntry", key: "OK", file: "messages/nb.po" },
    ],
  ] as const)("refuses %s", async ([, locale, damage, problem], { project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    damage(project);
    const before = project.read("messages/nb.po");
    const { code, stdout } = await cli(project, ["apply", "--json"], {
      stdin: [utf8(patchText(locale, { [HELLO]: "Hei {name}" }))],
    });

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1, ok: false, problems: [problem] });
    expect(stdout.match(/^ {2}"\w+"/gmu)).toEqual(['  "schemaVersion"', '  "ok"', '  "problems"']);
    expect(project.read("messages/nb.po")).toBe(before);
  });

  // Without --json: a line of counts on stdout, every problem on stderr.
  it("reports as text", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "Order {id}", "Ordre");

    expect(await cli(project, ["apply"], { stdin: [utf8(JSON.stringify(MIXED))] })).toStrictEqual({
      code: 1,
      stdout: "nb: 3 applied, 0 unchanged, 2 rejected\n",
      stderr: `messages/nb.po: PlaceholderMismatch: translation uses {n}, {navn}, the source {n} ["${PLURAL}"]
  fix: use exactly the source's placeholders in the msgstr in messages/nb.po
messages/nb.po: EntryUnknown: no entry in messages/nb.po has wire key zzzzzzz
  fix: rerun \`elmera-intl todo --locale nb --json\`, and name each entry by a wire key it lists
`,
    });
  });
});

// The built `elmera-intl` executable, spawned as an agent's shell runs it.
const BIN = fileURLToPath(new URL("../bin/elmera-intl.js", import.meta.url));

// Translations an agent would write for the fixture's messages, by source, written by hand.
const NB = {
  "Hello {name}": "Hei {name}",
  "Order {id}": "Ordre {id}",
  OK: "Greit",
  [PLURAL]: "{n, plural, one {# ting} other {# ting}}",
} as const;

// Unit under test: the agent loop the guide describes, through the built executable. Oracle: its contract: once every
// item the to-do list shows is applied, it shows no work left and `check` passes, with `en` configured too (its catalog
// is the msgids, which no step translates).
describe("the agent loop", { timeout: 20_000 }, () => {
  it("runs extract, todo, apply, todo and check to a clean catalog", ({ project }) => {
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, locales: ["en", "nb"] }));
    const run = (args: ReadonlyArray<string>, input?: string) => {
      const spawned = spawnSync(execPath, [BIN, ...args], {
        cwd: project.root,
        encoding: "utf8",
        input,
        ...project.spawnGuard(),
      });

      return { code: spawned.status, stdout: spawned.stdout, stderr: spawned.stderr };
    };

    expect(run(["extract"]).code).toBe(0);
    expect(JSON.parse(run(["todo", "--json"]).stdout)).toMatchObject({ locales: { nb: 4 } });
    expect(JSON.parse(run(["todo", "--locale", "nb", "--json"]).stdout)).toMatchObject({
      items: [
        { wire: HELLO, source: "Hello {name}" },
        { wire: OK, source: "OK" },
        { wire: ORDER, source: "Order {id}" },
        { wire: COUNT, source: PLURAL },
      ],
      remaining: 4,
    });
    const translations = {
      [HELLO]: NB["Hello {name}"],
      [ORDER]: NB["Order {id}"],
      [OK]: NB.OK,
      [COUNT]: NB[PLURAL],
    };

    const applied = run(["apply", "-", "--json"], patchText("nb", translations));
    const document: unknown = JSON.parse(applied.stdout);
    expect({ code: applied.code, document }).toStrictEqual({
      code: 0,
      document: {
        schemaVersion: 1,
        ok: true,
        problems: [],
        applied: [HELLO, ORDER, OK, COUNT],
        unchanged: [],
        rejected: [],
      },
    });
    expect(JSON.parse(run(["todo", "--locale", "nb", "--json"]).stdout)).toMatchObject({
      items: [],
      remaining: 0,
    });
    expect(JSON.parse(run(["todo", "--json"]).stdout)).toStrictEqual({
      schemaVersion: 1,
      ok: true,
      problems: [],
      locales: { nb: 0 },
    });
    expect(run(["check"])).toMatchObject({ code: 0, stderr: "" });
  });
});
