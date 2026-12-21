// The ICU parser, build-time only: `compileCatalog` and `check` parse here, and the runtime formats what they emit
// with no parser of its own.
import { IntlMessageFormat } from "intl-messageformat";

/** One node of a parsed ICU message, as intl-messageformat's parser returns it. */
export type MessageFormatElement = ReturnType<IntlMessageFormat["getAst"]>[number];

/** A message that does not parse as ICU. */
export type IcuSyntaxError = { readonly _tag: "IcuSyntaxError"; readonly reason: string };

const VALID_LOCALES = /* @__PURE__ */ new Set<string>();
const MAX_VALID_LOCALES = 256;

/**
 * Whether `IntlMessageFormat.resolveLocale` accepts `locale` as a non-empty BCP 47 tag. Cached in a bounded set so
 * repeated compiles for the same locale avoid re-entering ICU locale resolution while matching `IntlMessageFormat`'s
 * exact rejection behavior (e.g. `en-x-true`).
 *
 * @param locale - The locale tag.
 * @returns `true` when `locale` is valid.
 */
export function isValidIcuLocale(locale: string): boolean {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- untyped callers may pass non-string locale values
  if (typeof locale !== "string" || locale.length === 0) {
    return false;
  }

  if (VALID_LOCALES.has(locale)) {
    return true;
  }

  try {
    IntlMessageFormat.resolveLocale([locale]);
  } catch {
    return false;
  }

  if (VALID_LOCALES.size < MAX_VALID_LOCALES) {
    VALID_LOCALES.add(locale);
  }

  return true;
}

// The subset `tryFastParseIcu` reads, with only ASCII whitespace between tokens: `{name}`, `{name, number|date|time}`
// with an optional plain style, and `{name, plural, …}` whose arms are plain text and `#`.
const ARGUMENT =
  /\{[\t\n\r ]*([A-Za-z_]\w*)[\t\n\r ]*(?:,[\t\n\r ]*(?:(number|date|time)[\t\n\r ]*(?:,[\t\n\r ]*([A-Za-z][\w-]*)[\t\n\r ]*)?|plural[\t\n\r ]*,((?:[\t\n\r ]*(?:zero|one|two|few|many|other|=(?:0|[1-9]\d*))[\t\n\r ]*\{[^{}]*\})*)[\t\n\r ]*))?\}/uy;
const PLURAL_ARM = /[\t\n\r ]*(zero|one|two|few|many|other|=(?:0|[1-9]\d*))[\t\n\r ]*\{([^{}]*)\}/gu;
// Quoting and tags, which only the full parser reads.
const FULL_GRAMMAR = /['<>]/u;

// The elements below carry the parser's own tags: 0 literal, 1 argument, 2 number, 3 date, 4 time, 6 plural, 7 `#`.
// TypeScript rejects a tag that is not the element's.
function pluralArm(body: string): Array<MessageFormatElement> {
  const out: Array<MessageFormatElement> = [];

  for (const [index, text] of body.split("#").entries()) {
    if (index > 0) {
      out.push({ type: 7 });
    }

    if (text !== "") {
      out.push({ type: 0, value: text });
    }
  }

  return out;
}

// The element an `ARGUMENT` match is, or `undefined` for a plural with a repeated or unsafe key, or no `other`.
function argumentElement(match: RegExpExecArray): MessageFormatElement | undefined {
  const [, name = "", kind, style, arms] = match;

  if (arms !== undefined) {
    const options: Record<string, { value: Array<MessageFormatElement> }> = {};

    for (const [, key = "", body = ""] of arms.matchAll(PLURAL_ARM)) {
      if (
        Object.hasOwn(options, key) ||
        (key.startsWith("=") && !Number.isSafeInteger(Number(key.slice(1))))
      ) {
        return undefined;
      }

      options[key] = { value: pluralArm(body) };
    }

    return Object.hasOwn(options, "other")
      ? { type: 6, value: name, options, offset: 0, pluralType: "cardinal" }
      : undefined;
  }

  if (kind === undefined) {
    return { type: 1, value: name };
  }

  const type = kind === "number" ? 2 : kind === "date" ? 3 : 4;

  return { type, value: name, style: style ?? null };
}

// Parse a message in the common subset `ARGUMENT` reads, as `IntlMessageFormat` does. `undefined` for any other, which
// the full parser reads, with its exact syntax errors.
function tryFastParseIcu(message: string): Array<MessageFormatElement> | undefined {
  if (FULL_GRAMMAR.test(message)) {
    return undefined;
  }

  const out: Array<MessageFormatElement> = [];

  for (let pos = 0; pos < message.length; pos = ARGUMENT.lastIndex) {
    const open = message.indexOf("{", pos);
    const literal = message.slice(pos, open === -1 ? undefined : open);

    if (literal.includes("}")) {
      return undefined;
    }

    if (literal !== "") {
      out.push({ type: 0, value: literal });
    }

    if (open === -1) {
      break;
    }

    ARGUMENT.lastIndex = open;
    const match = ARGUMENT.exec(message);
    const element = match === null ? undefined : argumentElement(match);

    if (element === undefined) {
      return undefined;
    }

    out.push(element);
  }

  return out;
}

/**
 * Parse an ICU message, keeping its argument names as written.
 *
 * @param message - The ICU message.
 * @param locale - The locale it is written in (a `j` date skeleton's hour cycle depends on it).
 * @returns The message's AST, or why it does not parse.
 */
export function parseIcu(
  message: string,
  locale: string
): { readonly _tag: "Parsed"; readonly ast: Array<MessageFormatElement> } | IcuSyntaxError {
  if (isValidIcuLocale(locale)) {
    const fast = tryFastParseIcu(message);
    if (fast !== undefined) {
      return { _tag: "Parsed", ast: fast };
    }
  }

  try {
    return { _tag: "Parsed", ast: new IntlMessageFormat(message, locale).getAst() };
  } catch (error) {
    return { _tag: "IcuSyntaxError", reason: error instanceof Error ? error.message : String(error) };
  }
}
