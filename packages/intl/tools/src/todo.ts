// The `elmera-intl` to-do list: the translation work a coding agent picks up. Read-only. Without a locale it counts each
// configured locale's work; with one it lists that locale's entries to translate or repair, each with what the agent
// needs to write it (the source, its tags, its sites in code, the problems to fix, the `basis` `apply` checks a repair
// against). The CLI (cli-run.ts) is its only caller: the hosts never run it, so neither their graphs nor `check` load it.
import * as Effect from "effect/Effect";

import { SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";
import { resolveFormats } from "@elmeragroup/intl/internal/icu";
import type { ResolvedFormats } from "@elmeragroup/intl/internal/icu";
import { hashKey } from "@elmeragroup/intl/internal/message";

import type { CompiledSource } from "./catalog-check";
import { checkSources, judgeTranslation } from "./catalog-check";
import { RUN_EXTRACT } from "./catalog-plan";
import type { PreflightedCatalog } from "./catalog-preflight";
import { preflightCatalog, untranslatableLocale } from "./catalog-preflight";
import { printProblems, ProblemsFound } from "./command-run";
import { entryBasis } from "./entry-basis";
import { renderJsonDocument } from "./json-report";
import { pluralCategories } from "./plural-categories";
import type { Problem } from "./problem";
import type { MessageSite } from "./project";
import { scanProject } from "./project";
import type { ProjectConfig } from "./project-config";
import { readConfig } from "./project-config-read";
import { ProjectFormats } from "./project-formats-service";
import { Reporter } from "./reporter";

/** What `todo` is asked: one locale's work (at most `limit` items of it), or every locale's count. */
export type TodoRequest =
  | { readonly _tag: "Summary" }
  | { readonly _tag: "Locale"; readonly locale: string; readonly limit: number | undefined };

/** One entry to translate (empty) or repair (failing), as an agent writes it. */
export type TodoItem = {
  /** The wire key `apply`'s patch names the entry by. */
  readonly wire: string;
  /** The English ICU source (the msgid). */
  readonly source: string;
  /** The context (msgctxt), or null. */
  readonly context: string | null;
  /** The current msgstr; empty when untranslated. */
  readonly translation: string;
  /** The entry's `entryBasis`, which a repair echoes; undefined (left out of the JSON) for an empty entry. */
  readonly basis: string | undefined;
  /** What the current translation fails; none for an empty entry. */
  readonly problems: ReadonlyArray<Problem>;
  /** What each positional tag stands for (`<x0> = <a href>`). */
  readonly tags: ReadonlyArray<string>;
  /** Where code declares the message, at most two. */
  readonly sites: ReadonlyArray<MessageSite>;
};

/** The plural categories a locale's rules select, or null when Node's rules for it are not its own. */
export type PluralCategories = {
  readonly cardinal: ReadonlyArray<string>;
  readonly ordinal: ReadonlyArray<string>;
} | null;

/** `todo`'s own fields in its `--json` document. A refusal carries none. */
export type TodoFields =
  | {
      /** Each configured locale's `remaining`, in the config's order, `en` left out. */
      readonly locales: Readonly<Record<string, number>>;
    }
  | {
      readonly locale: string;
      readonly plural: PluralCategories;
      /** The first `limit` of the locale's work, in the catalog's order. */
      readonly items: ReadonlyArray<TodoItem>;
      /** Every entry a source uses that is empty or fails `judgeTranslation`: the work left, whatever `limit` shows. */
      readonly remaining: number;
    };

/** What a `todo` run found: the work, or the problems that refuse it. */
export type TodoReport =
  | { readonly _tag: "Refused"; readonly problems: ReadonlyArray<Problem> }
  | { readonly _tag: "Listed"; readonly fields: TodoFields };

/** One locale's work, or the source messages its catalog lacks. */
type LocaleWork =
  | { readonly _tag: "Work"; readonly items: ReadonlyArray<TodoItem> }
  | { readonly _tag: "OutOfSync"; readonly problems: ReadonlyArray<Problem> };

/**
 * A locale's work, decided from its preflighted catalog and the compiled sources: every source message must be in the
 * catalog (else `CatalogOutOfSync`, fixed by `extract`); an entry no source uses is no work, as `check` reports it
 * instead; each other entry that is empty or fails `judgeTranslation` is an item, in the catalog's order.
 *
 * @param ready - The locale's catalog, as the preflight passed it.
 * @param sources - The compiled sources, from `checkSources`.
 * @param formats - The app's named styles, resolved.
 * @returns The items, or a `CatalogOutOfSync` problem per source message the catalog lacks.
 */
function localeWork(
  ready: PreflightedCatalog,
  sources: ReadonlyArray<CompiledSource>,
  formats: ResolvedFormats
): LocaleWork {
  const { catalog } = ready;
  const at = { file: catalog.shown, locale: catalog.locale };
  const present = new Set(ready.entries.map(({ key }) => key));
  const missing = sources.flatMap(({ message }): ReadonlyArray<Problem> =>
    present.has(message.key)
      ? []
      : [
          {
            code: "CatalogOutOfSync",
            message: "message missing from the catalog",
            fix: RUN_EXTRACT,
            ...at,
            key: message.key,
          },
        ]
  );

  if (missing.length > 0) {
    return { _tag: "OutOfSync", problems: missing };
  }

  const byKey = new Map(sources.map((source) => [source.message.key, source] as const));
  const items = ready.entries.flatMap(({ key, entry }): ReadonlyArray<TodoItem> => {
    const source = byKey.get(key);

    if (source === undefined) {
      return [];
    }

    const item = {
      wire: hashKey(key),
      source: entry.source,
      context: entry.context ?? null,
      translation: entry.translation,
      tags: source.message.comments,
      sites: source.message.sites ?? [],
    };

    // Empty is the work itself: no problem to show, and no basis, since a fill requires the entry still empty.
    if (entry.translation === "") {
      return [{ ...item, basis: undefined, problems: [] }];
    }

    const { problems } = judgeTranslation(entry, key, source.slots, { ...at, formats });

    return problems.length === 0 ? [] : [{ ...item, basis: entryBasis(entry), problems }];
  });

  return { _tag: "Work", items };
}

const refuse = (problems: ReadonlyArray<Problem>): TodoReport => ({ _tag: "Refused", problems });

// The categories the locale's plural rules select, as the judge reads them: null when the guard stands down.
function pluralOf(locale: string): PluralCategories {
  const cardinal = pluralCategories(locale, "cardinal");
  const ordinal = pluralCategories(locale, "ordinal");

  return cardinal === undefined || ordinal === undefined ? null : { cardinal, ordinal };
}

// Each locale's work, decided in turn (one catalog held at a time), or every problem that refuses one of them.
const workOf = /* @__PURE__ */ Effect.fnUntraced(function* (
  config: ProjectConfig,
  locales: ReadonlyArray<string>,
  sources: ReadonlyArray<CompiledSource>,
  formats: ResolvedFormats
) {
  const problems: Array<Problem> = [];
  const work: Array<{ readonly locale: string; readonly items: ReadonlyArray<TodoItem> }> = [];
  for (const locale of locales) {
    const ready = yield* preflightCatalog(config, locale);

    if (ready._tag === "Refused") {
      problems.push(...ready.problems);
      continue;
    }

    const found = localeWork(ready, sources, formats);

    if (found._tag === "OutOfSync") {
      problems.push(...found.problems);
    } else {
      work.push({ locale, items: found.items });
    }
  }

  return { problems, work };
});

/**
 * `todo` on the project whose config is at `configPath`: refused on a config or formats module that does not load, a
 * scan that fails, any problem with the sources (`checkSources`: a source that does not compile, two keys sharing a
 * wire key, an include pattern that matches nothing), or, for each locale it covers, a failed catalog preflight or a
 * catalog missing a source message. A summary covers every configured locale but `en`, and is refused when any is.
 *
 * @param configPath - The absolute path of the project's `elmera-intl.json`.
 * @param request - The locale and limit, or a summary.
 * @returns The work, or every problem that refuses it; I/O the commands do not classify is a defect, as for `check`.
 */
export const todoReport = /* @__PURE__ */ Effect.fn("elmera-intl.todo")(
  function* (configPath: string, request: TodoRequest) {
    const loaded = yield* readConfig(configPath);

    if (loaded._tag === "ConfigInvalid") {
      return refuse([loaded.problem]);
    }

    const { config } = loaded;
    // The locale's own refusal before any scan (the preflight repeats it): a mistyped locale costs no project scan.
    const untranslatable =
      request._tag === "Locale" ? untranslatableLocale(config, request.locale) : undefined;

    if (untranslatable !== undefined) {
      return refuse([untranslatable]);
    }

    const formats = yield* ProjectFormats.use((loader) => loader.load(config));

    if (formats._tag === "ConfigInvalid") {
      return refuse([formats.problem]);
    }

    // Sites only for a locale's items: a summary lists none.
    const scanned = yield* scanProject(config, { sites: request._tag === "Locale" });

    if (scanned._tag === "Failed") {
      return refuse(scanned.problems);
    }

    const resolved = resolveFormats(formats.formats);
    const sources = checkSources(scanned, resolved);

    if (sources.problems.length > 0) {
      return refuse(sources.problems);
    }

    const locales =
      request._tag === "Locale"
        ? [request.locale]
        : config.locales.filter((locale) => locale !== SOURCE_LOCALE);
    const { problems, work } = yield* workOf(config, locales, sources.compiled, resolved);

    if (problems.length > 0) {
      return refuse(problems);
    }

    if (request._tag === "Summary") {
      return {
        _tag: "Listed",
        fields: { locales: Object.fromEntries(work.map(({ locale, items }) => [locale, items.length])) },
      } satisfies TodoReport;
    }

    const items = work[0]?.items ?? [];

    return {
      _tag: "Listed",
      fields: {
        locale: request.locale,
        plural: pluralOf(request.locale),
        items: request.limit === undefined ? items : items.slice(0, request.limit),
        remaining: items.length,
      },
    } satisfies TodoReport;
  },
  /* @__PURE__ */ Effect.catchTag("ProjectIoFailed", (failure) => Effect.die(failure.cause))
);

// The report as text: a count per locale, or the items, then the locale's count.
function textReport(fields: TodoFields): string {
  if ("locales" in fields) {
    return Object.entries(fields.locales)
      .map(([locale, remaining]) => `${locale}: ${remaining} to translate or fix\n`)
      .join("");
  }

  const items = fields.items.map(({ wire, source, context, problems }) => {
    const label =
      context === null
        ? JSON.stringify(source)
        : `${JSON.stringify(source)} (context ${JSON.stringify(context)})`;

    return `${wire} ${label}\n${problems.map(({ code, message }) => `  ${code}: ${message}\n`).join("")}`;
  });
  const shown = fields.items.length < fields.remaining ? `, ${fields.items.length} shown` : "";

  return `${items.join("")}${fields.locale}: ${fields.remaining} to translate or fix${shown}\n`;
}

/**
 * Run `todo` and report it: with `json` only the JSON document on stdout, otherwise the work as text on stdout and a
 * refusal's problems on stderr. Listing work succeeds, however much is left; a refusal fails with `ProblemsFound`.
 *
 * @param configPath - The absolute path of the project's `elmera-intl.json`.
 * @param request - The locale and limit, or a summary.
 * @param json - Whether stdout carries the JSON document.
 * @returns An effect that writes the report and fails with `ProblemsFound` on a refusal.
 */
export const runTodo = /* @__PURE__ */ Effect.fn("elmera-intl.todo.report")(function* (
  configPath: string,
  request: TodoRequest,
  json: boolean
) {
  const reporter = yield* Reporter;
  const report = yield* todoReport(configPath, request);

  if (report._tag === "Refused") {
    // A refusal carries no command fields: a `remaining` of 0 there would read as "done".
    yield* json
      ? reporter.stdout(renderJsonDocument(false, report.problems, {}))
      : printProblems(report.problems);

    return yield* new ProblemsFound({ count: report.problems.length });
  }

  yield* reporter.stdout(json ? renderJsonDocument(true, [], report.fields) : textReport(report.fields));
});
