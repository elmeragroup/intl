import { Buffer } from "node:buffer";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

import { compileCatalogImport } from "../src/catalog-import";
import { formatPo } from "../src/po";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";

const PO = formatPo("nb", [
  { source: "Hello", context: undefined, translation: "Hei", references: [], comments: [], flags: [] },
]);

// Each test owns its project (see `Project`); every wait ends by its deadline.
const it = test.extend("project", ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-catalog-import-", task.timeout);
  onCleanup(close);

  return project;
});

// Unit under test: the catalog import both hosts share, given the imported file as the host hands it. Oracle: the
// bundlers resolve an import through its links before a loader sees it: Next 16.4.6's Turbopack hands its loader the
// real path (replayed for #63: `../intl-link/nb.po` reaches the loader as `…/intl/nb.po`), as Vite does with its
// default `resolve.preserveSymlinks: false`. So a file the config names through a link (`intl-link -> intl`), or under
// a project directory spelled through one (the temporary directory on macOS, `/var` for `/private/var`), compiles as
// that locale's catalog when it arrives at its real path; one no locale's catalog is, at either spelling, does not.
it.for([
  { name: "a catalog the config names through a link", file: "intl/nb.po", compiles: true },
  { name: "a file of no configured locale", file: "intl/sv.po", compiles: false },
])("compiles $name, given at its real path: $compiles", ({ file, compiles }, { project }) => {
  mkdirSync(project.path("intl"), { recursive: true });
  symlinkSync(project.path("intl"), project.path("intl-link"), "dir");
  project.write("intl/nb.po", PO);
  project.write("intl/sv.po", PO);
  project.write(
    "elmera-intl.json",
    JSON.stringify({ include: ["*.ts"], catalogs: "intl-link/{locale}.po", locales: ["nb"] })
  );

  const { outcome } = compileCatalogImport({
    config: project.path("elmera-intl.json"),
    file: join(realpathSync(project.path(".")), file),
    readPo: () => Buffer.from(PO),
    source: false,
  });

  expect(outcome._tag).toBe(compiles ? "Module" : "Failed");
});

// Unit under test: the same import, for a file that is the real path of several locales' catalogs. Oracle: a catalog
// import compiles one locale, the one its file names; a file two locales' catalogs link to names neither uniquely, so
// the real-path match must not pick one by the order of `locales`, and the import is refused naming both locales, each
// of which needs a PO of its own.
it("refuses a file that several locales' catalogs link to, given at its real path", ({ project }) => {
  project.write("shared/en.po", PO);
  mkdirSync(project.path("intl"), { recursive: true });
  symlinkSync(project.path("shared/en.po"), project.path("intl/en-US.po"), "file");
  symlinkSync(project.path("shared/en.po"), project.path("intl/en-GB.po"), "file");
  project.write(
    "elmera-intl.json",
    JSON.stringify({ include: ["*.ts"], catalogs: "intl/{locale}.po", locales: ["en-US", "en-GB"] })
  );

  const real = realpathSync(project.path("."));
  const { outcome } = compileCatalogImport({
    config: join(real, "elmera-intl.json"),
    file: join(real, "shared/en.po"),
    readPo: () => Buffer.from(PO),
    source: false,
  });

  expect(outcome._tag === "Failed" ? outcome.error.message : outcome._tag).toBe(
    "elmera-intl: shared/en.po is the catalog of en-US, en-GB through a link; each locale needs a PO of its own (intl/{locale}.po)"
  );
});

// Unit under test: the import both hosts share, for a locale whose catalog directory links to another locale's
// (`intl/sv -> nb`), given the file at its real path, as the hosts hand it over (#98). Oracle: as for a shared file
// above, a file the catalogs of two locales resolve to names neither, also when one locale's catalog names it as
// written: compiled for `nb`, `sv`'s import would get `nb`'s plural rules and formats with no error, so the import is
// refused naming both locales, though `nb` is configured and names the file as written.
it("refuses a file one locale names and another's catalog directory links to, given at its real path", ({
  project,
}) => {
  project.write("intl/nb/messages.po", PO);
  symlinkSync("nb", project.path("intl/sv"), "dir");
  project.write(
    "elmera-intl.json",
    JSON.stringify({ include: ["*.ts"], catalogs: "intl/{locale}/messages.po", locales: ["nb", "sv"] })
  );

  const { outcome } = compileCatalogImport({
    config: project.path("elmera-intl.json"),
    file: project.path("intl/nb/messages.po"),
    readPo: () => Buffer.from(PO),
    source: false,
  });

  expect(outcome._tag === "Failed" ? outcome.error.message : outcome._tag).toBe(
    "elmera-intl: intl/nb/messages.po is the catalog of nb, sv through a link; each locale needs a PO of its own (intl/{locale}/messages.po)"
  );
});

