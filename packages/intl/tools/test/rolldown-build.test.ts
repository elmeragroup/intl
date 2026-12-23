import { renameSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import type { InputOptions, OutputOptions, Plugin } from "rolldown";
import { watch } from "rolldown";
import { build } from "tsdown";
import { describe, expect } from "vitest";

import type { Catalog } from "@elmeragroup/intl/core";
import { createIntl } from "@elmeragroup/intl/core";

import { intlCatalogs } from "../src/vite";
import type { Project } from "./project-fixture";
import type { WatchLog } from "./vite-project";
import {
  BUILD_WATCH,
  CONFIG,
  extractAndTranslate,
  followWatcher,
  importBundle,
  it,
  moneyFormats,
  quiet,
  untilReported,
  useMoneyFormats,
  writeNewer,
} from "./vite-project";

const PRICE = "{n, number, money}";
const PO = "messages/nb.po";

// A tsdown build of `entry` in the project's directory, as an app's `tsdown.config.ts` makes one; its bundle's exports.
async function tsdownBuild(project: Project, entry: string): Promise<ReadonlyMap<string, unknown>> {
  project.write("src/main.ts", entry);
  await build({
    config: false,
    cwd: project.root,
    entry: "src/main.ts",
    plugins: [intlCatalogs()],
    dts: false,
    logLevel: "silent",
  });

  return importBundle(project.path("dist/main.mjs"));
}

// The project's messages in the catalog a bundle exports as `name`.
function rendered(exports: ReadonlyMap<string, unknown>, name: string, locale: string): Array<string> {
  // SAFETY: the export is a catalog module's default, compiled by the plugin under test; a wrong value fails the
  // renders that read it.
  const catalog = exports.get(name) as Catalog;
  const { t } = createIntl({
    locale,
    catalog,
    timeZone: "UTC",
    // The formats module's style, as an app hands it to the runtime.
    formats: { number: { money: { style: "currency", currency: "NOK" } } },
  });

  return [t("Hello"), t(PRICE, { n: 1234.5 })];
}

// A build watch on plain Rolldown, as `tsdown --watch` runs one, of an entry that re-exports the `nb` catalog, once its
// first run has ended.
async function rolldownWatch(
  project: Project,
  {
    plugins = [],
    specifier = "../messages/nb.po",
    output = { dir: "dist" },
  }: { plugins?: Array<Plugin>; specifier?: string; output?: OutputOptions } = {}
): Promise<WatchLog> {
  project.write("src/main.ts", `export { default as C } from ${JSON.stringify(specifier)};\n`);
  const options: InputOptions = {
    cwd: project.root,
    input: "src/main.ts",
    plugins: [intlCatalogs(), ...plugins],
    logLevel: "silent",
  };
  const log = followWatcher(
    project,
    "rolldown",
    watch({ ...options, output, watch: { watcher: BUILD_WATCH.watcher } })
  );
  await expect.poll(() => quiet(log), project.guard()).toBe(true);

  return log;
}

// Waits, under the project's hang guard, until the emitted bundle's catalog holds `text`: a run compiled the save.
async function untilEmitted(project: Project, text: string): Promise<void> {
  await expect
    .poll(
      async () => JSON.stringify((await importBundle(project.path("dist/main.js"))).get("C")),
      project.guard()
    )
    .toContain(text);
}

// Unit under test: `intlCatalogs()` on plain Rolldown, whose hook contexts carry no Vite environment, through tsdown's
// own build and Rolldown's own watch. Oracle: the hand-written rendering of each locale's catalog, and the text each
// save writes.
describe("intlCatalogs() on plain Rolldown", { timeout: 15_000 }, () => {
  it("compiles each PO import under tsdown for its own locale, with the config's formats", async ({
    project,
  }) => {
    await useMoneyFormats(project, "NOK");
    project.write(
      "elmera-intl.json",
      JSON.stringify({ ...CONFIG, locales: ["nb", "sv"], formats: "intl-formats.ts" })
    );
    project.write(
      "messages/sv.po",
      project.read(PO).replace('msgstr "Hei"', 'msgstr "Hej"').replace("totalt", "summa")
    );

    const exports = await tsdownBuild(
      project,
      `export { default as nb } from "../messages/nb.po";\nexport { default as sv } from "../messages/sv.po";\nexport { default as en } from "../messages/nb.po?source";\n`
    );

    expect([
      rendered(exports, "nb", "nb"),
      rendered(exports, "sv", "sv"),
      rendered(exports, "en", "en"),
    ]).toEqual([
      ["Hei", "1\u00A0234,50\u00A0kr totalt"],
      ["Hej", "1\u00A0234,50\u00A0Nkr summa"],
      ["Hello", "NOK\u00A01,234.50"],
    ]);
  });

  it("fails a tsdown build on a PO that does not compile, naming every problem", async ({ project }) => {
    project.write(
      "src/bye.tsx",
      `import { T } from "@elmeragroup/intl/react";\nexport const B = () => <T>Bye</T>;\n`
    );
    await extractAndTranslate(project, [["Bye", "Ha det {n, number, ::currency/NOKK}"]]);
    project.write(PO, project.read(PO).replace('"Hei"', '"Hei {"'));

    await expect(
      tsdownBuild(project, `export { default as nb } from "../messages/nb.po";\n`)
    ).rejects.toThrow(
      `elmera-intl: the nb catalog does not compile (2 problems):
  [node] "Bye": Invalid currency code : NOKK (with n=1234567.5)
  [parse] "Hello": EXPECT_ARGUMENT_CLOSING_BRACE`
    );
  });

  it("refuses one plugin shared by builds in two directories", async ({ project }) => {
    const plugins = [intlCatalogs()];
    const other = project.path("other");
    project.write("src/main.ts", `export { default as nb } from "../messages/nb.po";\n`);
    project.write("other/src/main.ts", `export { default as nb } from "../../messages/nb.po";\n`);
    const shared = (cwd: string) =>
      build({ config: false, cwd, entry: "src/main.ts", plugins, dts: false, logLevel: "silent" });
    await shared(project.root);

    await expect(shared(other)).rejects.toThrow(
      `elmera-intl: one intlCatalogs() plugin builds in ${project.root} and ${other}; call intlCatalogs() once for each directory's build`
    );
  });

  it("rebuilds a watch on a save of the PO, the formats module and the config", async ({ project }) => {
    await useMoneyFormats(project, "NOK");
    const log = await rolldownWatch(project);
    expect(log.runs.at(-1)?.outcomes).toEqual(["BUNDLE_END"]);

    await untilReported(project, [log], PO, project.read(PO).replace('"Hei"', '"Heisann"'));
    await untilEmitted(project, "Heisann");

    // The config now names a formats module whose currency Intl rejects, so a run on it fails, until its repair.
    project.write("other-formats.ts", moneyFormats("NOKK"));
    await untilReported(
      project,
      [log],
      "elmera-intl.json",
      JSON.stringify({ ...CONFIG, formats: "other-formats.ts" })
    );
    expect(log.runs.at(-1)?.outcomes.at(-1)).toMatch(/Invalid currency code : NOKK/u);
    await untilReported(project, [log], "other-formats.ts", `${moneyFormats("SEK")}//\n`);
    expect(log.runs.at(-1)?.outcomes).toEqual(["BUNDLE_END"]);
  });

  // Oracle, also: a poll watcher reports each file created under a directory it watches.
  it.for([
    { missing: "messages/nb.po", config: { inherits: { "nb-x-guen": "nb" } } },
    { missing: "src/intl-formats.ts", config: { formats: "src/intl-formats.ts" } },
  ])(
    "rebuilds a watch started without $missing once it is created",
    async ({ missing, config }, { project }) => {
      const nb = project.read(PO);
      project.write(
        "elmera-intl.json",
        JSON.stringify({ ...CONFIG, locales: ["nb", "nb-x-guen"], ...config })
      );
      project.write("messages/nb-x-guen.po", nb);
      rmSync(project.path(missing), { force: true });
      const log = await rolldownWatch(project, { specifier: "../messages/nb-x-guen.po" });
      expect(log.runs.at(-1)?.outcomes.at(-1)).toMatch(/ENOENT/u);

      await untilReported(project, [log], missing, missing === PO ? nb : moneyFormats("NOK"));
      expect(log.runs.at(-1)?.outcomes).toEqual(["BUNDLE_END"]);
    }
  );

  // Oracle, also: Rolldown watches a directory recursively, so a watch of the root reports each bundle, which starts
  // the next run. Idle as below: the entry saved twice is every change reported.
  it.for<OutputOptions>([{ dir: "dist" }, { file: "dist/main.js" }])(
    "does not rebuild a watch started without the formats module on its own output, %o",
    async (output, { project }) => {
      await useMoneyFormats(project, "NOK");
      const formats = project.read("intl-formats.ts");
      rmSync(project.path("intl-formats.ts"));
      const log = await rolldownWatch(project, { output });
      expect(log.runs.at(-1)?.outcomes.at(-1)).toMatch(/ENOENT/u);
      project.write("intl-formats.ts", formats);
      const entry = project.read("src/main.ts");
      await untilReported(project, [log], "src/main.ts", entry);
      await untilReported(project, [log], "src/main.ts", entry);

      expect({
        last: log.runs.at(-1)?.outcomes,
        changes: log.changes.filter((change) => change !== "src/main.ts"),
      }).toEqual({ last: ["BUNDLE_END"], changes: [] });
    }
  );

  it("rebuilds a watch on a save by rename over a linked catalog", async ({ project }) => {
    project.write("shared/nb.po", project.read(PO));
    rmSync(project.path(PO));
    symlinkSync("../shared/nb.po", project.path(PO));
    const log = await rolldownWatch(project);

    await untilReported(project, [log], "src/main.ts", project.read("src/main.ts"));
    writeNewer(project, `${PO}.next`, project.read(PO).replace('"Hei"', '"Heisann"'), PO);
    renameSync(project.path(`${PO}.next`), project.path(PO));
    await untilEmitted(project, "Heisann");
  });

  it("does not rebuild a watch on an imported PO, or the one it inherits from, each run copies into its output directory", async ({
    project,
  }) => {
    const nb = project.read(PO);
    const copies = new Map([
      ["dist/messages/nb.po", nb],
      ["dist/messages/nb-x-guen.po", nb.replace('"Hei"', '""')],
    ]);
    const copy = () => {
      copies.forEach((text, path) => {
        project.write(path, text);
      });
    };
    copy();
    project.write(
      "elmera-intl.json",
      JSON.stringify({
        ...CONFIG,
        catalogs: "dist/messages/{locale}.po",
        locales: ["nb", "nb-x-guen"],
        inherits: { "nb-x-guen": "nb" },
      })
    );
    const log = await rolldownWatch(project, {
      specifier: "../dist/messages/nb-x-guen.po",
      plugins: [{ name: "copy", writeBundle: copy }],
    });
    for (const path of copies.keys()) {
      utimesSync(project.path(path), 0, 0);
    }
    const entry = project.read("src/main.ts");
    await untilReported(project, [log], "src/main.ts", entry);
    await untilReported(project, [log], "src/main.ts", entry);

    expect({
      changes: log.changes.filter((change) => change !== "src/main.ts"),
      rewritten: [...copies.keys()].map((path) => statSync(project.path(path)).mtimeMs > 0),
    }).toEqual({ changes: [], rewritten: [true, true] });
  });
});
