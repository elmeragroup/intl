import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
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
    readPo: () => PO,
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
    readPo: () => PO,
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
    readPo: () => PO,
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
    readPo: () => PO,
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
// catalog relative to the root, to import instead), depending on the config alone, not on the formats module it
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
      readPo: () => PO,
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

// Unit under test: the same refusal's catalog path, for catalogs reached through links. Oracle: the path named is one
// the app can import as `en`'s catalog, relative to the root:
// - a link before a `..` (`current -> releases/v1`, `<root>/current/../{locale}.po`): the kernel takes `current/..` to
//   `releases`, so the catalog is `releases/en.po`; collapsing the pattern lexically would name `en.po` at the root, no
//   catalog;
// - a missing `en.po` under a linked directory (`catalogs -> intl`): no file exists to resolve, so the configured path
//   is named, `catalogs/en.po`, not the file a future write through the link would create;
// - `intl/en.po -> english.txt`: the link's target is no PO (a host bundles it as an asset, not a catalog), so the
//   configured `intl/en.po` is named.
it.for([
  {
    name: "a link before a `..` in the pattern",
    catalogs: (real: string) => `${real}/current/../{locale}.po`,
    lay: (project: Project) => {
      mkdirSync(project.path("releases/v1"), { recursive: true });
      symlinkSync(project.path("releases/v1"), project.path("current"), "dir");
      project.write("releases/en.po", PO);
    },
    shown: "releases/en.po",
  },
  {
    name: "a missing en.po under a linked directory",
    catalogs: (real: string) => `${real}/catalogs/{locale}.po`,
    lay: (project: Project) => {
      mkdirSync(project.path("intl"), { recursive: true });
      symlinkSync(project.path("intl"), project.path("catalogs"), "dir");
    },
    shown: "catalogs/en.po",
  },
  {
    name: "en.po linked to a file that is no PO",
    catalogs: () => "intl/{locale}.po",
    lay: (project: Project) => {
      project.write("intl/english.txt", PO);
      symlinkSync("english.txt", project.path("intl/en.po"), "file");
    },
    shown: "intl/en.po",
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
    readPo: () => PO,
    source: true,
  });

  expect(outcome._tag === "Failed" ? outcome.error.message : outcome._tag).toBe(
    `elmera-intl: nb.po?source compiles the msgids as en only when en is not configured; import en's catalog, ${shown}, instead`
  );
});
