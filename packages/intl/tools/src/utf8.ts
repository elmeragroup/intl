// Bytes as UTF-8 text, decoded strictly: the one decoder for every file the tools read as text they write back or
// compile (a catalog, `AGENTS.md`, a patch), and the one problem a catalog that is not UTF-8 is refused with. Strict
// because a lenient decoding turns each byte that is not UTF-8 (a Latin-1 `å`, a Windows-1252 `é`) into U+FFFD, the
// replacement character, which a write then puts in the user's byte's place for good, and a build compiles; a correctly
// encoded U+FFFD (EF BF BD) is UTF-8 like any other character. A leaf: the catalog loaders decode with it in their
// workers, which load no catalog planning.
import type { Problem } from "./problem";

/**
 * Bytes as UTF-8 text, decoded strictly. A leading byte order mark is kept, as `readFileSync(path, "utf8")` keeps it.
 *
 * @param bytes - The bytes.
 * @returns Their text, or undefined when they are not UTF-8.
 */
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The problem that a catalog's bytes are not UTF-8 text, as every command and loader that reads a catalog reports it.
 *
 * @param at - The catalog as problems show it, and its locale.
 * @returns A `CatalogUnreadable` problem naming the file.
 */
export function notUtf8Problem(at: { readonly file: string; readonly locale: string }): Problem {
  return {
    code: "CatalogUnreadable",
    message: `${at.file} cannot be read: not UTF-8 text`,
    fix: `save ${at.file} as UTF-8`,
    ...at,
  };
}
