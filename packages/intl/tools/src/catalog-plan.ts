// What `extract` would write, decided from what it read: each locale's PO, as read, merged with the scanned messages.
// Pure: the reads and the writes are `catalog-sync.ts`'s, so this decides the same way whatever the file system is.
import { SERIALIZER_VERSION } from "@elmeragroup/intl/internal/message";

import type { PoFile, UnusedEntries } from "./po";
import { formatPo, mergeEntries, parsePo, SERIALIZER_HEADER } from "./po";
import type { Problem } from "./problem";
import type { ProjectMessage } from "./project";
import { decodeUtf8, notUtf8Problem } from "./utf8";

/** The fix every catalog drifted from its sources names. */
export const RUN_EXTRACT = "run `elmera-intl extract`";

/** One locale's PO as read, before parsing: it may be absent, or its bytes not UTF-8 (`parseCatalog` decides). */
export type CatalogRead = {
  readonly locale: string;
  /** The PO's absolute path, as configured. */
  readonly path: string;
  /** The path as problems show it: relative to the project root. */
  readonly shown: string;
  /**
   * The PO's bytes, exactly as read; undefined when it does not exist. Not yet decoded: `parseCatalog` refuses bytes
   * that are not UTF-8 (`notUtf8Problem`, utf8.ts) rather than read each bad byte as U+FFFD and write that over it.
   */
  readonly bytes: Uint8Array | undefined;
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

/** A catalog a sync would write: the exact text for its path, and the bytes the text was merged from. */
export type PlannedCatalog = {
  readonly locale: string;
  /**
   * The PO's absolute path, as configured: the exact path read and written (never resolved: `<link>/..` leads where the
   * kernel says, not where the string does).
   */
  readonly path: string;
  /** The PO's whole text, to write. */
  readonly text: string;
  /** The bytes the path held when read, which the text was merged from; undefined when the PO did not exist. */
  readonly read: Uint8Array | undefined;
};

/** What a Catalog sync read and would write. */
export type CatalogPlan = {
  readonly problems: ReadonlyArray<Problem>;
  readonly messages: number;
  /**
   * In the config's order of locales, each at its configured path, one per distinct path, each with what it was read
   * as. A plan with problems has none, so it writes nothing.
   */
  readonly outputs: ReadonlyArray<PlannedCatalog>;
};

/**
 * A PO as parsed: its entries and the bytes they were parsed from, UTF-8 (both undefined when it does not exist), or
 * the problem that it cannot be read. The bytes are what a guarded write compares the file with: a save since the read
 * may have changed them into anything.
 */
export type ParsedCatalog =
  | { readonly _tag: "Read"; readonly file: undefined; readonly bytes: undefined }
  | { readonly _tag: "Read"; readonly file: PoFile; readonly bytes: Uint8Array }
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
  if (catalog.bytes === undefined) {
    return catalog.climbsOutOf === undefined
      ? { _tag: "Read", file: undefined, bytes: undefined }
      : { _tag: "Problem", problem: climbsMissing(catalog.climbsOutOf, catalog) };
  }

  const { bytes } = catalog;
  const text = decodeUtf8(bytes);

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

  return { _tag: "Read", file: parsed.file, bytes };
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
 * The problem that one-shot `extract` read a catalog as absent and its write found the path changed since (#187): the
 * write's checks returned `Changed`. `extract` planned that catalog from nothing, so writing it could replace a
 * translation the plan never read; the write is refused, and the run stops there. The message states only what was
 * observed; what can cause it is on the problem's page (`docs/problems/CatalogChanged.md`).
 *
 * @param at - The locale written, and its catalog as problems show it.
 * @returns A `CatalogChanged` problem naming the path to check, then the rerun.
 */
export function catalogChangedSinceAbsent(at: CatalogAt): Problem {
  return {
    code: "CatalogChanged",
    message: `${at.locale}'s catalog ${at.shown} was absent when extract read it, and its write found the path changed since, so extract did not write it`,
    fix: `check where the path leads, through any link on it (the file's or a directory's), and correct it if it reaches a file that is not ${at.locale}'s catalog; then ${RUN_EXTRACT} again, which reads what is there now`,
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
 * @returns The problems (a PO that cannot be read or is keyed by another serializer), the message count and the
 *   outputs.
 */
export function mergeCatalogs(
  catalogs: ReadonlyArray<CatalogRead>,
  messages: ReadonlyArray<ProjectMessage>,
  unused: UnusedEntries
): CatalogPlan {
  const outputs: Array<PlannedCatalog> = [];
  const problems: Array<Problem> = [];
  for (const catalog of catalogs) {
    const existing = parseCatalog(catalog);

    if (existing._tag === "Problem") {
      problems.push(existing.problem);
      continue;
    }

    const version = existing.file?.meta[SERIALIZER_HEADER];

    if (version !== undefined && version !== SERIALIZER_VERSION) {
      problems.push(serializerMismatch(version, { file: catalog.shown, locale: catalog.locale }));
      continue;
    }

    const entries = mergeEntries(existing.file?.entries ?? [], messages, unused);
    outputs.push({
      locale: catalog.locale,
      path: catalog.path,
      text: formatPo(catalog.locale, entries),
      read: existing.bytes,
    });
  }

  return { problems, messages: messages.length, outputs: problems.length > 0 ? [] : outputs };
}