// Unit under test: the import both hosts share, for an absolute `catalogs` with a `..` after a directory that does not
// exist (`/mnt/web -> app`, `unmounted` absent), given the PO checked in where that pattern collapses lexically.
// Oracle: the kernel resolves the pattern as written, so no locale's catalog exists there (`extract` refuses it with
// `CatalogClimbsMissing`, #91), and a catalog path that does not resolve cannot be the file imported, which exists: the
// import is refused by name as the catalog of none, never compiled for `nb` by a collapsed `..`.
it("refuses a file an absolute catalog pattern reaches only by collapsing a `..` after a missing directory", ({
  project,
}) => {
  project.write("messages/nb.po", PO);
  mkdirSync(project.path("app"), { recursive: true });
  symlinkSync(project.path("app"), project.path("mnt-web"), "dir");
  const catalogs = `${project.path("mnt-web")}/unmounted/../../messages/{locale}.po`;
  project.write("app/elmera-intl.json", JSON.stringify({ include: ["*.ts"], catalogs, locales: ["nb"] }));

  const { outcome } = compileCatalogImport({
    config: project.path("app/elmera-intl.json"),
    file: project.path("messages/nb.po"),
    readPo: () => Buffer.from(PO),
    source: false,
  });

  expect(outcome._tag === "Failed" ? outcome.error.message : outcome._tag).toBe(
    `elmera-intl: ../messages/nb.po is not a configured catalog (${catalogs}, nb)`
  );
});

// Unit under test: the import both hosts share, for `?source` under a config that names `en` (#148). Oracle: `check`
// compiles a configured `en` from its own PO and validates that file, so `?source` on another locale's PO would ship
// msgids `check` never compiled as `en`; on `en.po` it compiles the plain import's input, so a configured `en` keeps
// one import form. Either `?source` import is refused with the text stated here (the PO imported, why, and `en`'s
// catalog as the config writes it, to import instead), depending on the config alone, not on the formats module it
// names: dropping `en` from the config repairs it. The plain import of `en.po` in the same project still compiles.
it("refuses ?source on any PO when en is configured, naming en's catalog, and compiles en.po itself", ({
  project,
}) => {
  project.write("formats.ts", "export const formats = {};\n");
  project.write(
    "elmera-intl.json",
    JSON.stringify({
      include: ["*.ts"],
      catalogs: "intl/{locale}.po",
      locales: ["nb", "en"],
      formats: "formats.ts",
    })
  );
  const load = (file: string, source: boolean) =>
    compileCatalogImport({
      config: project.path("elmera-intl.json"),
      file: project.path(file),
      readPo: () => Buffer.from(PO),
      source,
    });

  for (const file of ["intl/nb.po", "intl/en.po"]) {
    const { dependencies, outcome } = load(file, true);

    expect(outcome._tag === "Failed" ? outcome.error.message : outcome._tag).toBe(
      `elmera-intl: ${file}?source compiles the msgids as en only when en is not configured; import en's catalog, intl/en.po, instead`
    );
    expect(dependencies).toEqual([project.path("elmera-intl.json")]);
  }
  expect(load("intl/en.po", false).outcome._tag).toBe("Module");
});

