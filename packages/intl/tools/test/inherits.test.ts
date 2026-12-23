import { readFileSync, rmSync } from "node:fs";
import { describe, expect, test } from "vitest";

import type { Catalog } from "@elmeragroup/intl/core";
import { createIntl } from "@elmeragroup/intl/core";
import { hashKey } from "@elmeragroup/intl/internal/message";

import type { CatalogFileSystem } from "../src/catalog-files";
import { NODE_CATALOG_FILES } from "../src/catalog-files";
import { compileCatalogImport } from "../src/catalog-import";
import { loadCatalog } from "../src/compile";
import { apply, cli as runCli, patchText, translate } from "./apply-project";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";

const THANKS = "Thank you for the referral!";
const HAPPY = "We are very happy.";
const LEFT = "{n, plural, one {# day left} other {# days left}}";
// nb's inner `one` arm is inside the arm of every other count, so no count reaches it and the compile says so. The
// English source has no such arm: only a catalog compiled with this translation reports it.
const LEFT_NB = "{n, plural, one {# dag igjen} other {{n, plural, one {én} other {# dager}} igjen}}";
// One problem: an argument the source has not.
const BROKEN = "{n, number} dager til {dato}";

// Three messages, and a brand's locale that inherits from `nb`, listed before it: the order of `locales` decides nothing.
const CONFIG = {
  include: ["src/**/*.ts"],
  catalogs: "messages/{locale}.po",
  locales: ["nb-x-guen", "nb-x-berg", "nb"],
  inherits: { "nb-x-guen": "nb", "nb-x-berg": "nb" },
};
const SOURCE = `import type { IntlConfig } from "@elmeragroup/intl/core";
import { createIntl } from "@elmeragroup/intl/core";
export function referral(config: IntlConfig, n: number) {
  const { t } = createIntl(config);
  return [t(${JSON.stringify(THANKS)}), t(${JSON.stringify(HAPPY)}), t(${JSON.stringify(LEFT)}, { n })];
}
`;

const cli = (project: Project, ...args: ReadonlyArray<string>) => runCli(project, args);

// Each test owns its project (see `Project`), extracted, with nothing translated.
const it = test.extend("project", async ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-inherits-", task.timeout);
  onCleanup(close);
  project.write("elmera-intl.json", JSON.stringify(CONFIG));
  project.write("src/referral.ts", SOURCE);
  expect(await cli(project, "extract")).toMatchObject({ code: 0, stderr: "" });

  return project;
});

function translateNb(project: Project): void {
  translate(project, "nb", THANKS, "Takk for vervingen!");
  translate(project, "nb", HAPPY, "Vi er veldig glade.");
  translate(project, "nb", LEFT, LEFT_NB);
}

async function json(
  project: Project,
  ...args: ReadonlyArray<string>
): Promise<{ readonly code: number; readonly document: unknown }> {
  const { code, stdout } = await cli(project, ...args, "--json");

  return { code, document: JSON.parse(stdout) };
}

// The brand's messages as a `*.po` import and as `loadCatalog` compile them.
async function rendered(project: Project): Promise<{ imported: Array<string>; loaded: Array<string> }> {
  const { outcome } = compileCatalogImport({
    config: project.path("elmera-intl.json"),
    file: project.path("messages/nb-x-guen.po"),
    readPo: () => readFileSync(project.path("messages/nb-x-guen.po")),
    source: false,
  });
  const loaded = loadCatalog(project.path("messages/nb-x-guen.po"), "nb-x-guen", {
    inherits: project.path("messages/nb.po"),
  });

  if (outcome._tag === "Failed") {
    throw outcome.error;
  }

  if (loaded._tag !== "Compiled") {
    throw new Error(loaded.message);
  }

  const module: unknown = await import(`data:text/javascript,${encodeURIComponent(outcome.code)}`);
  // SAFETY: the module's default is the compiled catalog this test renders; a wrong value fails the render.
  const imported = new Map(Object.entries(new Object(module))).get("default") as Catalog;
  const render = (catalog: Catalog) => {
    const { t } = createIntl({ locale: "nb-x-guen", catalog, timeZone: "UTC" });

    return [t(THANKS), t(HAPPY), t(LEFT, { n: 3 })];
  };

  return { imported: render(imported), loaded: render(loaded.catalog) };
}

