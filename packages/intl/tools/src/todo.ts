// The `elmera-intl` to-do list: the translation work a coding agent picks up. Read-only. Without a locale it counts each
// configured locale's work; with one it lists that locale's entries to translate or repair, each with what the agent
// needs to write it (the source, its tags, its sites in code, the problems to fix, the `basis` `apply` checks a value
// against). The CLI (cli-run.ts) is its only caller: the hosts never run it, so neither their graphs nor `check` load it.
import * as Effect from "effect/Effect";

import { resolveFormats } from "@elmeragroup/intl/internal/icu";
import type { ResolvedFormats } from "@elmeragroup/intl/internal/icu";
import { hashKey } from "@elmeragroup/intl/internal/message";

import type { CompiledSource, JudgeAt } from "./catalog-check";
import { checkSources, isLeftToParent, judgeTranslation } from "./catalog-check";
import type { CatalogIdentities } from "./catalog-files";
import { catalogIdentities } from "./catalog-files";
import { missingMessageProblem } from "./catalog-plan";
import type { PreflightedCatalog } from "./catalog-preflight";
import { loadProject, preflightCatalogWith } from "./catalog-preflight";
import { dieOnUnclassifiedIo, refuseCommand } from "./command-run";
import { entryBasis } from "./entry-basis";
import type { JsonFields } from "./json-report";
import { jsonProblem, renderJsonDocument } from "./json-report";
import { pluralCategories } from "./plural-categories";
import type { PoEntry } from "./po";
import type { Problem } from "./problem";
import type { MessageSite } from "./project";
import { scanProject } from "./project";
import { isSourceLocale } from "./project-catalogs";
import type { ProjectConfig } from "./project-config";
import { CONFIG_FILE } from "./project-config";
import { Reporter } from "./reporter";

/**
 * What `todo` is asked: one locale's work (at most `limit` items of it), what one locale leaves to the locale it
 * inherits from (no work: a brand may word any of it differently), or every locale's count.
 */
export type TodoRequest =
  | { readonly _tag: "Summary" }
  | { readonly _tag: "Locale"; readonly locale: string; readonly limit: number | undefined }
  | { readonly _tag: "Inherited"; readonly locale: string };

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
  /** What the locale it inherits from holds for it, empty when that has none; only in a list of inherited entries. */
  readonly inherited?: string | undefined;
  /** The entry's `entryBasis`: its source identity and translation state, which every patch value echoes. */
  readonly basis: string;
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
      /** The locale it inherits from, when `items` are the entries it leaves to that one instead of its work. */
      readonly inherits?: string | undefined;
      readonly plural: PluralCategories;
      /** The first `limit` of the locale's work, or every entry it leaves to `inherits`, in the catalog's order. */
      readonly items: ReadonlyArray<TodoItem>;
      /** Every entry a source uses that is empty or fails `judgeTranslation`: the work left, whatever `limit` shows. */
      readonly remaining: number;
    };

/** What a `todo` run found: the work, or the problems that refuse it. */
export type TodoReport =
  | { readonly _tag: "Refused"; readonly problems: ReadonlyArray<Problem> }
  | { readonly _tag: "Listed"; readonly fields: TodoFields };

/** One locale's work: the items it shows and how many there are, or the source messages its catalog lacks. */
type LocaleWork =
  | { readonly _tag: "Work"; readonly items: ReadonlyArray<TodoItem>; readonly remaining: number }
  | { readonly _tag: "OutOfSync"; readonly problems: ReadonlyArray<Problem> };

/**
 * Which of a locale's items a run shows: none (a summary counts its work), its work up to a limit (none: all of it), or
 * the entries it leaves to its parent, each with the parent's text by key.
 */
type Shown =
  | { readonly _tag: "Count" }
  | { readonly _tag: "List"; readonly limit: number | undefined }
  | { readonly _tag: "Inherited"; readonly texts: ReadonlyMap<string, string> };

// Whether an entry a source uses, and the locale does not leave to its parent, is work, the one judgment the count and
// the list share: an empty entry is (with no problem to show), a translation that fails `judgeTranslation` is (with its
// problems), a passing one is not.
function workProblems(
  entry: PoEntry,
  key: string,
  source: CompiledSource,
  at: JudgeAt
): ReadonlyArray<Problem> | undefined {
  if (entry.translation === "") {
    return [];
  }

  const { problems } = judgeTranslation(entry, key, source.slots, at);

  return problems.length === 0 ? undefined : problems;
}

// A `CatalogOutOfSync` problem (fixed by `extract`) for each source message a catalog lacks.
function missingMessages(
  { catalog, entries }: PreflightedCatalog,
  sources: ReadonlyArray<CompiledSource>
): ReadonlyArray<Problem> {
  const at = { file: catalog.shown, locale: catalog.locale };
  const present = new Set(entries.map(({ key }) => key));

  return sources.flatMap(({ message }) =>
    present.has(message.key) ? [] : [missingMessageProblem(message.key, at)]
  );
}

