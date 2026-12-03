// The catalog preflight the to-do list and `apply` share: the one catalog a command works on, read and proven fit to
// hand out work from and write to, so the to-do list never hands out work `apply` would refuse. `apply` scans no
// source, so nothing here reads one; the to-do list's own precondition on the sources is its own. (The rule against
// to-do markers in comments reads the command's name as one, so comments spell it "to-do".)
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import { relative } from "node:path";

import { SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";
import type { Formats } from "@elmeragroup/intl/internal/icu";
import { hashKey, keyOf } from "@elmeragroup/intl/internal/message";

import type { ProjectIoFailed } from "./catalog-files";
import { CatalogFiles, decodeUtf8, ioFailureReason, readCatalog } from "./catalog-files";
import type { CatalogText } from "./catalog-plan";
import {
  catalogShared,
  duplicateEntryProblem,
  isSourceLocale,
  parseCatalog,
  RUN_EXTRACT,
  serializerHeaderProblem,
} from "./catalog-plan";
import type { PoEntry } from "./po";
import type { Problem } from "./problem";
import type { CatalogIdentity } from "./project-catalogs";
import { catalogPath, sameCatalog } from "./project-catalogs";
import type { ProjectConfig } from "./project-config";
import { CONFIG_FILE } from "./project-config";
import { readConfig } from "./project-config-read";
import { ProjectFormats } from "./project-formats-service";

/** A catalog the preflight passed: its entries in file order, each keyed once and by a wire key of its own. */
export type PreflightedCatalog = {
  readonly _tag: "Ready";
  /** The catalog as read. */
  readonly catalog: CatalogText;
  /** Its entries in the file's order, each with its key (`keyOf(source, context)`). */
  readonly entries: ReadonlyArray<{ readonly key: string; readonly entry: PoEntry }>;
};

/** What the preflight found: the catalog, or the problems that refuse it. */
export type Preflight =
  | PreflightedCatalog
  | { readonly _tag: "Refused"; readonly problems: ReadonlyArray<Problem> };

const refused = (problems: ReadonlyArray<Problem>): Preflight => ({ _tag: "Refused", problems });

/**
 * Whether `locale` is one a command may work on: exactly a configured locale (as `elmera-intl.json` spells it, so the
 * catalog it names is the one `extract` writes), and never the source locale, whose catalog is the msgids.
 *
 * @param config - The project config.
 * @param locale - The locale as given.
 * @returns A `LocaleNotTranslatable` problem, or undefined when the locale is translatable.
 */
export function untranslatableLocale(config: ProjectConfig, locale: string): Problem | undefined {
  if (isSourceLocale(locale)) {
    return {
      code: "LocaleNotTranslatable",
      message: `${SOURCE_LOCALE} is the source locale: its text is the msgids, written in code`,
      fix: `pass a locale to translate into: ${config.locales.filter((each) => !isSourceLocale(each)).join(", ") || `add one to "locales" in ${CONFIG_FILE}`}`,
      locale,
    };
  }

  if (config.locales.includes(locale)) {
    return undefined;
  }

  return {
    code: "LocaleNotTranslatable",
    message: `${JSON.stringify(locale)} is not a configured locale (the locales are ${config.locales.join(", ")})`,
    fix: `pass a locale exactly as "locales" in ${CONFIG_FILE} spells it, or add it there and run \`elmera-intl extract\``,
    locale,
  };
}

/** A project as `todo` and `apply` load it before any catalog: its config and the app's formats, or what refuses it. */
export type LoadedProject =
  | { readonly _tag: "Refused"; readonly problems: ReadonlyArray<Problem> }
  | { readonly _tag: "Loaded"; readonly config: ProjectConfig; readonly formats: Formats | undefined };

/**
 * The prelude `todo` and `apply` share, refused at the first step that fails, in this order: the config at
 * `configPath` loads, the locale the run names (if any) is translatable (`untranslatableLocale`, before the formats
 * and any scan, so a mistyped locale costs neither), and the app's formats module loads.
 *
 * @param configPath - The absolute path of the project's `elmera-intl.json`.
 * @param locale - The locale the run names, as given; undefined for a run over every configured locale.
 * @returns The config and the formats, or the problem that refuses the run.
 */
export const loadProject = /* @__PURE__ */ Effect.fnUntraced(function* (
  configPath: string,
  locale: string | undefined
) {
  const loaded = yield* readConfig(configPath);

  if (loaded._tag === "ConfigInvalid") {
    return { _tag: "Refused", problems: [loaded.problem] } satisfies LoadedProject;
  }

  const { config } = loaded;
  const untranslatable = locale === undefined ? undefined : untranslatableLocale(config, locale);

  if (untranslatable !== undefined) {
    return { _tag: "Refused", problems: [untranslatable] } satisfies LoadedProject;
  }

  const formats = yield* ProjectFormats.use((loader) => loader.load(config));

  return formats._tag === "ConfigInvalid"
    ? ({ _tag: "Refused", problems: [formats.problem] } satisfies LoadedProject)
    : ({ _tag: "Loaded", config, formats: formats.formats } satisfies LoadedProject);
});

/**
 * The problems with a parsed catalog's entries: an entry held twice (`extract` would keep only the last of them, and the
 * compiler rejects the catalog), and two entries sharing a wire key (the compiled catalog would render one's text for
 * the other).
 *
 * @param entries - The catalog's entries in file order.
 * @param at - The catalog as problems show it, and its locale.
 * @returns A `CatalogDuplicateEntry` problem per repeated entry and a `KeyCollision` problem per colliding one, in file
 *   order; none when every entry is keyed once and by a wire key of its own.
 */
export function entryProblems(
  entries: ReadonlyArray<PoEntry>,
  at: { readonly file: string; readonly locale: string }
): ReadonlyArray<Problem> {
  const keys = new Set<string>();
  const owners = new Map<string, string>();

  return entries.flatMap((entry): ReadonlyArray<Problem> => {
    const key = keyOf(entry.source, entry.context);

    if (keys.has(key)) {
      return [duplicateEntryProblem(key, at)];
    }

    keys.add(key);
    const wire = hashKey(key);
    const owner = owners.get(wire);

    if (owner === undefined) {
      owners.set(wire, key);

      return [];
    }

    return [
      {
        code: "KeyCollision",
        message: `wire key ${wire} is also ${JSON.stringify(owner)}'s, in the catalog`,
        fix: `give one of the two messages a context (or reword it) in the source, then ${RUN_EXTRACT}, which also drops an entry no source uses`,
        ...at,
        key,
      },
    ];
  });
}

/** Each configured locale's catalog, as problems show it, and the file its path names now (`CatalogFiles.identity`). */
export type CatalogIdentities = ReadonlyArray<{
  readonly locale: string;
  readonly shown: string;
  readonly identity: CatalogIdentity | undefined;
}>;

/**
 * Which file each configured locale's catalog path names now, one lookup per locale: what the preflight compares to
 * refuse a catalog another locale shares. A run that preflights several locales looks them up once for all of them.
 *
 * @param config - The project config.
 * @returns Each locale's catalog and its identity, in the config's order.
 */
export const catalogIdentities = /* @__PURE__ */ Effect.fnUntraced(function* (config: ProjectConfig) {
  const files = yield* CatalogFiles;
  const catalogs: Array<CatalogIdentities[number]> = [];
  for (const locale of config.locales) {
    const path = catalogPath(config, locale);
    catalogs.push({ locale, shown: relative(config.root, path), identity: yield* files.identity(path) });
  }

  return catalogs satisfies CatalogIdentities;
});

// Whether the locale's catalog is the same file as another configured locale's (`sameCatalog`), either way round:
// `sharedCatalogProblems` names only the later locale of a pair, and the preflight runs for one locale, earlier or later.
function sharedWith(catalogs: CatalogIdentities, locale: string): ReadonlyArray<Problem> {
  const own = catalogs.find((catalog) => catalog.locale === locale);

  return own === undefined
    ? []
    : catalogs
        .filter((other) => other.locale !== locale && sameCatalog(own.identity, other.identity))
        .map((other) => catalogShared(own, other));
}

// The read failures of a configured catalog the preflight classifies, as Node codes them: a directory at the catalog's
// path, a file the user cannot read. Each is the project's state, not a crash: the agent is told to fix the path.
const UNREADABLE_CODES: ReadonlySet<unknown> = new Set(["EISDIR", "EACCES"]);

// Why the catalog could not be read, when its read failed in a way the preflight classifies; undefined otherwise.
function unreadableReason(failure: ProjectIoFailed): string | undefined {
  const { cause } = failure;

  return Predicate.hasProperty(cause, "code") && UNREADABLE_CODES.has(cause.code)
    ? ioFailureReason(failure)
    : undefined;
}

// The locale's catalog as read, or the problem when its read failed in a way the preflight classifies, or its bytes
// are not UTF-8: read leniently, each bad byte would be U+FFFD, and a write of that text (`apply`'s, after a save in
// another encoding landed) would replace the user's bytes for good.
const readPreflighted = /* @__PURE__ */ Effect.fnUntraced(function* (config: ProjectConfig, locale: string) {
  const read = yield* Effect.result(readCatalog(config, locale));
  const shown = relative(config.root, catalogPath(config, locale));
  const unreadable = (message: string, fix: string) =>
    ({
      _tag: "Unreadable",
      problem: { code: "CatalogUnreadable", message, fix, file: shown, locale } satisfies Problem,
    }) as const;

  if (Result.isSuccess(read)) {
    const { content } = read.success;

    return content !== undefined && decodeUtf8(content.bytes) === undefined
      ? unreadable(`${shown} cannot be read: not UTF-8 text`, `save ${shown} as UTF-8`)
      : ({ _tag: "Read", catalog: read.success } as const);
  }

  const reason = unreadableReason(read.failure);

  if (reason === undefined) {
    return yield* read.failure;
  }

  return unreadable(
    `${shown} cannot be read: ${reason}`,
    `put the locale's PO file at ${shown}, readable by you (run \`elmera-intl extract\` once nothing else is there)`
  );
});

/**
 * The catalog preflight `todo` and `apply` share, for one locale: it is exactly a configured locale and not `en`, its
 * PO is a file no other configured locale's path reaches (`CatalogShared`, judged on `identities`), and it exists, can
 * be read (a directory at its path, a file the user cannot read, or bytes that are not UTF-8 are `CatalogUnreadable`),
 * parses, carries this package's serializer header, and holds each entry once, under a wire key of its own. Reads the
 * one catalog; writes nothing.
 *
 * @param config - The project config.
 * @param locale - The locale as given.
 * @param identities - Every configured catalog's identity (`catalogIdentities`), looked up for this run.
 * @returns The catalog and its entries, or every problem that refuses it; fails with `ProjectIoFailed` on I/O the
 *   commands do not classify.
 */
export const preflightCatalogWith = /* @__PURE__ */ Effect.fn("elmera-intl.preflight")(function* (
  config: ProjectConfig,
  locale: string,
  identities: CatalogIdentities
) {
  const untranslatable = untranslatableLocale(config, locale);

  if (untranslatable !== undefined) {
    return refused([untranslatable]);
  }

  const shared = sharedWith(identities, locale);

  if (shared.length > 0) {
    return refused(shared);
  }

  const preflighted = yield* readPreflighted(config, locale);

  if (preflighted._tag === "Unreadable") {
    return refused([preflighted.problem]);
  }

  const { catalog } = preflighted;
  const read = parseCatalog(catalog);

  if (read._tag === "Problem") {
    return refused([read.problem]);
  }

  const at = { file: catalog.shown, locale };

  if (read.file === undefined) {
    return refused([
      { code: "CatalogMissing", message: `${catalog.shown} does not exist`, fix: RUN_EXTRACT, ...at },
    ]);
  }

  const header = serializerHeaderProblem(read.file, at);
  const problems = [...(header === undefined ? [] : [header]), ...entryProblems(read.file.entries, at)];

  if (problems.length > 0) {
    return refused(problems);
  }

  return {
    _tag: "Ready",
    catalog,
    entries: read.file.entries.map((entry) => ({ key: keyOf(entry.source, entry.context), entry })),
  } satisfies Preflight;
});

/**
 * `preflightCatalogWith` for one locale, on the identities as they are now: a run that preflights one catalog, or
 * preflights it again (`apply`'s retry), looks every catalog up afresh.
 *
 * @param config - The project config.
 * @param locale - The locale as given.
 * @returns As `preflightCatalogWith`.
 */
export const preflightCatalog = /* @__PURE__ */ Effect.fnUntraced(function* (
  config: ProjectConfig,
  locale: string
) {
  return yield* preflightCatalogWith(config, locale, yield* catalogIdentities(config));
});
