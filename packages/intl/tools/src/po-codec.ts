// The PO text format's reader and writer, with no runtime import: po.ts reads and writes catalogs with them, so
// `./compile` and the loaders load no `effect`. It reads what GNU msgcat
// reads where the tools rely on it (where an entry ends, which entry a comment belongs to, `#,` lines, obsolete entries
// and the whitespace after a keyword), and otherwise what the PO reader and writer it was ported from (NOTICE) do, call
// for call: their quirks are part of the format our catalogs were written in, and test/po-conformance holds both.
import type { PoDocument, PoMessage, PoReference } from "./po-document.ts";

type Document = typeof PoDocument.Type;
type Message = typeof PoMessage.Type;
type Reference = typeof PoReference.Type;

/** The document a PO text holds, or the reason and line where reading stopped. */
export type PoRead =
  | { readonly _tag: "Ok"; readonly document: Document }
  | { readonly _tag: "Err"; readonly reason: string };

type StringResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string };

type Keyword = "msgctxt" | "msgid" | "msgstr";

// A message while its lines are read, its strings under the keywords that set them (`endEntry` names them):
// each is set once its keyword's line is read.
type Draft = {
  -readonly [K in Keyword]?: string;
} & {
  references: Array<Reference>;
  extractedComments: Array<string>;
  flags: Array<string>;
};

const QUOTE = '"';
const KEYWORD = /^msg\w*/u;
// The UTF-16 units the reader tells lines apart by, a test of one per line in place of a string's or pattern's.
const CODE_SPACE = 32;
const CODE_QUOTE = 34;
const CODE_HASH = 35;
const CODE_TILDE = 126;
const CODE_M = 109;

// The unit at `index` of an ASCII-led line, `NaN` past its end.
// oxlint-disable-next-line unicorn/prefer-code-point -- PO's markers are ASCII, one unit each; a code point reads further for none of them
const unitAt = (text: string, index: number): number => text.charCodeAt(index);
// Each character PO escapes, and the letter it escapes to.
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ["\\", "\\"],
  ['"', '"'],
  ["\n", "n"],
  ["\r", "r"],
  ["\t", "t"],
]);
// The letter after a backslash, and the character it stands for: ESCAPES reversed.
const UNESCAPES: ReadonlyMap<string, string> = new Map(
  /* @__PURE__ */ Array.from(ESCAPES, ([char, code]): [string, string] => [code, char])
);
// Any character ESCAPES holds: a string without one is written as it is.
const ESCAPABLE = /[\\"\n\r\t]/u;

function escape(value: string): string {
  if (!ESCAPABLE.test(value)) {
    return value;
  }

  let result = "";

  for (const char of value) {
    const code = ESCAPES.get(char);
    result += code === undefined ? char : `\\${code}`;
  }

  return result;
}

// A backslash before a letter PO does not escape stays as written. The text between escapes is copied whole.
function unescape(value: string): string {
  let result = "";
  let done = 0;

  for (let slash = value.indexOf("\\"); slash !== -1;) {
    const unescaped = UNESCAPES.get(value.charAt(slash + 1));

    if (unescaped === undefined) {
      slash = value.indexOf("\\", slash + 1);
    } else {
      result += value.slice(done, slash) + unescaped;
      done = slash + 2;
      slash = value.indexOf("\\", done);
    }
  }

  return done === 0 ? value : result + value.slice(done);
}

// The text after a string's opening quote, without its closing quote when it has one. A lone `"` reads as itself: the
// ported reader's substring(1, 0) swaps its bounds.
function unquote(trimmed: string): string {
  if (trimmed === QUOTE) {
    return trimmed;
  }

  return trimmed.endsWith(QUOTE) ? trimmed.slice(QUOTE.length, -QUOTE.length) : trimmed.slice(QUOTE.length);
}

// The text between a string's quotes. The failure names the text as given.
function quoted(text: string): StringResult {
  const trimmed = text.trim();

  return trimmed.startsWith(QUOTE) && trimmed.endsWith(QUOTE)
    ? { ok: true, value: unquote(trimmed) }
    : { ok: false, reason: `Incomplete quoted string:\n> ${text}` };
}

const hasPrefix = (line: string, prefix: string): boolean => line.startsWith(`${prefix} `);

// The whitespace GNU msgcat reads between a keyword and its string, its first character: a space, a tab, a form feed, a
// vertical tab or a carriage return.
const KEYWORD_SEPARATOR = /^[ \t\f\v\r]/u;
// One or more complete quoted strings, each closed by an unescaped quote, apart by that whitespace or none.
const STRINGS = /^(?:[ \t\f\v\r]*"(?:[^"\\]|\\.)*")+[ \t\f\v\r]*$/u;
const STRING = /"((?:[^"\\]|\\.)*)"/gu;