/**
 * A locale's work, decided from its preflighted catalog and the compiled sources: every source message must be in the
 * catalog (else `CatalogOutOfSync`, fixed by `extract`); an entry no source uses is no work, as `check` reports it
 * instead; each other entry that is empty (and not left to the locale's parent) or fails `judgeTranslation` is work, in
 * the catalog's order. Every entry is judged for the count, but only the items `shown` asks for are built: some of the
 * work, or the entries left to the parent, which the count leaves out as ever.
 *
 * @param ready - The locale's catalog, as the preflight passed it.
 * @param sources - The compiled sources, from `checkSources`.
 * @param formats - The app's named styles, resolved.
 * @param inherits - The config's `inherits`.
 * @param shown - Which items to build.
 * @returns The items shown and the count of all, or a `CatalogOutOfSync` problem per source message the catalog lacks.
 */
function localeWork(
  ready: PreflightedCatalog,
  sources: ReadonlyArray<CompiledSource>,
  formats: ResolvedFormats,
  inherits: ProjectConfig["inherits"],
  shown: Shown
): LocaleWork {
  const { catalog } = ready;
  const at = { file: catalog.shown, locale: catalog.locale };
  const missing = missingMessages(ready, sources);

  if (missing.length > 0) {
    return { _tag: "OutOfSync", problems: missing };
  }

  const limit = shown._tag === "List" ? (shown.limit ?? Number.POSITIVE_INFINITY) : 0;
  const byKey = new Map(sources.map((source) => [source.message.key, source] as const));
  const items: Array<TodoItem> = [];
  let remaining = 0;
  for (const { key, entry } of ready.entries) {
    const source = byKey.get(key);

    if (source === undefined) {
      continue;
    }

    const item = (problems: ReadonlyArray<Problem>): TodoItem => ({
      wire: hashKey(key),
      source: entry.source,
      context: entry.context ?? null,
      translation: entry.translation,
      basis: entryBasis(entry),
      problems,
      tags: source.message.comments,
      sites: source.message.sites ?? [],
    });

    if (isLeftToParent(entry, at.locale, inherits)) {
      if (shown._tag === "Inherited") {
        items.push({ ...item([]), inherited: shown.texts.get(key) ?? "" });
      }

      continue;
    }

    const problems = workProblems(entry, key, source, { ...at, formats });

    if (problems === undefined) {
      continue;
    }

    remaining += 1;

    if (items.length < limit) {
      items.push(item(problems));
    }
  }

  return { _tag: "Work", items, remaining };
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
  identities: CatalogIdentities,
  sources: ReadonlyArray<CompiledSource>,
  formats: ResolvedFormats,
  shown: Shown
) {
  const problems: Array<Problem> = [];
  const work: Array<{
    readonly locale: string;
    readonly items: ReadonlyArray<TodoItem>;
    readonly remaining: number;
  }> = [];
  for (const locale of locales) {
    const ready = yield* preflightCatalogWith(config, locale, identities);

    if (ready._tag === "Refused") {
      problems.push(...ready.problems);
      continue;
    }

    const found = localeWork(ready, sources, formats, config.inherits, shown);

    if (found._tag === "OutOfSync") {
      problems.push(...found.problems);
    } else {
      work.push({ locale, items: found.items, remaining: found.remaining });
    }
  }

  return { problems, work };
});

// `--inherited` for a locale that inherits from none, refused as a locale the run cannot work on is.
function inheritsFromNone(locale: string): Problem {
  return {
    code: "LocaleNotTranslatable",
    message: `${locale} inherits from no locale, so it leaves no entry to one`,
    fix: `pass a locale "inherits" in ${CONFIG_FILE} names, or leave out --inherited to list ${locale}'s work`,
    locale,
  };
}

/**
 * `todo` on the project whose config is at `configPath`: refused on a config or formats module that does not load, a
 * scan that fails, any problem with the sources (`checkSources`: a source that does not compile, two keys sharing a
 * wire key, an include pattern that matches nothing), or, for each locale it covers, a failed catalog preflight or a
 * catalog missing a source message. A summary covers every configured locale but `en`, and is refused when any is. A
 * list of inherited entries is refused for a locale that inherits from none, and when the catalog it inherits from
 * fails its preflight or lacks a source message.
 *
 * @param configPath - The absolute path of the project's `elmera-intl.json`.
 * @param request - The locale and limit, the locale whose inherited entries to list, or a summary.
 * @returns The work, or every problem that refuses it; I/O the commands do not classify is a defect, as for `check`.
 */
