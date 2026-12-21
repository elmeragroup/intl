// The ICU parser, build-time only: `compileCatalog` and `check` parse here, and the runtime formats what they emit
// with no parser of its own.
import { IntlMessageFormat } from "intl-messageformat";

/** One node of a parsed ICU message, as intl-messageformat's parser returns it. */
export type MessageFormatElement = ReturnType<IntlMessageFormat["getAst"]>[number];

/** A message that does not parse as ICU. */
export type IcuSyntaxError = { readonly _tag: "IcuSyntaxError"; readonly reason: string };

// FormatJS AST element type tags (numeric enum values from `@formatjs/icu-messageformat-parser`, which
// `intl-messageformat` does not re-export directly).
// SAFETY: numeric enum tag 0 matches FormatJS `TYPE.literal`.
// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- FormatJS TYPE enum numeric tag (0 = literal)
const TYPE_LITERAL = 0 as Extract<MessageFormatElement, { readonly type: 0 }>["type"];
// SAFETY: numeric enum tag 1 matches FormatJS `TYPE.argument`.
// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- FormatJS TYPE enum numeric tag (1 = argument)
const TYPE_ARGUMENT = 1 as Extract<MessageFormatElement, { readonly type: 1 }>["type"];
// SAFETY: numeric enum tag 2 matches FormatJS `TYPE.number`.
// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- FormatJS TYPE enum numeric tag (2 = number)
const TYPE_NUMBER = 2 as Extract<MessageFormatElement, { readonly type: 2 }>["type"];
// SAFETY: numeric enum tag 3 matches FormatJS `TYPE.date`.
// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- FormatJS TYPE enum numeric tag (3 = date)
const TYPE_DATE = 3 as Extract<MessageFormatElement, { readonly type: 3 }>["type"];
// SAFETY: numeric enum tag 4 matches FormatJS `TYPE.time`.
// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- FormatJS TYPE enum numeric tag (4 = time)
const TYPE_TIME = 4 as Extract<MessageFormatElement, { readonly type: 4 }>["type"];
// SAFETY: numeric enum tag 6 matches FormatJS `TYPE.plural`.
// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- FormatJS TYPE enum numeric tag (6 = plural)
const TYPE_PLURAL = 6 as Extract<MessageFormatElement, { readonly type: 6 }>["type"];
// SAFETY: numeric enum tag 7 matches FormatJS `TYPE.pound`.
// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- FormatJS TYPE enum numeric tag (7 = pound)
const TYPE_POUND = 7 as Extract<MessageFormatElement, { readonly type: 7 }>["type"];

const VALID_LOCALES = /* @__PURE__ */ new Set<string>();
const MAX_VALID_LOCALES = 256;

/**
 * Whether `Intl.getCanonicalLocales` accepts `locale` as a non-empty BCP 47 tag. Cached in a bounded set so repeated
 * compiles for the same locale avoid re-entering ICU locale canonicalization.
 *
 * @param locale - The locale tag.
 * @returns `true` when `locale` is valid.
 */
export function isValidIcuLocale(locale: string): boolean {
  if (locale.length === 0) {
    return false;
  }

  if (VALID_LOCALES.has(locale)) {
    return true;
  }

  try {
    Intl.getCanonicalLocales(locale);
  } catch {
    return false;
  }

  if (VALID_LOCALES.size < MAX_VALID_LOCALES) {
    VALID_LOCALES.add(locale);
  }

  return true;
}

const ASCII_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ASCII_STYLE = /^[A-Za-z][A-Za-z0-9_-]*$/u;
const PLURAL_CATEGORY = new Set(["zero", "one", "two", "few", "many", "other"]);
const EXACT_PLURAL = /^=(?:0|[1-9]\d*)$/u;

function parseSimplePluralArm(body: string): Array<MessageFormatElement> {
  if (body.length === 0) {
    return [];
  }

  const out: Array<MessageFormatElement> = [];
  let start = 0;
  let pound = body.indexOf("#");

  while (pound !== -1) {
    if (pound > start) {
      out.push({ type: TYPE_LITERAL, value: body.slice(start, pound) });
    }
    out.push({ type: TYPE_POUND });
    start = pound + 1;
    pound = body.indexOf("#", start);
  }

  if (start < body.length) {
    out.push({ type: TYPE_LITERAL, value: body.slice(start) });
  }

  return out;
}

function skipWs(text: string, index: number, end: number): number {
  let i = index;
  while (i < end) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- fast-path only skips ASCII whitespace
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) {
      break;
    }
    i += 1;
  }

  return i;
}

function scanPluralKeyEnd(message: string, start: number, len: number): number {
  let i = start;
  while (i < len) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII delimiters around plural selector
    const c = message.charCodeAt(i);
    if (c === 123 || c === 32 || c === 9 || c === 10 || c === 13) {
      break;
    }
    i += 1;
  }

  return i;
}

