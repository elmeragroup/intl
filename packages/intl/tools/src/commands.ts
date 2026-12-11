// The CLI's two operations over a project: `extract` writes catalogs, `check` proves them in sync and compilable. Each
// is an effect over its edges (the scan, the formats module, the catalogs' reads and writes); what it decides from what
// it read is pure, in `catalog-plan.ts` and `catalog-check.ts`. `extract`'s sync is `catalog-sync.ts`'s.
import * as Effect from "effect/Effect";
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
 * Check that every catalog is in sync with the sources and compiles: no two locales' catalogs are one file, each
 * source message is present and translated, no entry is obsolete, every msgid and msgstr parses, each translation
 * keeps its source's arguments and tags, no two keys share a wire key, the serializer version matches, every source
 * and translation dry-formats with the app's `formats` (reported beside the other rules' problems), and, once all of
 * that passed, each locale's catalog (and the English one) compiles whole, as the loaders will compile it.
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
  for (const locale of config.locales) {
    problems.push(...checkLocale(yield* readCatalog(config, locale), sources.compiled, resolved));
  }

  if (problems.length > 0) {
    return { report: { problems, messages, written: [], unreachable: [] }, sources: read } satisfies CheckRun;
  }

  // Last, on catalogs every other rule passed: the artifact the loaders build, compiled and dry-formatted with the
  // app's formats, each configured PO read again from its own path, as the loaders will read it. An `en` that is not
  // configured compiles from the first locale's PO: every PO holds the same msgids once in sync.
  const files = yield* CatalogFiles;
  const unreachable: Array<UnreachableArm> = [];
  // The catalogs found not UTF-8 at a compile's read: reported once each, and not read again (`en` may compile from
  // one), so a later read of a file removed meanwhile cannot crash the run and lose the problem.
  const notUtf8 = new Set<string>();
  // `locale` is the one compiled for; `catalogLocale` the one whose PO it compiles from, which diagnostics name.
  const own = config.locales.map((locale) => ({ locale, catalogLocale: locale }));
  const compiles = config.locales.some(isSourceLocale)
    ? own
    : [...own, { locale: SOURCE_LOCALE, catalogLocale: config.locales[0] ?? SOURCE_LOCALE }];
  for (const { locale, catalogLocale } of compiles) {
    const path = catalogPath(config, catalogLocale);

    if (notUtf8.has(path)) {
      continue;
    }

    const file = relative(config.root, path);
    const text = decodeUtf8(yield* files.readExisting(path));

    // Read again, it may have been saved in another encoding since the rules read it.
    if (text === undefined) {
      notUtf8.add(path);
      problems.push(notUtf8Problem({ file, locale: catalogLocale }));
      continue;
    }

    const result = compileLocale(text, { file, locale, formats: formats.formats });
    problems.push(...result.problems);
    unreachable.push(...result.unreachable);
  }

  return {
    report: { problems, messages, written: [], unreachable },
    sources: read,
  } satisfies CheckRun;
});
