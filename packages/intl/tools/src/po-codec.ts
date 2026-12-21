// Pure PO text reader and writer, with no Effect runtime dependency: `po.ts` (and therefore `./compile` and
// `po-loader`) uses it directly, while `po-text.ts` wraps it in the `PoText` Effect Schema codec. It reads what GNU
// msgcat reads where the tools rely on it (where an entry ends, which entry a comment belongs to, `#,` lines, obsolete
// entries and the whitespace after a keyword), and otherwise what the PO reader and writer it was ported from (NOTICE)
// do, call for call: their quirks are part of the format our catalogs were written in, and test/po-conformance holds
// both.

/** A `#:` reference: the file that uses a message, and the line when the reference names one. */
export type PoRawReference = {
  readonly path: string;
  readonly line?: number;
};

/** One message: its keywords' strings, unescaped, and the comments that precede it. */
export type PoRawMessage = {
  readonly context?: string;
  readonly id: string;
  readonly translation: string;
  readonly references: ReadonlyArray<PoRawReference>;
  readonly extractedComments: ReadonlyArray<string>;
  readonly flags: ReadonlyArray<string>;
};

/** A PO file: the header's fields, when it has a header with any, and its messages in file order. */
export type PoRawDocument = {
  readonly header?: Readonly<Record<string, string>>;
  readonly messages: ReadonlyArray<PoRawMessage>;
};

/** Outcome of `readPoDocument`: the parsed document, or the failure message naming the 1-based line. */
export type PoReadResult =
  | { readonly _tag: "Ok"; readonly document: PoRawDocument }
  | { readonly _tag: "Err"; readonly reason: string };

type Keyword = "msgctxt" | "msgid" | "msgstr";

type Draft = {
  -readonly [K in Keyword]?: string;
} & {
  references: Array<PoRawReference>;
  extractedComments: Array<string>;
  flags: Array<string>;
};

const QUOTE = '"';
const CODE_QUOTE = 34;
const CODE_HASH = 35;
const CODE_TILDE = 126;
const CODE_SPACE = 32;
const CODE_CR = 13;
const CODE_BACKSLASH = 92;
const CODE_M = 109;
const CODE_S = 115;
const CODE_G = 103;
const KEYWORD = /^msg\w*/u;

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

// A backslash before a letter PO does not escape stays as written.
function unescape(value: string): string {
  const firstSlash = value.indexOf("\\");
  if (firstSlash === -1) {
    return value;
  }

  let result = firstSlash > 0 ? value.slice(0, firstSlash) : "";
  let chunkStart = firstSlash;

  for (let index = firstSlash; index < value.length; index += 1) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- PO escape lead byte is ASCII backslash
    if (value.charCodeAt(index) === CODE_BACKSLASH && index + 1 < value.length) {
      const unescaped = UNESCAPES.get(value.charAt(index + 1));
      if (unescaped !== undefined) {
        if (index > chunkStart) {
          result += value.slice(chunkStart, index);
        }
        result += unescaped;
        index += 1;
        chunkStart = index + 1;
      }
    }
  }

  if (chunkStart < value.length) {
    result += value.slice(chunkStart);
  }

  return result;
}

// The text after a string's opening quote, without its closing quote when it has one. A lone `"` reads as itself: the
// ported reader's substring(1, 0) swaps its bounds.
function unquote(trimmed: string): string {
  if (trimmed === QUOTE) {
    return trimmed;
  }

  return trimmed.endsWith(QUOTE) ? trimmed.slice(QUOTE.length, -QUOTE.length) : trimmed.slice(QUOTE.length);
}

type StringResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string };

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
const ADJACENT_QUOTES = /"[ \t\f\v\r]*"/u;

