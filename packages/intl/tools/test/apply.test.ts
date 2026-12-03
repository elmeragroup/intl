import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect } from "vitest";

import type { CatalogFileSystem } from "../src/catalog-files";
import { NODE_CATALOG_FILES } from "../src/catalog-files";
import { NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "../src/catalog-write";
import { NodePlatform } from "../src/project-services";
import {
  apply,
  BASIS_HELLO_EMPTY,
  BASIS_ORDRE,
  BASIS_ORDRE_ID,
  cli,
  CONFIG,
  COUNT,
  HEADER,
  HELLO,
  it,
  nbCatalog,
  OK,
  ORDER,
  page,
  patchOf,
  patchText,
  PLURAL,
  translate,
  unknownProblem,
  utf8,
} from "./apply-project";
import type { Project } from "./project-fixture";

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

  // A msgid using {x} as text and as a number: the compiler rejects it in any catalog, and the judge leaves the conflict
  // a translation shares with its source to the source's check. Oracle: the contract by hand: the entry is rejected
  // with the source's `ArgumentKindConflict`, so no catalog the loaders cannot compile is written.
  it("rejects an entry whose msgid uses an argument as two kinds", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    project.write(
      "messages/nb.po",
      `${project.read("messages/nb.po")}\nmsgid "{x} items ({x, number})"\nmsgstr ""\n`
    );
    const before = project.read("messages/nb.po");

    expect(await apply(project, patchText("nb", { z3xpqrb: "{x} varer ({x, number})" }))).toMatchObject({
      code: 1,
      document: {
        ok: false,
        applied: [],
        rejected: [
          {
            wire: "z3xpqrb",
            problems: [
              {
                code: "ArgumentKindConflict",
                message: "source uses {x} as plain and number, and no one value renders in every use",
                fix: "format {x} as one kind in every branch (e.g. {x, number} everywhere), or pass a separate argument for the text, then run `elmera-intl extract`",
                file: "messages/nb.po",
                locale: "nb",
                key: "{x} items ({x, number})",
                wire: "z3xpqrb",
              },
            ],
          },
        ],
      },
    });
    expect(project.read("messages/nb.po")).toBe(before);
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
            `the entry's source, translation or flags changed since basis "${BASIS_ORDRE}" was handed out`,
            "rerun `elmera-intl todo --locale nb --json`, and write the entry as it stands now, with the basis it lists",
            "Order {id}",
            ORDER
          ),
          changed(
            `the entry's source, translation or flags changed since basis "${BASIS_ORDRE}" was handed out`,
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
                  'the entry\'s source, translation or flags changed since basis "CBbxvX9S" was handed out',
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
      write: (path, text, check) => writeCatalogFile(ops, path, text, check),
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

  // A save landing while the first write flushes sends `apply` round again, and nb.po is removed right after the
  // retry's snapshot read finds it exists. Oracle: the contract by hand, as for a catalog removed during the write's
  // last read (below): the retry finds no catalog, so the run keeps what it judged (OK unchanged, Order rejected,
  // nothing applied) and refuses the missing catalog, rather than crashing on the read's ENOENT.
  it("keeps the judged results when its catalog is removed before the retry reads it", async ({
    project,
  }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "OK", "Greit");
    const nb = project.path("messages/nb.po");
    let phase: "writing" | "saved" | "removed" = "writing";
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (phase === "writing") {
          phase = "saved";
          writeFileSync(nb, `${project.read("messages/nb.po")}\n`);
        }
      },
    };
    const platform = Layer.effect(
      FileSystem.FileSystem,
      FileSystem.FileSystem.useSync((live) => ({
        ...live,
        exists: (path: string) =>
          live.exists(path).pipe(
            Effect.tap((exists) =>
              Effect.sync(() => {
                if (exists && phase === "saved" && path === nb) {
                  phase = "removed";
                  rmSync(nb);
                }
              })
            )
          ),
      }))
    ).pipe(Layer.provideMerge(NodePlatform));
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, text, check) => writeCatalogFile(ops, path, text, check),
    };

    expect({
      result: await apply(
        project,
        patchText("nb", { [HELLO]: "Hei {name}", [OK]: "Greit", [ORDER]: "Ordre" }),
        {
          files,
          platform,
        }
      ),
    }).toStrictEqual({
      result: {
        code: 1,
        document: {
          schemaVersion: 1,
          ok: false,
          problems: [
            {
              code: "CatalogMissing",
              message: "messages/nb.po does not exist",
              fix: "run `elmera-intl extract`",
              file: "messages/nb.po",
              locale: "nb",
            },
          ],
          applied: [],
          unchanged: [OK],
          rejected: [
            {
              wire: ORDER,
              problems: [
                {
                  code: "PlaceholderMismatch",
                  message: "translation uses {}, the source {id}",
                  fix: "use exactly the source's placeholders in the msgstr in messages/nb.po",
                  file: "messages/nb.po",
                  locale: "nb",
                  key: "Order {id}",
                  wire: ORDER,
                },
              ],
            },
          ],
        },
      },
    });
    expect(phase).toBe("removed");
  });

  // nb.po a link to nb.a.po, saved and retargeted to nb.b.po (both the extracted catalog) after the first write's
  // temporary file is flushed, through Node's own write operations: the rename would land on nb.a.po, which the path no
  // longer names, over the save. Oracle: the contract by hand: nothing is renamed; the retry judges the catalog the link
  // now names and writes the fill into it. nb.a.po keeps the save byte for byte, the link stays as retargeted.
  it("retries when its link is retargeted while its write flushed", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const extracted = project.read("messages/nb.po");
    rmSync(project.path("messages/nb.po"));
    project.write("messages/nb.a.po", extracted);
    project.write("messages/nb.b.po", extracted);
    symlinkSync("nb.a.po", project.path("messages/nb.po"));
    let saves = 0;
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (saves === 0) {
          saves += 1;
          translate(project, "nb", "OK", "Greit");
          symlinkSync("nb.b.po", project.path("messages/nb.next"));
          renameSync(project.path("messages/nb.next"), project.path("messages/nb.po"));
        }
      },
    };
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, text, check) => writeCatalogFile(ops, path, text, check),
    };

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files })).toStrictEqual({
      code: 0,
      document: { schemaVersion: 1, ok: true, problems: [], applied: [HELLO], unchanged: [], rejected: [] },
    });
    expect({
      saves,
      a: project.read("messages/nb.a.po"),
      link: readlinkSync(project.path("messages/nb.po")),
      b: project.read("messages/nb.b.po"),
    }).toStrictEqual({
      saves: 1,
      a: nbCatalog({ hello: "", ok: "Greit", order: "", count: "" }),
      link: "nb.b.po",
      b: nbCatalog({ hello: "Hei {name}", ok: "", order: "", count: "" }),
    });
  });

  // ja.po a copy of nb's extracted catalog, and nb.po replaced by a link to it once the write's own identity checks
  // passed, before its bytes are staged: both byte checks pass on ja.po's bytes. Oracle: the contract by hand: the
  // rename would put nb's fill in ja's catalog, so the write is refused as shared with ja's, nothing is applied, and
  // ja.po keeps its bytes.
  it("refuses a catalog that starts naming another locale's before its rename", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const extracted = project.read("messages/nb.po");
    project.write("messages/ja.po", extracted);
    const nb = project.path("messages/nb.po");
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, text, check) => {
        renameSync(nb, project.path("messages/old-nb.po"));
        symlinkSync("ja.po", nb);

        return NODE_CATALOG_FILES.write(path, text, check);
      },
    };

    expect({
      result: await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files }),
      ja: project.read("messages/ja.po"),
    }).toMatchObject({
      result: {
        code: 1,
        document: { ok: false, applied: [], problems: [{ code: "CatalogShared", locale: "nb" }] },
      },
      ja: extracted,
    });
  });

  // One save after the first write's temporary file is flushed, through Node's own write operations, that changes only
  // bytes the lenient decoding reads alike: a literal U+FFFD (EF BF BD) in OK's msgstr becomes a Windows-1252 `é`
  // (E9). Only a byte comparison sees it, so nothing is renamed over it; the retry's preflight then refuses bytes that
  // are not UTF-8 rather than read the E9 as U+FFFD and write that over it. Oracle: the document written out by hand
  // from the rule that a run which judged its entries keeps their results (Order rejected, nothing applied), with the
  // refusal as the run's problem, pinned as bytes; the catalog holds the save byte for byte.
  it("keeps a save of bytes that decode alike, refusing it on the retry", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "OK", "Gr\uFFFDit");
    const literal = readFileSync(project.path("messages/nb.po"));
    const windows1252 = Buffer.from(
      literal.toString("latin1").replace("\u00EF\u00BF\u00BD", "\u00E9"),
      "latin1"
    );
    expect(windows1252.length).toBe(literal.length - 2);
    let saves = 0;
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (saves === 0) {
          saves += 1;
          writeFileSync(project.path("messages/nb.po"), windows1252);
        }
      },
    };
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, text, check) => writeCatalogFile(ops, path, text, check),
    };
    const run = await cli(project, ["apply", "--json"], {
      stdin: [utf8(patchText("nb", { [HELLO]: "Hei {name}", [ORDER]: "Ordre" }))],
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
      "message": "messages/nb.po cannot be read: not UTF-8 text",
      "fix": "save messages/nb.po as UTF-8",
      "file": "messages/nb.po",
      "locale": "nb"
    }
  ],
  "applied": [],
  "unchanged": [],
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
    expect(saves).toBe(1);
    expect(readFileSync(project.path("messages/nb.po"))).toStrictEqual(windows1252);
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

  // A wire key or a basis is the patch's text, a line break included: quoted as JSON in a message, it stays on the
  // problem's line, so one problem prints as two lines, its fix last. Oracle: the lines written out by hand.
  it("quotes the patch's wire key and basis in its messages", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const patch = patchOf("nb", { "a\nb": "x", [ORDER]: { text: "Ordre {id}", basis: "x\ny" } });

    expect(await cli(project, ["apply"], { stdin: [utf8(JSON.stringify(patch))] })).toStrictEqual({
      code: 1,
      stdout: "nb: 0 applied, 0 unchanged, 2 rejected\n",
      stderr: `messages/nb.po: EntryUnknown: no entry in messages/nb.po has wire key "a\\nb"
  fix: rerun \`elmera-intl todo --locale nb --json\`, and name each entry by a wire key it lists
messages/nb.po: EntryChanged: the entry's source, translation or flags changed since basis "x\\ny" was handed out ["Order {id}"]
  fix: rerun \`elmera-intl todo --locale nb --json\`, and write the entry as it stands now, with the basis it lists
`,
    });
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
messages/nb.po: EntryUnknown: no entry in messages/nb.po has wire key "zzzzzzz"
  fix: rerun \`elmera-intl todo --locale nb --json\`, and name each entry by a wire key it lists
`,
    });
  });
});

