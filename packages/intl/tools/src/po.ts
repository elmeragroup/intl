// PO catalog files: the translator-facing source of truth (msgid = English source, msgctxt = context, `#.` = what a
// positional tag stands for, `#:` = files that use the message, without line numbers so edits do not churn them).
import { keyOf, SERIALIZER_VERSION } from "@elmeragroup/intl/internal/message";

import { keySeparatorFailure } from "./key-separator.ts";
import { readPoDocument, writePoDocument } from "./po-codec.ts";
import type { PoMessage } from "./po-document.ts";

/** One message in a locale's catalog. */
export type PoEntry = {
  /** The English ICU source (msgid). */
  readonly source: string;
  /** The context (msgctxt), if any. */
  readonly context: string | undefined;
  /** The translation (msgstr); empty when untranslated. */
  readonly translation: string;
  /** Files that use the message, relative to the project root. */
  readonly references: ReadonlyArray<string>;
  /** Extracted comments: what each positional tag stands for. */
  readonly comments: ReadonlyArray<string>;
  /** PO flags (`fuzzy`, ...), from every `#,` line; written on one, `fuzzy` first. */
  readonly flags: ReadonlyArray<string>;
};

/** A parsed PO file. */
export type PoFile = {
  /** Header fields, e.g. `X-Elmera-Serializer`. */
  readonly meta: Readonly<Record<string, string>>;
  readonly entries: ReadonlyArray<PoEntry>;
};

/** A PO file that cannot be parsed. */
export type PoParseError = { readonly _tag: "PoParseError"; readonly reason: string };

/** The header field naming the serializer version a catalog was keyed with. */
export const SERIALIZER_HEADER = "X-Elmera-Serializer";

/**
 * Parse PO text.
 *
 * @param text - The file's content.
 * @returns The catalog, or why it is not a PO file this tool reads: one that does not read as PO, or a msgid or msgctxt
 *   holding the catalog key's separator (`keySeparatorFailure`), which no build route may key.
 */
export function parsePo(text: string): { readonly _tag: "Parsed"; readonly file: PoFile } | PoParseError {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- untyped callers (e.g. Buffer passed to compileCatalog) must receive PoParseError
  if (typeof text !== "string") {
    return { _tag: "PoParseError", reason: "Expected string" };
  }

  const decoded = readPoDocument(text);

  if (decoded._tag === "Err") {
    return { _tag: "PoParseError", reason: decoded.reason };
  }

  const { header = {}, messages } = decoded.document;
  for (const { id, context } of messages) {
    const reason =
      keySeparatorFailure(`msgid ${JSON.stringify(id)}`, id) ??
      keySeparatorFailure(`msgctxt ${JSON.stringify(context)}`, context);

    if (reason !== undefined) {
      return { _tag: "PoParseError", reason };
    }
  }

  const entries = messages.map((message): PoEntry => ({
    source: message.id,
    context: message.context === "" ? undefined : message.context,
    translation: message.translation,
    references: message.references.map((reference) => reference.path),
    comments: message.extractedComments,
    flags: message.flags,
  }));

  return { _tag: "Parsed", file: { meta: header, entries } };
}

const FUZZY = "fuzzy";

/**
 * An entry's flags in GNU msgcat's form, as `formatPo` writes them: each once, `fuzzy` first, the rest in code-point
 * order (stable, unlike localeCompare). Two flag lists with one canonical form are one flag set.
 *
 * @param flags - The flags as read, in any order, repeats included.
 * @returns The flag set, canonically ordered.
 */
export function canonicalFlags(flags: ReadonlyArray<string>): Array<string> {
  return [...new Set(flags)].toSorted(
    (a, b) => Number(b === FUZZY) - Number(a === FUZZY) || compareText(a, b)
  );
}

/**
 * Write a locale's catalog. Entries are sorted by source, then context, so output is stable across runs.
 *
 * @param locale - The catalog's locale, written to the `Language` header.
 * @param entries - The entries to write.
 * @returns PO text ending in a newline.
 */
export function formatPo(locale: string, entries: ReadonlyArray<PoEntry>): string {
  const messages = entries.toSorted(compareEntries).map((entry): typeof PoMessage.Type => {
    const message: typeof PoMessage.Type = {
      id: entry.source,
      translation: entry.translation,
      references: entry.references.map((path) => ({ path })),
      extractedComments: entry.comments,
      flags: canonicalFlags(entry.flags),
    };

    return entry.context === undefined ? message : { ...message, context: entry.context };
  });
  const header = {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Transfer-Encoding": "8bit",
    Language: locale,
    [SERIALIZER_HEADER]: SERIALIZER_VERSION,
  };

  return writePoDocument({ header, messages });
}

/** A message the sources declare, as a catalog entry needs it. */
export type SourceMessage = Pick<PoEntry, "source" | "context" | "references" | "comments">;

/**
 * How a merge treats catalog entries no source declares: `extract` drops them so a commit carries a clean catalog;
 * `extract --watch` keeps them, so a file mid-edit or a branch switch never loses a translation.
 */
export type UnusedEntries = "drop" | "keep";

/**
 * Merge the sources' messages into a catalog's entries. Translations and flags are always kept; under `keep`,
 * references only grow and unused entries stay as they are.
 *
 * @param existing - The catalog's current entries.
 * @param messages - The messages the sources declare.
 * @param unused - What happens to entries no message matches.
 * @returns The merged entries, unordered (`formatPo` sorts).
 */
export function mergeEntries(
  existing: ReadonlyArray<PoEntry>,
  messages: ReadonlyArray<SourceMessage>,
  unused: UnusedEntries
): Array<PoEntry> {
  const previous = new Map(existing.map((entry) => [keyOf(entry.source, entry.context), entry]));
  const merged = new Map(
    messages.map((message) => {
      const key = keyOf(message.source, message.context);
      const kept = previous.get(key);
      const references =
        unused === "keep" && kept !== undefined
          ? [...new Set([...kept.references, ...message.references])].toSorted(compareText)
          : message.references;

      return [
        key,
        {
          source: message.source,
          context: message.context,
          translation: kept?.translation ?? "",
          references,
          comments: message.comments,
          flags: kept?.flags ?? [],
        },
      ] as const;
    })
  );

  if (unused === "keep") {
    for (const [key, entry] of previous) {
      if (!merged.has(key)) {
        merged.set(key, entry);
      }
    }
  }

  return [...merged.values()];
}

/**
 * Code-point order: stable across ICU versions, unlike localeCompare.
 *
 * @param a - One string.
 * @param b - The other.
 * @returns Negative when `a` sorts first, positive when `b` does, 0 when equal.
 */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareEntries(a: PoEntry, b: PoEntry): number {
  return compareText(a.source, b.source) || compareText(a.context ?? "", b.context ?? "");
}