// A key must mean the same thing with any separator. GNU msgcat joins adjacent quoted strings, so
// `msgctxt "status" "verb"` names the context "statusverb". Keep the ported reader's treatment of space-prefixed
// translation values and its permissive inner quotes on old inputs (po-conformance, "edge: inner quotes").
function keywordValue(keyword: Keyword, rest: string): StringResult {
  // The canonical line, `keyword "…"`, read without a pattern: one string, with no quote inside a key's.
  if (
    unitAt(rest, 0) === CODE_SPACE &&
    unitAt(rest, 1) === CODE_QUOTE &&
    rest.length > 2 &&
    rest.endsWith(QUOTE) &&
    (keyword === "msgstr" || rest.indexOf(QUOTE, 2) === rest.length - 1)
  ) {
    return { ok: true, value: rest.slice(2, -1) };
  }

  const text = KEYWORD_SEPARATOR.test(rest) ? rest.slice(1) : rest;

  return rest.startsWith(" ") ? portedValue(keyword, text) : joinedStrings(text);
}

// The strings after a space, or on a line that continues a keyword's value: the ported reader's one string, except a
// key's adjacent strings, which join, so a continuation `"ve"\t"rb"` of `msgctxt "status"` adds "verb", as in GNU msgcat.
function portedValue(keyword: Keyword, text: string): StringResult {
  return keyword === "msgstr" || !/"[ \t\f\v\r]*"/u.test(text) ? quoted(text) : joinedStrings(text);
}

function joinedStrings(text: string): StringResult {
  return STRINGS.test(text)
    ? { ok: true, value: Array.from(text.matchAll(STRING), ([, inner = ""]) => inner).join("") }
    : { ok: false, reason: `Incomplete quoted string:\n> ${text}` };
}

type PendingComment = { readonly text: string; readonly line: number };

// Why reading stopped, and the 1-based line where it did.
const failureAt = (line: number, reason: string): string => `line ${line}: ${reason}`;

// The reader, one trimmed line at a time, over GNU msgcat's entries: an entry starts at `msgctxt`, or at `msgid` not
// after one, blank line or not; a comment belongs to the entry it precedes, across blank lines; every `#,` line of an
// entry is read; an obsolete (`#~`) entry is dropped with the comments before it; comments after the last entry are
// dropped. The first message whose msgid and msgstr are both empty is the header: its comments are dropped, and the
// quoted lines that follow it, up to the next entry, are its fields, one per line. Each method returns the failure that
// stops reading, if any.
class PoReader {
  readonly messages: Array<Message> = [];
  readonly header: Record<string, string> = {};
  private inHeader = false;
  // The entry being read: undefined before the first and while the header's fields are read.
  private draft: Draft | undefined;
  // The keyword whose string a quoted line continues.
  private lastKeyword: Keyword | undefined;
  // The last `msg…` word that opened a line, which decides whether a `msgid` starts an entry.
  private lastWord: string | undefined;
  // The comments since the last entry started, held for the next one.
  private pending: Array<PendingComment> = [];

  read(text: string, line: number): string | undefined {
    const first = unitAt(text, 0);

    if (first === CODE_HASH) {
      if (unitAt(text, 1) === CODE_TILDE) {
        this.pending = [];
      } else {
        this.pending.push({ text, line });
      }

      return undefined;
    }

    if (text === "") {
      return undefined;
    }

    const word = first === CODE_M ? keywordOf(text) : undefined;
    const startsEntry = word === "msgctxt" || (word === "msgid" && this.lastWord !== "msgctxt");
    this.lastWord = word ?? this.lastWord;
    const started = startsEntry ? this.startEntry(line) : undefined;

    if (started !== undefined) {
      return started;
    }

    const reason = this.inHeader ? this.readField(text) : this.readEntryLine(text, word);

    return reason === undefined ? undefined : failureAt(line, reason);
  }