// Unit under test: the same refusal's catalog path, for catalogs reached through links. Oracle: the config's own path,
// as written, with `en` for `{locale}`: the file `check` reads; never a path reached by resolving links, which may be no
// file the app can import:
// - a link before a `..` (`current -> releases/v1`, `<root>/current/../{locale}.po`): resolving it names
//   `releases/en.po`, and collapsing the pattern lexically names `en.po` at the root; the config's path is neither;
// - `intl/en.po` linked to a directory named `intl/english.po`: resolving it would put that directory in the hint,
//   which no host imports as a catalog; the config's `intl/en.po` is the path to name.
it.for([
  {
    name: "a link before a `..` in the pattern",
    catalogs: (real: string) => `${real}/current/../{locale}.po`,
    lay: (project: Project) => {
      mkdirSync(project.path("releases/v1"), { recursive: true });
      symlinkSync(project.path("releases/v1"), project.path("current"), "dir");
      project.write("releases/en.po", PO);
    },
    shown: (real: string) => `${real}/current/../en.po`,
  },
  {
    name: "en.po linked to a directory named like a PO",
    catalogs: () => "intl/{locale}.po",
    lay: (project: Project) => {
      mkdirSync(project.path("intl/english.po"), { recursive: true });
      symlinkSync("english.po", project.path("intl/en.po"), "dir");
    },
    shown: () => "intl/en.po",
  },
])("names en's catalog for $name", ({ catalogs, lay, shown }, { project }) => {
  const real = realpathSync(project.path("."));
  lay(project);
  project.write(
    "elmera-intl.json",
    JSON.stringify({ include: ["*.ts"], catalogs: catalogs(real), locales: ["nb", "en"] })
  );

  const { outcome } = compileCatalogImport({
    config: join(real, "elmera-intl.json"),
    file: join(real, "nb.po"),
    readPo: () => Buffer.from(PO),
    source: true,
  });

  expect(outcome._tag === "Failed" ? outcome.error.message : outcome._tag).toBe(
    `elmera-intl: nb.po?source compiles the msgids as en only when en is not configured; import en's catalog, ${shown(real)}, instead`
  );
});

// Unit under test: what an import of a locale that inherits depends on, for the host to watch. Oracle: the files its
// output is made of: the inherited PO beside the config, on failure too, so that writing the missing file, or saving one
// that is not UTF-8 as UTF-8, repairs the import; and none for `?source`, which compiles the imported PO's msgids alone.
// By hand, a PO that is not UTF-8 is refused as an imported one is (`CatalogUnreadable`, #146), naming the inherited file.
it("depends on the PO the imported locale inherits from, missing, not UTF-8 or read", ({ project }) => {
  project.write(
    "elmera-intl.json",
    JSON.stringify({
      include: ["*.ts"],
      catalogs: "intl/{locale}.po",
      locales: ["nb", "nb-x-guen"],
      inherits: { "nb-x-guen": "nb" },
    })
  );
  project.write("intl/nb-x-guen.po", PO.replace('"Hei"', '""'));
  const load = (isSource: boolean) => {
    const { dependencies, outcome } = compileCatalogImport({
      config: project.path("elmera-intl.json"),
      file: project.path("intl/nb-x-guen.po"),
      readPo: () => readFileSync(project.path("intl/nb-x-guen.po")),
      source: isSource,
    });

    return { dependencies, text: outcome._tag === "Module" ? outcome.code : outcome.error.message };
  };
  const both = [project.path("elmera-intl.json"), project.path("intl/nb.po")];
  const missing = load(false);
  const source = load(true);
  writeFileSync(project.path("intl/nb.po"), PO.replace("Hei", "H\u00E9"), "latin1");
  const notUtf8 = load(false);
  project.write("intl/nb.po", PO);
  const compiled = load(false);

  expect([missing, source, notUtf8, compiled].map(({ dependencies }) => dependencies)).toEqual([
    both,
    [project.path("elmera-intl.json")],
    both,
    both,
  ]);
  expect(missing.text).toMatch(/^elmera-intl: nb-x-guen inherits from nb \(intl\/nb\.po\): ENOENT/u);
  expect(source.text).toMatch(/^export default /u);
  expect(notUtf8.text).toBe(
    "intl/nb.po: CatalogUnreadable: intl/nb.po cannot be read: not UTF-8 text\n  fix: save intl/nb.po as UTF-8"
  );
  expect(compiled.text).toContain("Hei");
});
