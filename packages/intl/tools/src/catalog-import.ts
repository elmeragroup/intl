// What one `*.po` import compiles to, what it depends on and what it fails with, for every host: Next's po-loader and
// Vite's `load` each only map it onto their loader context. A synchronous compile with no project-services runtime, for
// loader workers: the extractor, the commands and the watcher stay outside its import graph.
import { relative } from "node:path";

import type { Catalog } from "@elmeragroup/intl/internal/catalog";
import { SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";

import { compileCatalog } from "./compile";
import { describeProblem } from "./problem";
import { catalogLocales, catalogPath, isSourceLocale } from "./project-catalogs";
import { loadConfig } from "./project-config";
import { loadFormats } from "./project-formats";
import { decodeUtf8, notUtf8Problem, readPo } from "./utf8";

/** One `*.po` import, as a host hands it over. */
export type CatalogImportRequest = {
  /** Absolute path of `elmera-intl.json`. */
  readonly config: string;
  /** Absolute path of the imported PO. */
  readonly file: string;
  /**
   * The PO's bytes, read only once the config, the locale and the formats hold, and decoded strictly here: a PO that is
   * not UTF-8 fails as `CatalogUnreadable`, as every command refuses it. A throw propagates as it is.
   */
  readonly readPo: () => Uint8Array;
  /** Compile the msgids as the English catalog (`?source`), when `en` is not configured. */
  readonly source: boolean;
};

/** What the import compiles to, and the files it depends on. */
export type CatalogImport = {
  /** The paths the adapter reports to its host as the import's dependencies, failed or not. */
  readonly dependencies: ReadonlyArray<string>;
  readonly outcome:
    | { readonly _tag: "Module"; readonly code: string }
    | { readonly _tag: "Failed"; readonly error: Error };
};

/**
 * Compile one imported PO to the module exporting its catalog, for the locale its path names (or English, with
 * `source`, when `en` is not configured), with the app's `formats`. The dependencies are the config, on every outcome,
 * and, once the PO is a configured locale's catalog, the formats module and the PO that locale inherits from (`inherits`;
 * none for a `source` import, which compiles msgids): the paths the adapter reports to its host, which decides what a
 * change to one of them reruns. A `source` import under a config that names `en` fails with one text on
 * every host, naming `en`'s catalog to import instead; so does a PO of no configured locale, with another, and a PO
 * several locales' catalogs resolve to with a third, naming them; a catalog that does not compile fails with the
 * `CatalogCompileError` itself.
 *
 * @param request - The import.
 * @returns The module's code or the failure, with the paths the import depends on.
 */
export function compileCatalogImport(request: CatalogImportRequest): CatalogImport {
  const loaded = loadConfig(request.config);

  if (loaded._tag === "ConfigInvalid") {
    return failed([request.config], new Error(describeProblem(loaded.problem)));
  }

  const { config } = loaded;
  const file = relative(config.root, request.file);
  // `?source` stands in for `en` only when `en` has no catalog of its own (#148). `check` compiles a configured `en` from
  // its own PO, so `?source` on another locale's PO would ship msgids `check` never compiled as `en`; on `en`'s own PO
  // it compiles the same input as the plain import, and is refused too, so a configured `en` has one import form.
  // Refused before the PO's locale is resolved; the config alone controls this refusal, so it is the one dependency. It
  // names `en`'s catalog as the config writes it, the file `check` reads, as the refusal of a PO of no configured locale
  // prints the pattern: never a path reached through links, which may be no file the app can import.
  if (request.source && config.locales.some(isSourceLocale)) {
    return failed(
      [request.config],
      new Error(
        `elmera-intl: ${file}?source compiles the msgids as ${SOURCE_LOCALE} only when ${SOURCE_LOCALE} is not configured; import ${SOURCE_LOCALE}'s catalog, ${config.catalogs.replaceAll("{locale}", SOURCE_LOCALE)}, instead`
      )
    );
  }

  const [locale, ...others] = catalogLocales(config, request.file);

  // A file several locales' catalogs resolve to is refused for each of them, naming them: compiled for one, another's
  // import would get its plural rules and formats with no error. Only the same real path is refused here: a hard link
  // reaches the import as two paths, each compiled for its own locale. `check`, `extract` and the watch refuse both
  // (`CatalogShared`, #120), so `check` refuses at least what this refuses.
  if (locale !== undefined && others.length > 0) {
    return failed(
      [request.config],
      new Error(
        `elmera-intl: ${file} is the catalog of ${[locale, ...others].join(", ")} through a link; each locale needs a PO of its own (${config.catalogs})`
      )
    );
  }

  if (locale === undefined) {
    return failed(
      [request.config],
      new Error(
        `elmera-intl: ${file} is not a configured catalog (${config.catalogs}, ${config.locales.join(", ")})`
      )
    );
  }

  const parent = request.source ? undefined : config.inherits.get(locale);
  const dependencies = [
    request.config,
    ...(config.formats === undefined ? [] : [config.formats]),
    ...(parent === undefined ? [] : [catalogPath(config, parent)]),
  ];
  const formats = loadFormats(config);

  if (formats._tag === "ConfigInvalid") {
    return failed(dependencies, new Error(describeProblem(formats.problem)));
  }

  const po = decodeUtf8(request.readPo());

  if (po === undefined) {
    return failed(dependencies, new Error(describeProblem(notUtf8Problem({ file, locale }))));
  }

  let inheritedPo: string | undefined;

  if (parent !== undefined) {
    const path = catalogPath(config, parent);
    const shown = relative(config.root, path);
    const inherited = readPo(path);

    // The import's own outcome, so the file's repair reruns the import, which depends on it.
    if (inherited._tag === "NotUtf8") {
      return failed(
        dependencies,
        new Error(describeProblem(notUtf8Problem({ file: shown, locale: parent })))
      );
    }

    if (inherited._tag === "Unreadable") {
      return failed(
        dependencies,
        new Error(`elmera-intl: ${locale} inherits from ${parent} (${shown}): ${inherited.reason}`)
      );
    }

    inheritedPo = inherited.text;
  }

  const compiled = compileCatalog(po, request.source ? SOURCE_LOCALE : locale, {
    formats: formats.formats,
    inheritedPo,
  });

  if (compiled._tag === "CatalogCompileError") {
    return failed(dependencies, compiled);
  }

  return { dependencies, outcome: { _tag: "Module", code: catalogModule(compiled.catalog) } };
}

function failed(dependencies: ReadonlyArray<string>, error: Error): CatalogImport {
  return { dependencies, outcome: { _tag: "Failed", error } };
}

// An ES module whose default export is the catalog: `JSON.parse` of a string literal, which engines parse faster than
// the same object literal.
function catalogModule(catalog: Catalog): string {
  return `export default JSON.parse(${JSON.stringify(JSON.stringify(catalog))});\n`;
}
