// The CLI's two operations over a project: `extract` writes catalogs, `check` proves them in sync and compilable. Each
// is an effect over its edges (the scan, the formats module, the catalogs' reads and writes); what it decides from what
// it read is pure, in `catalog-plan.ts` and `catalog-check.ts`. `extract`'s sync is `catalog-sync.ts`'s.
import * as Effect from "effect/Effect";
import { createHash } from "node:crypto";
import { relative } from "node:path";

import { SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";
import { resolveFormats } from "@elmeragroup/intl/internal/icu";

import { checkLocale, checkSources, compileLocale } from "./catalog-check";
import { CatalogFiles, readCatalog, sharedCatalogProblems } from "./catalog-files";
import { extractCatalogs } from "./catalog-sync";
import type { UnreachableArm } from "./compile";
import type { Problem } from "./problem";
import { scanProject } from "./project";
import { catalogPath, isSourceLocale } from "./project-catalogs";
import type { ProjectConfig } from "./project-config";
import { ProjectFormats } from "./project-formats-service";
import { decodeUtf8, notUtf8Problem } from "./utf8";

/** What one command run found. Success has no problems. */
export type CommandReport = {
  readonly problems: ReadonlyArray<Problem>;
  /** Messages extracted from the sources. */
  readonly messages: number;
  /** Files written (extract only). */
  readonly written: ReadonlyArray<string>;
  /** Arms the compile's branch pass does not reach (check only): information, not problems. */
  readonly unreachable: ReadonlyArray<UnreachableArm>;
};

/** A `check` run: its report, and the source files it read, which a host watches so that a repair of one checks again. */
export type CheckRun = {
  readonly report: CommandReport;
  /** Each source file the scan read, as its path joined to the root; undefined when the scan was skipped. */
  readonly sources: ReadonlyArray<string> | undefined;
};

/**
 * Extract messages and write each locale's PO (`extractCatalogs`). Existing translations, flags and the files are kept
 * when unchanged. Writes nothing when any source or catalog fails, or two locales' catalogs are one file; a write that
 * finds its catalog has become another locale's file, or finds the path of a catalog it read as absent changed since,
 * stops there, the earlier writes standing.
 *
 * @param config - The project config.
 * @returns The problems (if any), the message count and the files written; fails with `ProjectIoFailed` on I/O the
 *   commands do not classify.
 */
export const runExtract = /* @__PURE__ */ Effect.fn("elmera-intl.extract")(function* (config: ProjectConfig) {
  const { problems, messages, written } = yield* extractCatalogs(config);

  return {
    problems,
    messages,
    written,
    unreachable: [],
  } satisfies CommandReport;
});

/**
 * Check that every catalog is in sync with the sources and compiles: no two locales' catalogs are one file, each source
 * message is present and translated (or left to the locale it inherits from), no entry is obsolete, every msgid and
 * msgstr parses, each translation keeps its source's arguments and tags, no two keys share a wire key, the serializer
 * version matches, every source and translation dry-formats with the app's `formats` (reported beside the other rules'
 * problems), and, once all of that passed, each locale's catalog (and the English one) compiles whole, as the loaders
 * will compile it. Each catalog is read once for the rules and again for each compile; a compile read that differs from
 * the rules' is reported (`CatalogChanged`) and not compiled. That catches a catalog changed between its own reads, not
 * a set of catalogs that never existed together: one changed and changed back between them reads as unchanged.
 *
 * @param config - The project config.
 * @returns Every problem found, each naming its fix, and the arms the compile does not reach, with the source files
 *   read; fails with `ProjectIoFailed` on I/O the commands do not classify.
 */
export const runCheck = /* @__PURE__ */ Effect.fn("elmera-intl.check")(function* (config: ProjectConfig) {
  const formats = yield* ProjectFormats.use((loader) => loader.load(config));

  if (formats._tag === "ConfigInvalid") {
    return {
      report: { problems: [formats.problem], messages: 0, written: [], unreachable: [] },
      sources: undefined,
    } satisfies CheckRun;
  }

  const scanned = yield* scanProject(config);
  const { sources: read } = scanned;

  if (scanned._tag === "Failed") {
    return {
      report: { problems: scanned.problems, messages: 0, written: [], unreachable: [] },
      sources: read,
    } satisfies CheckRun;
  }

  const messages = scanned.messages.length;
  // The sources are analysed once; each locale's PO is read and checked against them in turn, holding one at a time.
  const resolved = resolveFormats(formats.formats);
  const sources = checkSources(scanned, resolved);
  // Two locales whose catalogs are one file (a link, a hard link) are refused, as `extract` refuses them (#120), and
  // end the catalog phase there: reading a catalog of a refused config only adds noise, and a shared file the user
  // cannot read would fail the whole command where `extract` reports the refusal.
  const shared = yield* sharedCatalogProblems(config);

  if (shared.length > 0) {
    return {
      report: { problems: [...sources.problems, ...shared], messages, written: [], unreachable: [] },
      sources: read,
    } satisfies CheckRun;
  }

  const problems: Array<Problem> = [...sources.problems];
  // Each catalog's bytes as the rules read them, by path, as a digest: one catalog is held at a time.
  const checked = new Map<string, string>();
  for (const locale of config.locales) {
    const catalog = yield* readCatalog(config, locale);
    checked.set(catalog.path, digestOf(catalog.bytes));
    problems.push(...checkLocale(catalog, sources.compiled, resolved, config.inherits));
  }

  if (problems.length > 0) {
    return { report: { problems, messages, written: [], unreachable: [] }, sources: read } satisfies CheckRun;
  }

  // Last, on catalogs every other rule passed: the artifact the loaders build, compiled and dry-formatted with the
  // app's formats, each configured PO read again from its own path, as the loaders will read it. An `en` that is not
  // configured compiles from the first locale's PO: every PO holds the same msgids once in sync.
  const files = yield* CatalogFiles;
  const unreachable: Array<UnreachableArm> = [];
  // The catalogs refused at a compile's read, not UTF-8 or changed since the rules read them: reported once each, and
  // not read again (`en` may compile from one), so a later read of a file removed meanwhile cannot crash the run and
  // lose the problem.
  const refused = new Set<string>();
  // `locale` is the one compiled for; `catalogLocale` the one whose PO it compiles from, which diagnostics name.
  const own = config.locales.map((locale) => ({ locale, catalogLocale: locale }));
  const compiles = config.locales.some(isSourceLocale)
    ? own
    : [...own, { locale: SOURCE_LOCALE, catalogLocale: config.locales[0] ?? SOURCE_LOCALE }];
  // One catalog's text for a compile, or none when this read or an earlier one refused it.
  const readChecked = Effect.fnUntraced(function* (catalogLocale: string) {
    const path = catalogPath(config, catalogLocale);

    if (refused.has(path)) {
      return undefined;
    }

    const file = relative(config.root, path);
    const bytes = yield* files.readExisting(path);
    const text = decodeUtf8(bytes);

    // Read again, it may have been saved in another encoding since the rules read it.
    if (text === undefined) {
      refused.add(path);
      problems.push(notUtf8Problem({ file, locale: catalogLocale }));

      return undefined;
    }

    // Or saved otherwise, or replaced through a link on its path: the rules passed on other bytes.
    if (digestOf(bytes) !== checked.get(path)) {
      refused.add(path);
      problems.push(catalogChangedDuringCheck({ file, locale: catalogLocale }));

      return undefined;
    }

    return { file, text };
  });
  for (const { locale, catalogLocale } of compiles) {
    const parent = config.inherits.get(locale);
    const catalog = yield* readChecked(catalogLocale);
    const inherited = parent === undefined ? undefined : yield* readChecked(parent);

    if (catalog === undefined || (parent !== undefined && inherited === undefined)) {
      continue;
    }

    const result = compileLocale(catalog.text, {
      file: catalog.file,
      locale,
      formats: formats.formats,
      inheritedPo: inherited?.text,
    });
    problems.push(...result.problems);
    unreachable.push(...result.unreachable);
  }

  return {
    report: { problems, messages, written: [], unreachable },
    sources: read,
  } satisfies CheckRun;
});

// A catalog's bytes as a digest, absent included, for telling whether a later read of it read the same.
function digestOf(bytes: Uint8Array | undefined): string {
  return bytes === undefined ? "" : createHash("sha256").update(bytes).digest("base64");
}

// The problem that a catalog's compile read differs from its rules' read: the rules' verdict is of other bytes, so the
// compile is skipped. The message states only what was observed; what can cause it is on the problem's page.
function catalogChangedDuringCheck(at: { readonly file: string; readonly locale: string }): Problem {
  return {
    code: "CatalogChanged",
    message: `${at.locale}'s catalog ${at.file} changed between validation and compilation, so check did not compile it`,
    fix: "run `elmera-intl check` again after the catalogs stop changing",
    file: at.file,
    locale: at.locale,
  };
}