export const todoReport = /* @__PURE__ */ Effect.fn("elmera-intl.todo")(function* (
  configPath: string,
  request: TodoRequest
) {
  // The locale's own refusal before any scan (the preflight repeats it): a mistyped locale costs no project scan.
  const loaded = yield* loadProject(configPath, request._tag === "Summary" ? undefined : request.locale);

  if (loaded._tag === "Refused") {
    return refuse(loaded.problems);
  }

  const { config, formats } = loaded;
  const parent = request._tag === "Inherited" ? config.inherits.get(request.locale) : undefined;

  if (request._tag === "Inherited" && parent === undefined) {
    return refuse([inheritsFromNone(request.locale)]);
  }

  // Sites only for a locale's items: a summary lists none.
  const scanned = yield* scanProject(config, { sites: request._tag !== "Summary" });

  if (scanned._tag === "Failed") {
    return refuse(scanned.problems);
  }

  const resolved = resolveFormats(formats);
  const sources = checkSources(scanned, resolved);

  if (sources.problems.length > 0) {
    return refuse(sources.problems);
  }

  // Every configured catalog's identity, looked up once for the run, not once per locale preflighted.
  const identities = yield* catalogIdentities(config);
  let shown: Shown = request._tag === "Locale" ? { _tag: "List", limit: request.limit } : { _tag: "Count" };

  if (parent !== undefined) {
    const inherited = yield* preflightCatalogWith(config, parent, identities);

    if (inherited._tag === "Refused") {
      return refuse(inherited.problems);
    }

    const missing = missingMessages(inherited, sources.compiled);

    if (missing.length > 0) {
      return refuse(missing);
    }

    shown = {
      _tag: "Inherited",
      texts: new Map(inherited.entries.map(({ key, entry }) => [key, entry.translation])),
    };
  }

  const locales =
    request._tag === "Summary"
      ? config.locales.filter((locale) => !isSourceLocale(locale))
      : [request.locale];
  const { problems, work } = yield* workOf(config, locales, identities, sources.compiled, resolved, shown);

  if (problems.length > 0) {
    return refuse(problems);
  }

  if (request._tag === "Summary") {
    return {
      _tag: "Listed",
      fields: { locales: Object.fromEntries(work.map(({ locale, remaining }) => [locale, remaining])) },
    } satisfies TodoReport;
  }

  const [listed] = work;

  return {
    _tag: "Listed",
    fields: {
      locale: request.locale,
      inherits: parent,
      plural: pluralOf(request.locale),
      items: listed?.items ?? [],
      remaining: listed?.remaining ?? 0,
    },
  } satisfies TodoReport;
}, dieOnUnclassifiedIo);

// The fields as the JSON document carries them: each item in the plan's order, its problems as every other problem
// (`wire` included, so `wire` has one source). A field added to `TodoItem` fails the type-check here until it is
// listed.
function jsonFields(fields: TodoFields): JsonFields {
  if ("locales" in fields) {
    return fields;
  }

  return {
    ...fields,
    items: fields.items.map(
      ({ wire, source, context, translation, inherited, basis, problems, tags, sites, ...unlisted }) => {
        unlisted satisfies Record<string, never>;

        return {
          wire,
          source,
          context,
          translation,
          inherited,
          basis,
          problems: problems.map((problem) => jsonProblem(problem)),
          tags,
          sites: sites.map(({ file, line, column }) => ({ file, line, column })),
        };
      }
    ),
  };
}

// The report as text: a count per locale, or the items, then the locale's count. An inherited entry is shown with what a
// patch needs, as nothing else prints it.
function textReport(fields: TodoFields): string {
  if ("locales" in fields) {
    return Object.entries(fields.locales)
      .map(([locale, remaining]) => `${locale}: ${remaining} to translate or fix\n`)
      .join("");
  }

  const { inherits } = fields;
  const items = fields.items.map(({ wire, source, context, inherited, basis, problems, tags, sites }) => {
    const label =
      context === null
        ? JSON.stringify(source)
        : `${JSON.stringify(source)} (context ${JSON.stringify(context)})`;

    if (inherits !== undefined) {
      const lines = [
        `${inherits}: ${JSON.stringify(inherited)}`,
        `basis: ${basis}`,
        ...tags.map((tag) => `tag: ${tag}`),
        ...sites.map(({ file, line, column }) => `site: ${file}:${line}:${column}`),
      ];

      return `${wire} ${label}\n${lines.map((line) => `  ${line}\n`).join("")}`;
    }

    return `${wire} ${label}\n${problems.map(({ code, message }) => `  ${code}: ${message}\n`).join("")}`;
  });

  if (inherits !== undefined) {
    return `${items.join("")}${fields.locale}: ${fields.items.length} inherited from ${inherits}, ${fields.remaining} to translate or fix\n`;
  }

  const shown = fields.items.length < fields.remaining ? `, ${fields.items.length} shown` : "";

  return `${items.join("")}${fields.locale}: ${fields.remaining} to translate or fix${shown}\n`;
}

/**
 * Run `todo` and report it: with `json` only the JSON document on stdout, otherwise the work as text on stdout and a
 * refusal's problems on stderr. Listing work succeeds, however much is left; a refusal fails with `ProblemsFound`.
 *
 * @param configPath - The absolute path of the project's `elmera-intl.json`.
 * @param request - As `todoReport` takes it.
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
    return yield* refuseCommand(report.problems, json);
  }

  yield* reporter.stdout(
    json ? renderJsonDocument(true, [], jsonFields(report.fields)) : textReport(report.fields)
  );
});