// Unit under test: a locale the config says inherits from another (`"inherits": { "nb-x-guen": "nb" }`), through the
// commands and both compiles an app runs. Oracle: the contract by hand: a phrase the brand leaves untranslated is
// `nb`'s, in the catalog it renders and in what counts as missing; one it translates is its own.
describe("a locale that inherits", () => {
  it("passes check with one phrase of its own, and renders the rest as nb has it on every path", async ({
    project,
  }) => {
    translateNb(project);
    translate(project, "nb-x-guen", HAPPY, "Vi i Guen er glade.");

    // The unreachable arm of nb's translation is in each catalog `check` compiled with it: the brands' as well as nb's.
    const inner = (locale: string) => ({ locale, key: LEFT, arm: "n:other>n:one", reason: "shadowed" });
    expect(await json(project, "check")).toEqual({
      code: 0,
      document: {
        schemaVersion: 1,
        ok: true,
        problems: [],
        messages: 3,
        written: [],
        unreachable: [inner("nb-x-guen"), inner("nb-x-berg"), inner("nb")],
      },
    });
    const expected = ["Takk for vervingen!", "Vi i Guen er glade.", "3 dager igjen"];
    expect(await rendered(project)).toEqual({ imported: expected, loaded: expected });
  });

  it("reports a phrase missing from both once, against nb, and a brand's own broken one against the brand", async ({
    project,
  }) => {
    translateNb(project);
    translate(project, "nb", THANKS, "", "Takk for vervingen!");
    translate(project, "nb-x-guen", LEFT, BROKEN);

    expect(await json(project, "check")).toMatchObject({
      code: 1,
      document: {
        problems: [
          { code: "PlaceholderMismatch", locale: "nb-x-guen", key: LEFT },
          { code: "TranslationMissing", locale: "nb", file: "messages/nb.po", key: THANKS },
        ],
      },
    });
  });

  it("lists what it inherits apart from its work, as apply takes it to word one differently", async ({
    project,
  }) => {
    translate(project, "nb", THANKS, "Takk for vervingen!");
    translate(project, "nb-x-guen", LEFT, BROKEN);

    expect(await json(project, "todo")).toMatchObject({
      document: { locales: { "nb-x-guen": 1, "nb-x-berg": 0, nb: 2 } },
    });
    expect(await json(project, "todo", "--locale", "nb-x-guen")).toMatchObject({
      document: { items: [{ source: LEFT, problems: [{ code: "PlaceholderMismatch" }] }], remaining: 1 },
    });

    // Bases as sha256 of `[null,<source>,"",[]]` as JSON, base64url, first 8 characters (`node -e` over node:crypto);
    // sites counted by hand in SOURCE.
    const inherited = (source: string, nb: string, basis: string, column: number) => ({
      wire: hashKey(source),
      source,
      context: null,
      translation: "",
      inherited: nb,
      basis,
      problems: [],
      tags: [],
      sites: [{ file: "src/referral.ts", line: 5, column }],
    });
    expect(await json(project, "todo", "--locale", "nb-x-guen", "--inherited")).toEqual({
      code: 0,
      document: {
        schemaVersion: 1,
        ok: true,
        problems: [],
        locale: "nb-x-guen",
        inherits: "nb",
        plural: { cardinal: ["one", "other"], ordinal: ["other"] },
        items: [
          inherited(THANKS, "Takk for vervingen!", "D5KlEBRd", 10),
          inherited(HAPPY, "", "5mEGZp72", 44),
        ],
        remaining: 1,
      },
    });

    const patch = patchText("nb-x-guen", {
      [hashKey(THANKS)]: { text: "Guen takker for vervingen!", basis: "D5KlEBRd" },
    });
    expect(await apply(project, patch)).toMatchObject({
      code: 0,
      document: { applied: [hashKey(THANKS)], rejected: [] },
    });
    translate(project, "nb-x-guen", LEFT, "", BROKEN);
    expect((await rendered(project)).imported).toEqual(["Guen takker for vervingen!", HAPPY, "3 days left"]);
  });

  // Oracle: the test above, where only `--inherited` lists an entry the brand leaves to nb: each fix names that list.
  it("sends a refused patch to the list that holds an entry left to the parent", async ({ project }) => {
    const rerun =
      "rerun `elmera-intl todo --locale nb-x-guen --json`, with --inherited for an entry it leaves to nb";
    const patch = patchText("nb-x-guen", {
      [hashKey(THANKS)]: { text: "Guen takker for vervingen!", basis: "stale" },
      nowhere: "Guen",
    });
    expect(await apply(project, patch)).toMatchObject({
      code: 1,
      document: {
        rejected: [
          {
            problems: [
              {
                code: "EntryChanged",
                fix: `${rerun}, and write the entry as it stands now, with the basis it lists`,
              },
            ],
          },
          {
            problems: [{ code: "EntryUnknown", fix: `${rerun}, and name each entry by a wire key it lists` }],
          },
        ],
      },
    });

    // Another writer saves the catalog before each guarded read.
    let saves = 0;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        saves += 1;
        translate(project, "nb-x-guen", HAPPY, `Glade ${saves}`, saves === 1 ? "" : `Glade ${saves - 1}`);

        return NODE_CATALOG_FILES.read(path);
      },
    };
    expect(
      await apply(project, patchText("nb-x-guen", { [hashKey(THANKS)]: "Guen takker!" }), { files })
    ).toMatchObject({
      code: 1,
      document: {
        problems: [
          {
            code: "CatalogChanged",
            fix: `${rerun} and apply again, with one writer per catalog at a time (no second apply, editor or one-shot extract saving it meanwhile)`,
          },
        ],
      },
    });
  });

  it("refuses to list what a locale inherits when it inherits from none, or that locale's catalog is out of sync or missing", async ({
    project,
  }) => {
    expect(await json(project, "todo", "--locale", "nb", "--inherited")).toEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [
          {
            code: "LocaleNotTranslatable",
            message: "nb inherits from no locale, so it leaves no entry to one",
            fix: 'pass a locale "inherits" in elmera-intl.json names, or leave out --inherited to list nb\'s work',
            locale: "nb",
          },
        ],
      },
    });
    const nb = project.read("messages/nb.po").split("\n\n");
    project.write("messages/nb.po", nb.filter((block) => !block.includes(THANKS)).join("\n\n"));
    expect(await json(project, "todo", "--locale", "nb-x-guen", "--inherited")).toMatchObject({
      code: 1,
      document: { ok: false, problems: [{ code: "CatalogOutOfSync", locale: "nb", key: THANKS }] },
    });
    rmSync(project.path("messages/nb.po"));
    expect(await json(project, "todo", "--locale", "nb-x-guen", "--inherited")).toMatchObject({
      code: 1,
      document: { ok: false, problems: [{ code: "CatalogMissing", locale: "nb" }] },
    });
  });
});
