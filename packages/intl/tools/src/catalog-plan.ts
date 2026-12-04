// What `extract` would write, decided from what it read: each locale's PO, as read, merged with the scanned messages.
// Pure: the reads and the writes are `catalog-sync.ts`'s, so this decides the same way whatever the file system is.
import { SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";
import { SERIALIZER_VERSION } from "@elmeragroup/intl/internal/message";

import type { PoFile, UnusedEntries } from "./po";
import { formatPo, mergeEntries, parsePo, SERIALIZER_HEADER } from "./po";
import type { Problem } from "./problem";
import type { ProjectMessage } from "./project";
import { notUtf8Problem } from "./utf8";

/** The fix every catalog drifted from its sources names. */
export const RUN_EXTRACT = "run `elmera-intl extract`";

/**
 * Whether a configured locale's catalog is the source catalog: `en`, whose text is the msgids. The compiler renders it
 * from them and ignores its msgstrs, so nothing translates into it: the to-do list counts no work for it, `apply`
 * refuses it, and `check` judges no translation in it, only its integrity and its sync with the sources.
 *
 * @param locale - The locale, as configured or given.
 * @returns Whether it is the source locale.
 */
export function isSourceLocale(locale: string): boolean {
  return locale === SOURCE_LOCALE;
}

/**
 * A catalog's content as read: its bytes, and its text decoded strictly (`decodeUtf8`). A guarded write compares the
 * bytes, which a save since the read may have changed into anything.
 */
export type CatalogContent = {
  /** The file's bytes, exactly as read. */
  readonly bytes: Uint8Array;
  /**
   * Its text, a byte order mark kept; undefined when the bytes are not UTF-8, a catalog every command refuses
   * (`notUtf8Problem`, utf8.ts) rather than read each bad byte as U+FFFD and write that over it.
   */
  readonly text: string | undefined;
};

/** A catalog's content once parsed: its bytes, and their text, which is UTF-8 (`parseCatalog` refused any other). */
export type CatalogSnapshot = {
  /** The file's bytes, exactly as read. */
  readonly bytes: Uint8Array;
  /** Its text, a byte order mark kept. */
  readonly text: string;
};

/** One locale's PO as read, before parsing: it may be absent, or its bytes not UTF-8 (`parseCatalog` decides). */
export type CatalogRead = {
  readonly locale: string;
  /** The PO's absolute path, as configured. */
  readonly path: string;
  /** The path as problems show it: relative to the project root. */
  readonly shown: string;
  /** The PO's content; undefined when it does not exist. */
  readonly content: CatalogContent | undefined;
  /** When the PO does not exist, the directory that does not either that its path climbs out of (`..`), as shown. */
  readonly climbsOutOf: string | undefined;
};

/**
 * The problem with an entry a catalog holds a second time (the same msgid and msgctxt), as `check` and the `todo`/`apply`
 * preflight report it: `extract` keeps only the last of them, and the compiler rejects the catalog.
 *
 * @param key - The message's key.
 * @param at - The catalog as problems show it, and its locale.
 * @returns A `CatalogDuplicateEntry` problem.
 */
export function duplicateEntryProblem(
  key: string,
  at: { readonly file: string; readonly locale: string }
): Problem {
  return {
    code: "CatalogDuplicateEntry",
    message: "the catalog holds this message more than once",
    fix: `delete all but one of its entries in ${at.file}, keeping the msgstr you want`,
    ...at,
    key,
  };
}

/**
 * The problem that a configured catalog does not exist, as `check` and the `todo`/`apply` preflight report it.
 *
 * @param at - The catalog as problems show it, and its locale.
 * @returns A `CatalogMissing` problem.
 */
export function catalogMissingProblem(at: { readonly file: string; readonly locale: string }): Problem {
  return { code: "CatalogMissing", message: `${at.file} does not exist`, fix: RUN_EXTRACT, ...at };
}

/**
 * The problem that a catalog lacks a message a source declares, as `check` and the to-do list report it.
 *
 * @param key - The message's key.
 * @param at - The catalog as problems show it, and its locale.
 * @returns A `CatalogOutOfSync` problem.
 */
export function missingMessageProblem(
  key: string,
  at: { readonly file: string; readonly locale: string }
): Problem {
  return {
    code: "CatalogOutOfSync",
    message: "message missing from the catalog",
    fix: RUN_EXTRACT,
    ...at,
    key,
  };
}

/** A catalog file with the exact text written to it. */
export type WrittenCatalog = { readonly locale: string; readonly path: string; readonly text: string };

/** What a Catalog sync read and would write. */
export type CatalogPlan = {
  readonly problems: ReadonlyArray<Problem>;
  readonly messages: number;
  /**
   * Each distinct catalog path's content as read once (undefined: absent), by the exact path read and written (never
   * resolved: `<link>/..` leads where the kernel says, not where the string does): the snapshot the outputs to that
   * path were merged from.
   */
  readonly read: ReadonlyMap<string, CatalogSnapshot | undefined>;
  /**
   * In the config's order of locales, each at its configured path. A plan with problems has none, so it writes
   * nothing.
   */
  readonly outputs: ReadonlyArray<WrittenCatalog>;
};

/** A PO as parsed: its entries and its content (both undefined when it does not exist), or the problem that it cannot be read. */
export type ParsedCatalog =
  | { readonly _tag: "Read"; readonly file: undefined; readonly content: undefined }
  | { readonly _tag: "Read"; readonly file: PoFile; readonly content: CatalogSnapshot }
  | { readonly _tag: "Problem"; readonly problem: Problem };

/**
 * Parse a PO as read: the planning parse every command shares (`extract`, the watch's sync, `check`'s rules, the
 * `todo`/`apply` preflight), which refuses a catalog whose bytes are not UTF-8 before anything is planned or written
 * from it. `check` also refuses one at its compile rereads (commands.ts).
 *
 * @param catalog - The PO's content and where it is.
 * @returns Its entries, or a `CatalogUnreadable` (not UTF-8, or not a PO this package reads) or `CatalogClimbsMissing`
 *   problem naming the PO.
 */
export function parseCatalog(catalog: CatalogRead): ParsedCatalog {
  if (catalog.content === undefined) {
    return catalog.climbsOutOf === undefined
      ? { _tag: "Read", file: undefined, content: undefined }
      : { _tag: "Problem", problem: climbsMissing(catalog.climbsOutOf, catalog) };
  }

  const { bytes, text } = catalog.content;

  if (text === undefined) {
    return { _tag: "Problem", problem: notUtf8Problem({ file: catalog.shown, locale: catalog.locale }) };
  }

  const parsed = parsePo(text);

  if (parsed._tag === "PoParseError") {
    return {
      _tag: "Problem",
      problem: {
        code: "CatalogUnreadable",
        message: parsed.reason,
        fix: "keep the PO to msgctxt/msgid/msgstr with #. #: #, comments: translator comments (# ), #| and msgid_plural are not read",
        file: catalog.shown,
        locale: catalog.locale,
      },
    };
  }

  return { _tag: "Read", file: parsed.file, content: { bytes, text } };
}

/**
 * The problem that a catalog's path climbs with `..` out of a directory that does not exist (#29): the write would
 * create it, and the path then reach a file the read never saw. Refused wherever the `..` would lead: telling is the
 * guess #14 forbids, and a refusal costs a `mkdir`.
 *
 * @param missing - The directory, as problems show it.
 * @param at - The catalog.
 * @returns A `CatalogClimbsMissing` problem naming both fixes.
 */
function climbsMissing(missing: string, at: CatalogRead): Problem {
  return {
    code: "CatalogClimbsMissing",
    message: `the catalogs pattern climbs out of ${missing}, which does not exist, so what the path reaches would change once the write created it`,
    // A running watch matches no event to the directory: it is neither a source nor a configured catalog path.
    fix: `create ${missing} (or, when it is a link, its target), or write "catalogs" without the ".."; a running watch syncs again on the next change to a source`,
    file: at.shown,
    locale: at.locale,
  };
}

/** A locale's catalog, as a problem names it. */
export type CatalogAt = { readonly locale: string; readonly shown: string };

/**
 * The problem that two locales' catalogs are one file (#120), through a symbolic or a hard link: each locale's write
 * would replace the other's, and the build would compile one file for two locales. Refused before any write, and at a
 * write that finds a link an earlier write made reachable.
 *
 * @param at - The locale the problem is reported for: the later one, or the one being written.
 * @param other - The locale whose catalog is the same file.
 * @returns A `CatalogShared` problem naming both locales and both paths.
 */
export function catalogShared(at: CatalogAt, other: CatalogAt): Problem {
  return {
    code: "CatalogShared",
    message: `${at.locale}'s catalog is the same file as ${other.locale}'s (${other.shown}), so each locale's write would replace the other's`,
    fix: "give each locale a PO of its own",
    file: at.shown,
    locale: at.locale,
  };
}

/**
 * The problem that a catalog is keyed by another serializer: rewriting it would drop every translation whose key
 * changed.
 *
 * @param version - The serializer the catalog names.
 * @param at - The catalog and its locale.
 * @returns A `SerializerMismatch` problem naming the manual re-key.
 */
export function serializerMismatch(
  version: string,
  at: { readonly file: string; readonly locale: string }
): Problem {
  return {
    code: "SerializerMismatch",
    message: `catalog keyed by serializer ${version}, this package serializes as ${SERIALIZER_VERSION}; extract refuses to rewrite it`,
    fix: `move each msgstr to its re-keyed msgid by hand, set ${SERIALIZER_HEADER} to ${SERIALIZER_VERSION} in ${at.file}, then ${RUN_EXTRACT}`,
    ...at,
  };
}

/**
 * The problem with a catalog's serializer header, as `check` and the `todo`/`apply` preflight read it: a catalog with
 * no header, or one keyed by another serializer.
 *
 * @param file - The parsed PO.
 * @param at - The catalog as problems show it, and its locale.
 * @returns A `SerializerMismatch` problem, or undefined when the header names this package's serializer.
 */
export function serializerHeaderProblem(
  file: PoFile,
  at: { readonly file: string; readonly locale: string }
): Problem | undefined {
  const version = file.meta[SERIALIZER_HEADER];

  if (version === SERIALIZER_VERSION) {
    return undefined;
  }

  return version === undefined
    ? {
        code: "SerializerMismatch",
        message: `catalog has no ${SERIALIZER_HEADER} header`,
        fix: RUN_EXTRACT,
        ...at,
      }
    : serializerMismatch(version, at);
}

/**
 * Merge the scanned messages into each locale's PO: every catalog `extract` would write. A plan with problems writes
 * nothing.
 *
 * @param catalogs - Each locale's PO as read, in the config's order: one snapshot per distinct path.
 * @param messages - The messages the sources declare.
 * @param unused - What happens to entries no message matches.
 * @returns The problems (a PO that cannot be read or is keyed by another serializer), the message count, the POs
 *   read and the outputs.
 */
export function mergeCatalogs(
  catalogs: ReadonlyArray<CatalogRead>,
  messages: ReadonlyArray<ProjectMessage>,
  unused: UnusedEntries
): CatalogPlan {
  const read = new Map<string, CatalogSnapshot | undefined>();
  const outputs: Array<WrittenCatalog> = [];
  const problems: Array<Problem> = [];
  for (const catalog of catalogs) {
    const existing = parseCatalog(catalog);

    if (existing._tag === "Problem") {
      problems.push(existing.problem);
      continue;
    }

    read.set(catalog.path, existing.content);
    const version = existing.file?.meta[SERIALIZER_HEADER];

    if (version !== undefined && version !== SERIALIZER_VERSION) {
      problems.push(serializerMismatch(version, { file: catalog.shown, locale: catalog.locale }));
      continue;
    }

    const entries = mergeEntries(existing.file?.entries ?? [], messages, unused);
    outputs.push({ locale: catalog.locale, path: catalog.path, text: formatPo(catalog.locale, entries) });
  }

  return { problems, messages: messages.length, read, outputs: problems.length > 0 ? [] : outputs };
}
