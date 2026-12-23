// Bytes as UTF-8 text, decoded strictly: the one decoder for every file the tools read as text they write back or
// compile (a catalog, `AGENTS.md`, a patch), and the one problem a catalog that is not UTF-8 is refused with. Strict
// because a lenient decoding turns each byte that is not UTF-8 (a Latin-1 `å`, a Windows-1252 `é`) into U+FFFD, the
// replacement character, which a write then puts in the user's byte's place for good, and a build compiles; a correctly
// encoded U+FFFD (EF BF BD) is UTF-8 like any other character. Only the decoder's own refusal of the bytes reads as not
// UTF-8: any other failure (text past the engine's string length limit) is no fact about the encoding, and is thrown.
// A leaf: the catalog loaders decode with it in their workers, which load no catalog planning.
import { readFileSync } from "node:fs";

import type { Problem } from "./problem";

/**
 * Bytes as UTF-8 text, decoded strictly. A leading byte order mark is kept, as `readFileSync(path, "utf8")` keeps it.
 *
 * @param bytes - The bytes.
 * @returns Their text, or undefined when the decoder refuses them as not UTF-8 (`ERR_ENCODING_INVALID_ENCODED_DATA`).
 * @throws Whatever else decoding throws, such as `ERR_STRING_TOO_LONG` for text longer than the engine's string limit:
 *   a failure that says nothing about the encoding, so it is never reported as bytes that are not UTF-8.
 */
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError && "code" in error && error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      return undefined;
    }

    throw error;
  }
}

const notUtf8 = (file: string): string => `${file} cannot be read: not UTF-8 text`;

/**
 * The problem that a catalog's bytes are not UTF-8 text, as every command and loader that reads a catalog reports it.
 *
 * @param at - The catalog as problems show it, and its locale.
 * @returns A `CatalogUnreadable` problem naming the file.
 */
export function notUtf8Problem(at: { readonly file: string; readonly locale: string }): Problem {
  return {
    code: "CatalogUnreadable",
    message: notUtf8(at.file),
    fix: `save ${at.file} as UTF-8`,
    ...at,
  };
}

/**
 * Read a PO file as text, for a compile that reports a failure as its own outcome.
 *
 * @param path - The file.
 * @returns The text, or why the file cannot be read: bytes that are not UTF-8 apart (`NotUtf8`), which a caller with a
 *   catalog to name reports as `notUtf8Problem`.
 */
export function readPo(
  path: string
):
  | { readonly _tag: "Read"; readonly text: string }
  | { readonly _tag: "NotUtf8"; readonly reason: string }
  | { readonly _tag: "Unreadable"; readonly reason: string } {
  let text: string | undefined;
  try {
    text = decodeUtf8(readFileSync(path));
  } catch (error) {
    return { _tag: "Unreadable", reason: error instanceof Error ? error.message : String(error) };
  }

  return text === undefined ? { _tag: "NotUtf8", reason: notUtf8(path) } : { _tag: "Read", text };
}