  // Ends the entry being read, which is complete only with both its msgid and msgstr.
  endEntry(line: number): string | undefined {
    const { draft } = this;
    this.draft = undefined;
    this.lastKeyword = undefined;

    if (draft === undefined) {
      return undefined;
    }

    const { msgctxt: context, msgid: id, msgstr: translation, references, extractedComments, flags } = draft;

    if (id === undefined || translation === undefined) {
      return failureAt(line, "Incomplete message entry: both msgid and msgstr are required");
    }

    // One literal for each of a message's two shapes, not a spread of one into the other.
    this.messages.push(
      context === undefined
        ? { id, translation, references, extractedComments, flags }
        : { id, translation, references, extractedComments, flags, context }
    );

    return undefined;
  }

  // Ends the entry before, then gives the new one the comments held for it, stopping at the first that fails.
  private startEntry(line: number): string | undefined {
    const ended = this.endEntry(line);

    if (ended !== undefined) {
      return ended;
    }

    this.inHeader = false;

    for (const comment of this.pending) {
      const reason = this.applyComment(comment.text);

      if (reason !== undefined) {
        return failureAt(comment.line, reason);
      }
    }

    if (this.pending.length > 0) {
      this.pending = [];
    }

    return undefined;
  }

  // A comment of the entry: `#,` flags, `#:` references and `#.` extracted comments are read, translator (`# `) and
  // previous-string (`#| `) comments fail, and any other comment is dropped.
  private applyComment(text: string): string | undefined {
    if (hasPrefix(text, "#")) {
      return `Translator comments (#) are not supported, use inline descriptions instead:\n> ${text}`;
    }

    if (hasPrefix(text, "#|")) {
      return `Previous string key comments (#|) are not supported:\n> ${text}`;
    }

    // Every `#,` line of an entry adds its flags, in order.
    if (hasPrefix(text, "#,")) {
      const { flags } = this.draftOf();

      for (const flag of text.slice(2).split(",")) {
        const trimmed = flag.trim();

        if (trimmed !== "") {
          flags.push(trimmed);
        }
      }
    } else if (hasPrefix(text, "#:")) {
      const [path = "", lineText] = text.slice(2).trim().split(":");
      // oxlint-disable-next-line radix -- conformance: the ported reader parses a line with parseInt's own radix, so a catalog it wrote reads back the same ("0x1A" is line 26).
      const parsedLine = lineText === undefined ? Number.NaN : Number.parseInt(lineText);
      // A line of 0 is no line, as the ported reader reads it.
      const reference: Reference =
        Number.isNaN(parsedLine) || parsedLine === 0 ? { path } : { path, line: parsedLine };
      this.draftOf().references.push(reference);
    } else if (hasPrefix(text, "#.")) {
      this.draftOf().extractedComments.push(text.slice(2).trim());
    }

    return undefined;
  }

  // A header field: `"Key: value\n"`. It may lack its closing quote; the value is trimmed, its newline with it.
  private readField(text: string): string | undefined {
    if (!text.startsWith(QUOTE)) {
      return `Encountered unexpected non-quoted metadata line:\n> ${text}`;
    }

    const fieldText = unescape(unquote(text));
    const separator = fieldText.indexOf(":");

    if (separator > 0) {
      this.header[fieldText.slice(0, separator).trim()] = fieldText.slice(separator + 1).trim();
    }

    return undefined;
  }

  // Read every msgctxt, even when it meets its opening quote. Dropping one can give its translation to a different
  // entry. The other keywords require a separator: the ported reader ignores `msgid"a"` and `msgstr[0]`.
  private readEntryLine(text: string, word: string | undefined): string | undefined {
    if (word !== undefined) {
      const rest = text.slice(word.length);
      const separated = unitAt(rest, 0) === CODE_SPACE || KEYWORD_SEPARATOR.test(rest);

      if (word === "msgctxt" || (separated && (word === "msgid" || word === "msgstr"))) {
        return this.readKeyword(word, keywordValue(word, rest));
      }

      if (separated && word === "msgid_plural") {
        return `Plural forms (msgid_plural) are not supported, use ICU pluralization instead:\n> ${text}`;
      }
    }

    return text.startsWith(QUOTE) ? this.continueString(text) : undefined;
  }

  private draftOf(): Draft {
    this.draft ??= { references: [], extractedComments: [], flags: [] };

    return this.draft;
  }