// The built `elmera-intl` executable, spawned as an agent's shell runs it.
const BIN = fileURLToPath(new URL("../bin/elmera-intl.js", import.meta.url));

// Unit under test: the built `elmera-intl apply --json`, with the catalog removed between the existence check and the
// read of the write's last guarded read: a hook the child loads first deletes it inside Node's own `existsSync`, the
// first time that is asked about the catalog after the temporary file's fsync. The guard takes the gone file for a
// change, and the retry's preflight refuses it. Oracle: the document written out by hand from the plan's rule that a
// run which judged its entries keeps their results (OK unchanged, Order rejected, nothing applied), with the refusal as
// the run's problem; nb.po is gone, no temporary file is left, and the other locales' catalogs stay. Pinned as bytes.
describe("apply with its catalog removed during the write's last read", { timeout: 20_000 }, () => {
  it("keeps the judged results and refuses the missing catalog", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "OK", "Greit");
    project.write(
      "remove-during-read.cjs",
      `const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const catalog = ${JSON.stringify(project.path("messages/nb.po"))};
const flush = fs.fsyncSync;
const exists = fs.existsSync;
let phase = "before";
fs.fsyncSync = (fd) => {
  flush(fd);
  if (phase === "before") phase = "flushed";
};
fs.existsSync = (path, ...rest) => {
  const present = exists(path, ...rest);
  if (phase === "flushed" && path === catalog && present) {
    fs.unlinkSync(catalog);
    phase = "removed";
  }
  return present;
};
syncBuiltinESMExports();
`
    );
    const spawned = spawnSync(
      execPath,
      ["--require", project.path("remove-during-read.cjs"), BIN, "apply", "--json"],
      {
        cwd: project.root,
        encoding: "utf8",
        input: patchText("nb", { [HELLO]: "Hei {name}", [OK]: "Greit", [ORDER]: "Ordre" }),
        ...project.spawnGuard(),
      }
    );

    expect({ code: spawned.status, stdout: spawned.stdout, stderr: spawned.stderr }).toStrictEqual({
      code: 1,
      stdout: `{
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
    expect(readdirSync(project.path("messages")).toSorted()).toEqual(["en.po", "ja.po"]);
  });
});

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