// A key must mean the same thing with any separator. GNU msgcat joins adjacent quoted strings, so
// `msgctxt "status" "verb"` names the context "statusverb". Keep the ported reader's treatment of space-prefixed
// translation values and its permissive inner quotes on old inputs (po-conformance, "edge: inner quotes").
function keywordValue(keyword: Keyword, rest: string): StringResult {
  // Fast path for the canonical `keyword "..."` line with a single quoted string and no inner quotes.
  if (
    rest.length >= 3 &&
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII space and double quote
    rest.charCodeAt(0) === CODE_SPACE &&
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII space and double quote
    rest.charCodeAt(1) === CODE_QUOTE &&
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII space and double quote
    rest.charCodeAt(rest.length - 1) === CODE_QUOTE &&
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
  return keyword === "msgstr" || !ADJACENT_QUOTES.test(text) ? quoted(text) : joinedStrings(text);
}

function joinedStrings(text: string): StringResult {
  return STRINGS.test(text)
    ? { ok: true, value: Array.from(text.matchAll(STRING), ([, inner = ""]) => inner).join("") }
    : { ok: false, reason: `Incomplete quoted string:\n> ${text}` };
}

type PendingComment = { readonly text: string; readonly line: number };

const failureAt = (line: number, reason: string): string => `line ${line}: ${reason}`;

// The reader, one trimmed line at a time, over GNU msgcat's entries: an entry starts at `msgctxt`, or at `msgid` not
// after one, blank line or not; a comment belongs to the entry it precedes, across blank lines; every `#,` line of an
// entry is read; an obsolete (`#~`) entry is dropped with the comments before it; comments after the last entry are
// dropped. The first message whose msgid and msgstr are both empty is the header: its comments are dropped, and the
// quoted lines that follow it, up to the next entry, are its fields, one per line. Each method returns the failure that
// stops reading, if any.
class PoReader {
  readonly messages: Array<PoRawMessage> = [];
  readonly header: Record<string, string> = {};
  private inHeader = false;
  private draft: Draft | undefined;
  private lastKeyword: Keyword | undefined;
  private lastWord: string | undefined;
  private pending: Array<PendingComment> = [];

  read(text: string, line: number): string | undefined {
    const len = text.length;
    if (len === 0) {
      return undefined;
    }

    // oxlint-disable-next-line unicorn/prefer-code-point -- PO line markers (`#`, `m`) are ASCII
    const first = text.charCodeAt(0);
    if (first === CODE_HASH) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- PO obsolete marker `#~` is ASCII
      if (len >= 2 && text.charCodeAt(1) === CODE_TILDE) {
        this.pending = [];
      } else {
        this.pending.push({ text, line });
      }

      return undefined;
    }

    let word: string | undefined;
    if (
      first === CODE_M &&
      len >= 3 &&
      // oxlint-disable-next-line unicorn/prefer-code-point -- PO keywords start with ASCII `msg`
      text.charCodeAt(1) === CODE_S &&
      // oxlint-disable-next-line unicorn/prefer-code-point -- PO keywords start with ASCII `msg`
      text.charCodeAt(2) === CODE_G
    ) {
      // Fast-match the three common keywords when followed by a space, falling back to KEYWORD regex otherwise.
      if (text.startsWith("msgid ")) {
        word = "msgid";
      } else if (text.startsWith("msgstr ")) {
        word = "msgstr";
      } else if (text.startsWith("msgctxt ")) {
        word = "msgctxt";
      } else {
        word = KEYWORD.exec(text)?.[0];
      }
    }

    const startsEntry = word === "msgctxt" || (word === "msgid" && this.lastWord !== "msgctxt");
    if (word !== undefined) {
      this.lastWord = word;
    }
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

    if (draft.msgid === undefined || draft.msgstr === undefined) {
      return failureAt(line, "Incomplete message entry: both msgid and msgstr are required");
    }

    const message: PoRawMessage =
      draft.msgctxt === undefined
        ? {
            id: draft.msgid,
            translation: draft.msgstr,
            references: draft.references,
            extractedComments: draft.extractedComments,
            flags: draft.flags,
          }
        : {
            id: draft.msgid,
            translation: draft.msgstr,
            references: draft.references,
            extractedComments: draft.extractedComments,
            flags: draft.flags,
            context: draft.msgctxt,
          };
    this.messages.push(message);

    return undefined;
  }

  private startEntry(line: number): string | undefined {
    const ended = this.endEntry(line);

    if (ended !== undefined) {
      return ended;
    }

    this.inHeader = false;

    for (let i = 0; i < this.pending.length; i += 1) {
      const comment = this.pending[i];
      if (comment === undefined) {
        continue;
      }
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

  private applyComment(text: string): string | undefined {
    if (hasPrefix(text, "#")) {
      return `Translator comments (#) are not supported, use inline descriptions instead:\n> ${text}`;
    }

    if (hasPrefix(text, "#|")) {
      return `Previous string key comments (#|) are not supported:\n> ${text}`;
    }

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
      const reference: PoRawReference =
        Number.isNaN(parsedLine) || parsedLine === 0 ? { path } : { path, line: parsedLine };
      this.draftOf().references.push(reference);
    } else if (hasPrefix(text, "#.")) {
      this.draftOf().extractedComments.push(text.slice(2).trim());
    }

    return undefined;
  }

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

  private readEntryLine(text: string, word: string | undefined): string | undefined {
    if (word !== undefined) {
      const rest = text.slice(word.length);
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII space is the common keyword separator
      const separated = rest.charCodeAt(0) === CODE_SPACE || KEYWORD_SEPARATOR.test(rest);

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

// Trim a line slice identically to `String.prototype.trim()`, avoiding allocations on already-trimmed ASCII lines.
function trimmedLine(text: string, start: number, end: number): string {
  if (start >= end) {
    return "";
  }
  // oxlint-disable-next-line unicorn/prefer-code-point -- fast-check ASCII boundaries before calling `.trim()`
  const first = text.charCodeAt(start);
  // oxlint-disable-next-line unicorn/prefer-code-point -- fast-check ASCII boundaries before calling `.trim()`
  const last = text.charCodeAt(end - 1);
  if (first > CODE_SPACE && first < 127 && last > CODE_SPACE && last < 127) {
    return text.slice(start, end);
  }

  return text.slice(start, end).trim();
}

/**
 * Decode PO text into its document shape, or the 1-based line and reason where reading stopped.
 *
 * @param text - The PO file text.
 * @returns The parsed document or error.
 */
export function readPoDocument(text: string): PoReadResult {
  const reader = new PoReader();
  const len = text.length;
  let line = 0;
  let start = 0;

  for (;;) {
    line += 1;
    const nl = text.indexOf("\n", start);
    const rawEnd = nl === -1 ? len : nl;
    // Strip a single CR immediately before LF, matching `split(/\r?\n/u)`.
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII carriage return
    const end = nl !== -1 && rawEnd > start && text.charCodeAt(rawEnd - 1) === CODE_CR ? rawEnd - 1 : rawEnd;
    const failure = reader.read(trimmedLine(text, start, end), line);

    if (failure !== undefined) {
      return { _tag: "Err", reason: failure };
    }

    if (nl === -1) {
      break;
    }

    start = nl + 1;
  }

  const failure = reader.endEntry(line);

  if (failure !== undefined) {
    return { _tag: "Err", reason: failure };
  }

  const hasHeader = Object.keys(reader.header).length > 0;
  const document: PoRawDocument = hasHeader
    ? { messages: reader.messages, header: reader.header }
    : { messages: reader.messages };

  return { _tag: "Ok", document };
}

/**
 * Encode a PO document shape back to PO text: a header (when present) then each message, every block ending in a blank
 * line.
 *
 * @param document - The PO document.
 * @returns The formatted PO text.
 */
export function writePoDocument(document: PoRawDocument): string {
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