function parseSimplePlural(
  message: string,
  start: number,
  len: number,
  name: string
): { readonly element: MessageFormatElement; readonly nextPos: number } | undefined {
  let i = start;
  const options: Record<string, { value: Array<MessageFormatElement> }> = {};
  let hasOther = false;

  // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `}`
  while (i < len && message.charCodeAt(i) !== 125) {
    const keyEnd = scanPluralKeyEnd(message, i, len);
    const key = message.slice(i, keyEnd);
    if ((!PLURAL_CATEGORY.has(key) && !EXACT_PLURAL.test(key)) || Object.hasOwn(options, key)) {
      return undefined;
    }
    if (key === "other") {
      hasOther = true;
    }

    i = skipWs(message, keyEnd, len);
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `{`
    if (i >= len || message.charCodeAt(i) !== 123) {
      return undefined;
    }
    const bodyStart = i + 1;
    const bodyClose = message.indexOf("}", bodyStart);
    if (bodyClose === -1) {
      return undefined;
    }
    const nestedOpen = message.indexOf("{", bodyStart);
    if (nestedOpen !== -1 && nestedOpen < bodyClose) {
      return undefined;
    }

    options[key] = { value: parseSimplePluralArm(message.slice(bodyStart, bodyClose)) };
    i = skipWs(message, bodyClose + 1, len);
  }

  // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `}`
  if (!hasOther || i >= len || message.charCodeAt(i) !== 125) {
    return undefined;
  }

  return {
    element: { type: TYPE_PLURAL, value: name, options, offset: 0, pluralType: "cardinal" },
    nextPos: i + 1,
  };
}

// Fast-parse simple ICU messages without `'`, `<`, `>`, skeletons (`::`), offsets, or nested braces. Returns
// `undefined` whenever any feature outside this subset appears, letting `IntlMessageFormat` handle the full grammar
// and produce exact syntax errors.
function tryFastParseIcu(message: string): Array<MessageFormatElement> | undefined {
  const len = message.length;
  if (len === 0) {
    return [];
  }

  for (let i = 0; i < len; i += 1) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII ICU metacharacters sit in single BMP code units
    const c = message.charCodeAt(i);
    if (c === 39 || c === 60 || c === 62) {
      return undefined;
    }
  }

  const out: Array<MessageFormatElement> = [];
  let pos = 0;

  while (pos < len) {
    const open = message.indexOf("{", pos);
    const strayClose = message.indexOf("}", pos);

    if (strayClose !== -1 && (open === -1 || strayClose < open)) {
      return undefined;
    }

    if (open === -1) {
      if (pos < len) {
        out.push({ type: TYPE_LITERAL, value: message.slice(pos) });
      }
      break;
    }

    if (open > pos) {
      out.push({ type: TYPE_LITERAL, value: message.slice(pos, open) });
    }

    let i = skipWs(message, open + 1, len);
    const nameStart = i;
    while (i < len) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII delimiters inside ICU argument
      const c = message.charCodeAt(i);
      if (c === 125 || c === 44 || c === 32 || c === 9 || c === 10 || c === 13) {
        break;
      }
      if (c === 123) {
        return undefined;
      }
      i += 1;
    }
    const name = message.slice(nameStart, i);
    if (!ASCII_IDENT.test(name)) {
      return undefined;
    }

    i = skipWs(message, i, len);
    if (i >= len) {
      return undefined;
    }

    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `}`
    if (message.charCodeAt(i) === 125) {
      out.push({ type: TYPE_ARGUMENT, value: name });
      pos = i + 1;
      continue;
    }

    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `,`
    if (message.charCodeAt(i) !== 44) {
      return undefined;
    }
    i = skipWs(message, i + 1, len);
    const kindStart = i;
    while (i < len) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII delimiters inside ICU argument
      const c = message.charCodeAt(i);
      if (c === 125 || c === 44 || c === 32 || c === 9 || c === 10 || c === 13) {
        break;
      }
      i += 1;
    }
    const kind = message.slice(kindStart, i);
    i = skipWs(message, i, len);
    if (i >= len) {
      return undefined;
    }

    if (kind === "number" || kind === "date" || kind === "time") {
      const type = kind === "number" ? TYPE_NUMBER : kind === "date" ? TYPE_DATE : TYPE_TIME;
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `}`
      if (message.charCodeAt(i) === 125) {
        out.push({ type, value: name, style: null });
        pos = i + 1;
        continue;
      }
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `,`
      if (message.charCodeAt(i) !== 44) {
        return undefined;
      }
      i = skipWs(message, i + 1, len);
      const styleStart = i;
      while (i < len) {
        // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII delimiters inside ICU style
        const c = message.charCodeAt(i);
        if (c === 125 || c === 32 || c === 9 || c === 10 || c === 13) {
          break;
        }
        i += 1;
      }
      const style = message.slice(styleStart, i);
      i = skipWs(message, i, len);
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `}`
      if (i >= len || message.charCodeAt(i) !== 125 || !ASCII_STYLE.test(style)) {
        return undefined;
      }
      out.push({ type, value: name, style });
      pos = i + 1;
      continue;
    }

    if (kind === "plural") {
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `,`
      if (message.charCodeAt(i) !== 44) {
        return undefined;
      }
      const plural = parseSimplePlural(message, skipWs(message, i + 1, len), len, name);
      if (plural === undefined) {
        return undefined;
      }
      out.push(plural.element);
      pos = plural.nextPos;
      continue;
    }

    return undefined;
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