  private readKeyword(keyword: Keyword, value: StringResult): string | undefined {
    if (!value.ok) {
      return value.reason;
    }

    const draft = this.draftOf();
    draft[keyword] = unescape(value.value);
    this.lastKeyword = keyword;

    // The header: the first message with an empty msgid and msgstr, and no context. Its comments are dropped. An entry with
    // a context is a message, as GNU msgcat reads it, so parsePo judges its context as every other.
    if (
      this.messages.length === 0 &&
      draft.msgctxt === undefined &&
      draft.msgid === "" &&
      draft.msgstr === ""
    ) {
      this.inHeader = true;
      this.draft = undefined;
      this.lastKeyword = undefined;
    }

    return undefined;
  }

  private continueString(text: string): string | undefined {
    const { draft, lastKeyword } = this;
    const current = lastKeyword === undefined ? undefined : draft?.[lastKeyword];

    if (draft === undefined || lastKeyword === undefined || current === undefined) {
      return `Encountered unexpected quoted line:\n> ${text}`;
    }

    const value = portedValue(lastKeyword, text);

    if (!value.ok) {
      return value.reason;
    }

    draft[lastKeyword] = current + unescape(value.value);

    return undefined;
  }
}

// The `msg…` word that opens a line: the three keywords, followed by their usual space, without the pattern.
function keywordOf(text: string): string | undefined {
  if (text.startsWith("msgid ")) {
    return "msgid";
  }

  if (text.startsWith("msgstr ")) {
    return "msgstr";
  }

  return text.startsWith("msgctxt ") ? "msgctxt" : KEYWORD.exec(text)?.[0];
}

// A line, trimmed as `String.prototype.trim` does, `\r` before its `\n` with it. One that starts and ends with
// printable ASCII, as most do, has nothing to trim.
function trimmedLine(text: string): string {
  const first = unitAt(text, 0);
  const last = unitAt(text, text.length - 1);

  return first > CODE_SPACE && first <= CODE_TILDE && last > CODE_SPACE && last <= CODE_TILDE
    ? text
    : text.trim();
}

/**
 * Read PO text.
 *
 * @param text - The PO text.
 * @returns The document it holds, or the reason and line where reading stopped.
 */
export function readPoDocument(text: string): PoRead {
  const reader = new PoReader();
  let line = 1;

  // Each line up to its `\n`, without the array of them all.
  for (let start = 0; ; line += 1) {
    const end = text.indexOf("\n", start);
    const failure = reader.read(trimmedLine(text.slice(start, end === -1 ? undefined : end)), line);

    if (failure !== undefined) {
      return { _tag: "Err", reason: failure };
    }

    if (end === -1) {
      break;
    }

    start = end + 1;
  }

  const failure = reader.endEntry(line);

  if (failure !== undefined) {
    return { _tag: "Err", reason: failure };
  }

  const document: Document = { messages: reader.messages };

  return {
    _tag: "Ok",
    document: Object.keys(reader.header).length === 0 ? document : { ...document, header: reader.header },
  };
}

/**
 * Write a PO document, as the ported writer does: a header (when the document has one) then each message, every block
 * ending in a blank line. Every value is written on one line, so a read of a write returns the document.
 *
 * @param document - The document.
 * @returns PO text.
 */
export function writePoDocument(document: Document): string {
  const lines: Array<string> = [];

  if (document.header !== undefined) {
    lines.push('msgid ""', 'msgstr ""');

    for (const [key, value] of Object.entries(document.header)) {
      lines.push(`"${key}: ${escape(value)}\\n"`);
    }

    lines.push("");
  }

  // One push per line: a message may have more comments or references than a call takes arguments.
  for (const message of document.messages) {
    for (const comment of message.extractedComments) {
      lines.push(`#. ${comment}`);
    }

    for (const reference of message.references) {
      lines.push(
        reference.line === undefined || reference.line === 0
          ? `#: ${reference.path}`
          : `#: ${reference.path}:${reference.line}`
      );
    }

    if (message.flags.length > 0) {
      lines.push(`#, ${message.flags.join(", ")}`);
    }

    if (message.context !== undefined && message.context !== "") {
      lines.push(`msgctxt "${escape(message.context)}"`);
    }

    lines.push(`msgid "${escape(message.id)}"`, `msgstr "${escape(message.translation)}"`, "");
  }

  return lines.join("\n");
}
