// The runtime's parser-free ICU evaluator.
// Executes compiled Catalog IR tuples directly with zero decode step and zero dependency on intl-messageformat.
import type { CatalogStyles, IrEntry, IrExpr } from "./catalog";
import {
  OP_ARG,
  OP_DATE,
  OP_NUM,
  OP_ORDINAL,
  OP_PLURAL,
  OP_POUND1,
  OP_SELECT,
  OP_SEQ,
  OP_TAG,
  OP_TIME,
  OP_VAR1,
  OP_VAR2,
} from "./catalog";
import type { EvalContext, ResolvedFormats, TextEvaluator } from "./icu-cache";
import {
  formatCachedDateTime,
  formatCachedNumber,
  formatDefaultNumber,
  isSlotKeyed,
  localeOf,
  makeEvalContext,
  resolveBoundDateTimeSlot,
  resolveBoundNumber,
  selectPluralCategory,
} from "./icu-cache";

// What `/internal/icu` serves the tools beside the evaluator; the runtime's own modules import `./icu-cache` directly.
export type { Formats, ResolvedFormats } from "./icu-cache";
export { resolveFormats } from "./icu-cache";

/**
 * A value a message argument accepts: text for a plain `{x}` or a select, a number for `{x, number}`, plural and
 * selectordinal, a `Date` for `{x, date}` and `{x, time}`. A typed message narrows each argument to its kind.
 */
export type MessageValue = string | number | bigint | Date;

/** A tag renderer callback receiving evaluated child chunks, matching intl-messageformat's signature. */
export type FormatXMLElementFn<T, R = string | T | Array<string | T>> = (parts: Array<string | T>) => R;

/**
 * Rich values `<T>` or direct rich callers pass: ICU arguments plus tag renderers. An argument may be a present `null`
 * or `undefined` (an untyped `<Val>`'s), which formats as `t()` formats it from an untyped caller.
 */
export type RichValues<R> = Readonly<
  Record<string, MessageValue | null | undefined | FormatXMLElementFn<R, R | string | Array<R | string>>>
>;

/**
 * Positional tag renderer passed by `<T>` alongside its elements array to avoid per-element closures. The evaluator
 * hands it the tag's element, already checked present.
 */
export type PositionalTagRenderer<E, R> = (element: E, index: number, chunks: ReadonlyArray<string | R>) => R;

/** Shared frozen empty values record, avoiding per-call `{}` allocations on argument-free messages. */
export const EMPTY_VALUES: Readonly<Record<string, MessageValue>> = /* @__PURE__ */ Object.freeze({});

/**
 * A plain `{x}` got a value that is not text, from a caller the types did not check (a cast or `any`). Reported
 * like a missing argument: `onError`, then `t` throws it and `<T>` renders its children.
 */
export class PlainArgumentNotText extends Error {
  /** The error's tag. */
  readonly _tag = "PlainArgumentNotText" as const;
  /** The argument's name. */
  readonly argument: string;
  /** What the value is: its `typeof`, or `Date`. */
  readonly received: string;

  /**
   * Name the argument and what it got.
   *
   * @param argument - The argument's name.
   * @param received - What the value is: its `typeof`, or `Date`.
   */
  constructor(argument: string, received: string) {
    super(
      `argument "${argument}" got a ${received}: plain {${argument}} takes text; use {${argument}, number} or {${argument}, date}`
    );
    this.argument = argument;
    this.received = received;
  }
}

/**
 * A required argument or tag in the selected ICU branch was not provided (or a function was passed to text-only `t()`).
 */
export class MissingValueError extends Error {
  /** The error's tag. */
  readonly _tag = "MissingValueError" as const;
  /** Machine-readable error code matching FormatJS's `MISSING_VALUE`. */
  readonly code = "MISSING_VALUE" as const;
  /** The missing argument's name. */
  readonly argument: string;

  /**
   * Name the missing argument.
   *
   * @param argument - The missing argument's name.
   */
  constructor(argument: string) {
    super(`Missing value for argument "${argument}"`);
    this.argument = argument;
  }
}

/**
 * A present value of the wrong type: a tag renderer that is not a function, or a number, plural, selectordinal, date or
 * time argument that is not a number (or numeric text) or a Date, from a caller the types did not check. Reported like
 * a missing argument: `onError`, then `t` throws it and `<T>` renders its children.
 */
export class InvalidValueTypeError extends Error {
  /** The error's tag. */
  readonly _tag = "InvalidValueTypeError" as const;
  /** Machine-readable error code matching FormatJS's `INVALID_VALUE`. */
  readonly code = "INVALID_VALUE" as const;
  /** The argument's name. */
  readonly argument: string;
  /** What the value is, never the value itself: `null`, `Date`, or its `typeof`. */
  readonly received: string;

  /**
   * Name the argument, the expected type and what it got.
   *
   * @param argument - The argument's name.
   * @param expected - The expected type name.
   * @param value - The rejected value, of which only its kind is kept.
   */
  constructor(argument: string, expected: string, value: MessageValue | null | undefined) {
    super(`Value for "${argument}" must be of type ${expected}`);
    this.argument = argument;
    this.received = kindOf(value);
  }
}

// What a value is, for a report that never carries the value itself: `Date` for a Date of any realm, whose own slot
// alone lets `getTime` read it (a Proxy around one has none), `null`, else its `typeof`. No step runs the value's code.
function kindOf(value: MessageValue | null | undefined): string {
  try {
    Date.prototype.getTime.call(value);

    return "Date";
  } catch {
    return value === null ? "null" : typeof value;
  }
}

// Which of the caller's values a message sees, as the previous release passed them to intl-messageformat: an own
// enumerable property, except that rich mode (`<T>`) reads a plain `{x}` from any own property. A non-enumerable one
// (an `Error`'s `message`) is missing otherwise. The bag is never copied.
function isEnumerable<R>(values: RichValues<R>, name: string): boolean {
  return Object.prototype.propertyIsEnumerable.call(values, name);
}

function readPlainArg<R>(values: RichValues<R>, name: string, rich: boolean): string {
  if (rich ? !Object.hasOwn(values, name) : !isEnumerable(values, name)) {
    throw new MissingValueError(name);
  }

  const value = values[name];

  if (typeof value === "string") {
    return value;
  }

  if (value === undefined || value === null) {
    return "";
  }

  if (typeof value === "function") {
    throw new MissingValueError(name);
  }

  throw new PlainArgumentNotText(name, kindOf(value));
}

/**
 * Whether text is a number Intl reads: text `Number` parses (Intl's StringNumericLiteral grammar) that is not blank,
 * which `Number` reads as 0. One check for `t`'s number, plural and selectordinal slots and the standalone `<Plural>`'s
 * count, so `<Plural>` inside and outside `<T>` agree on which text is a count.
 *
 * @param text - The text a number slot was given.
 * @returns Whether the slot takes it.
 */
export function isNumericText(text: string): boolean {
  return text.trim() !== "" && !Number.isNaN(Number(text));
}

// A number, plural or selectordinal argument takes a number (`NaN` included: the caller's own), a bigint or numeric
// text (`isNumericText`): a string or String object, whose own slot `String.prototype.valueOf` reads. A date or time
// argument takes a timestamp or a Date of any realm or subclass, whose own slot `Date.prototype.getTime` reads. Neither
// read runs the value's `valueOf`, `Symbol.toPrimitive` or `Symbol.toStringTag`, so Intl gets the value read: a number
// or bigint as given, a Date as the instant it holds, text as the string it holds. An unscaled `{x, number}` hands that
// string to Intl, every digit kept; a scale and a plural's category and `#` use `Number(text)`, a double. Anything else
// is reported: Intl would turn a present `null` or a boolean into a number or date nobody gave, and throw its own
// TypeError for a bigint in a date slot.
function readValueArg<R>(values: RichValues<R>, name: string, expected: "Date"): number;
function readValueArg<R>(values: RichValues<R>, name: string, expected: "number"): string | number | bigint;
function readValueArg<R>(
  values: RichValues<R>,
  name: string,
  expected: "number" | "Date"
): string | number | bigint {
  if (!isEnumerable(values, name)) {
    throw new MissingValueError(name);
  }

  const raw = values[name];

  if (typeof raw === "number" || (typeof raw === "bigint" && expected === "number")) {
    return raw;
  }

  let text: string | undefined;

  try {
    if (expected === "Date") {
      return Date.prototype.getTime.call(raw);
    }

    text = String.prototype.valueOf.call(raw);
  } catch {
    // Not of the slot's kind: no text was read, reported below.
  }

  if (text !== undefined && isNumericText(text)) {
    return text;
  }

  // A function is a tag renderer `t` never calls, missing as in a plain `{x}`; neither slot's read accepts one.
  throw typeof raw === "function"
    ? new MissingValueError(name)
    : new InvalidValueTypeError(name, expected, raw);
}

function formatNumberValue(
  ctx: EvalContext,
  styleIdx: number | undefined,
  raw: string | number | bigint
): string {
  // Unscaled, the value read reaches Intl unconverted (ToIntlMathematicalValue keeps a decimal string exact); only a
  // number takes the integer memo.
  if (styleIdx === undefined) {
    return formatDefaultNumber(localeOf(ctx), raw);
  }

  return formatCachedNumber(resolveBoundNumber(ctx, styleIdx), raw);
}

type SelectExpr = Extract<IrExpr, readonly [typeof OP_SELECT, ...ReadonlyArray<unknown>]>;
type PluralExpr = Extract<IrExpr, readonly [typeof OP_PLURAL | typeof OP_ORDINAL, ...ReadonlyArray<unknown>]>;

function selectBranch<R>(expr: SelectExpr, values: RichValues<R>, rejectFn: boolean): IrEntry | undefined {
  const name = expr[1];

  if (!isEnumerable(values, name)) {
    throw new MissingValueError(name);
  }

  const raw = values[name];

  if (rejectFn && typeof raw === "function") {
    throw new MissingValueError(name);
  }

  const key = String(raw);
  const cases = expr[2];

  return Object.hasOwn(cases, key) ? cases[key] : expr[3];
}

function selectPluralBranch(
  expr: PluralExpr,
  ctx: EvalContext,
  raw: string | number | bigint,
  adjusted: number
): IrEntry {
  const exact = expr[2];

  if (exact !== 0) {
    // SAFETY: a bigint keys as String would write it (ToPropertyKey); a number or string keys as given.
    const exactKey = raw as string | number;

    if (Object.hasOwn(exact, exactKey)) {
      const hit = exact[exactKey];

      if (hit !== undefined) {
        return hit;
      }
    }
  }

  const cats = expr[3];

  if (cats === 0) {
    return expr[4];
  }

  const cat = selectPluralCategory(localeOf(ctx), adjusted, expr[0] === OP_ORDINAL);

  return (Object.hasOwn(cats, cat) ? cats[cat] : undefined) ?? expr[4];
}

// Distinguishes zero parts (empty literal `""`, e.g. `<x0></x0>` or `{s, select, a {} ...}`) from an expression that
// evaluated to `""` (e.g. `<x0>{name}</x0>` with `{ name: "" }`), without colliding with `R` (e.g. `undefined`).
const EMPTY_PARTS: unique symbol = Symbol("elmera.intl.empty");

type RichTagContext<E, R> = {
  readonly elements: ReadonlyArray<E> | undefined;
  readonly renderTag: PositionalTagRenderer<E, R> | undefined;
};

const NAMED_RICH = { elements: undefined, renderTag: undefined } as const;

// A tag's output is always a list of parts until the outermost boundary (`evalRich`), as intl-messageformat keeps parts:
// a renderer's `[null]` or `[[a, b]]` is one opaque part, never unwrapped on its way into a parent tag.
type EvalResult<R> = string | Array<string | R> | typeof EMPTY_PARTS;

function appendPart<R>(out: Array<string | R>, part: string | R): void {
  if (typeof part === "string") {
    const lastIndex = out.length - 1;

    if (lastIndex >= 0) {
      const last = out[lastIndex];

      if (typeof last === "string") {
        out[lastIndex] = last + part;

        return;
      }
    }
  }

  out.push(part);
}

function appendParts<R>(chunks: Array<string | R>, parts: ReadonlyArray<string | R>): void {
  for (const part of parts) {
    appendPart(chunks, part);
  }
}

function evalSeq<R, E>(
  parts: ReadonlyArray<string | 0 | IrExpr>,
  ctx: EvalContext,
  values: RichValues<R>,
  pluralValue: number | undefined,
  rich: RichTagContext<E, R> | undefined
): EvalResult<R> {
  let text = "";
  let chunks: Array<string | R> | undefined;
  let hasPart = false;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];

    if (typeof part === "string") {
      if (chunks === undefined) {
        text += part;
      } else {
        appendPart(chunks, part);
      }

      hasPart = true;
    } else if (part === 0) {
      if (pluralValue === undefined) {
        continue;
      }

      const formatted = formatDefaultNumber(localeOf(ctx), pluralValue);

      if (chunks === undefined) {
        text += formatted;
      } else {
        appendPart(chunks, formatted);
      }

      hasPart = true;
    } else if (part !== undefined) {
      const res: EvalResult<R> =
        part[0] === OP_ARG
          ? readPlainArg(values, part[1], rich !== undefined)
          : evalNode(part, ctx, values, pluralValue, rich);

      if (res === EMPTY_PARTS) {
        continue;
      }

      if (typeof res === "string") {
        if (chunks === undefined) {
          text += res;
        } else {
          appendPart(chunks, res);
        }
      } else {
        chunks ??= hasPart ? [text] : [];
        appendParts(chunks, res);
      }

      hasPart = true;
    }
  }

  if (!hasPart) {
    return EMPTY_PARTS;
  }

  return chunks ?? text;
}

// A tag body's parts, as the tag's renderer receives them: none for an empty body, one for text, else the list.
function tagChunks<R, E>(
  body: IrEntry,
  ctx: EvalContext,
  values: RichValues<R>,
  pluralValue: number | undefined,
  rich: RichTagContext<E, R>
): Array<string | R> {
  const res = evalEntry(body, ctx, values, pluralValue, rich);

  return res === EMPTY_PARTS ? [] : typeof res === "string" ? [res] : res;
}

function evalEntry<R, E>(
  entry: IrEntry,
  ctx: EvalContext,
  values: RichValues<R>,
  pluralValue: number | undefined,
  rich: RichTagContext<E, R> | undefined
): EvalResult<R> {
  if (typeof entry === "string") {
    return entry.length === 0 ? EMPTY_PARTS : entry;
  }

  return evalNode(entry, ctx, values, pluralValue, rich);
}

function evalNode<R, E>(
  expr: IrExpr,
  ctx: EvalContext,
  values: RichValues<R>,
  pluralValue: number | undefined,
  rich: RichTagContext<E, R> | undefined
): EvalResult<R> {
  switch (expr[0]) {
    case OP_VAR1:
      return expr[1] + readPlainArg(values, expr[2], rich !== undefined) + expr[3];

    case OP_VAR2:
      return (
        expr[1] +
        readPlainArg(values, expr[2], rich !== undefined) +
        expr[3] +
        readPlainArg(values, expr[4], rich !== undefined) +
        expr[5]
      );

    case OP_POUND1:
      return pluralValue === undefined
        ? expr[1] + expr[2]
        : expr[1] + formatDefaultNumber(localeOf(ctx), pluralValue) + expr[2];

    case OP_ARG:
      return readPlainArg(values, expr[1], rich !== undefined);

    case OP_NUM:
      return formatNumberValue(ctx, expr[2], readValueArg(values, expr[1], "number"));

    case OP_DATE:
    case OP_TIME: {
      const raw = readValueArg(values, expr[1], "Date");

      return formatCachedDateTime(resolveBoundDateTimeSlot(ctx, expr[2], expr[0] === OP_TIME), raw);
    }

    case OP_SELECT: {
      const branch = selectBranch(expr, values, rich === undefined);

      // Select resets enclosing `#` plural context, matching ICU / intl-messageformat.
      return branch === undefined ? EMPTY_PARTS : evalEntry(branch, ctx, values, undefined, rich);
    }

    case OP_PLURAL:
    case OP_ORDINAL: {
      const raw = readValueArg(values, expr[1], "number");
      // Exact matching uses the raw value before offset; category selection and `#` use `Number(value) - offset`.
      const adjusted = Number(raw) - (expr[5] ?? 0);
      const branch = selectPluralBranch(expr, ctx, raw, adjusted);

      return evalEntry(branch, ctx, values, adjusted, rich);
    }

    case OP_TAG: {
      const tag = expr[1];

      let rendered: string | R | Array<string | R>;

      // The tag's renderer is checked before its body runs, so an invalid outer tag calls none of its children's
      // renderers, as intl-messageformat rejects it first.
      if (typeof tag === "number" && rich?.elements !== undefined && rich.renderTag !== undefined) {
        const element = rich.elements[tag];

        if (element === undefined) {
          throw new MissingValueError(`x${tag}`);
        }

        rendered = rich.renderTag(element, tag, tagChunks(expr[2], ctx, values, pluralValue, rich));
      } else {
        const tagName = typeof tag === "number" ? `x${tag}` : tag;

        if (!isEnumerable(values, tagName)) {
          throw new MissingValueError(tagName);
        }

        const fn = values[tagName];

        if (typeof fn !== "function") {
          throw new InvalidValueTypeError(tagName, "function", fn);
        }

        // Text mode calls no renderer: a function it is given is missing, as an absent one.
        if (rich === undefined) {
          throw new MissingValueError(tagName);
        }

        rendered = fn(tagChunks(expr[2], ctx, values, pluralValue, rich));
      }

      const parts: Array<string | R> = [];

      if (Array.isArray(rendered)) {
        appendParts(parts, rendered);
      } else {
        appendPart(parts, rendered);
      }

      return parts.length === 0 ? EMPTY_PARTS : parts;
    }

    case OP_SEQ:
      return evalSeq(expr[1], ctx, values, pluralValue, rich);
  }
}

type TextBranchFn = (
  values: Readonly<Record<string, MessageValue>>,
  pluralValue: number | undefined
) => string;

function emptyBranchMap(): Record<string, TextBranchFn> {
  // SAFETY: null-prototype dictionary holds only compiled branch evaluators, preventing prototype-key collisions.
  return Object.create(null) as Record<string, TextBranchFn>;
}

function buildTextEntry(entry: IrEntry, ctx: EvalContext): TextBranchFn {
  if (typeof entry === "string") {
    return () => entry;
  }

  return buildTextNode(entry, ctx);
}

function buildTextNode(expr: IrExpr, ctx: EvalContext): TextBranchFn {
  switch (expr[0]) {
    case OP_VAR1: {
      const l0 = expr[1];
      const name = expr[2];
      const l1 = expr[3];

      return (values) => l0 + readPlainArg(values, name, false) + l1;
    }

    case OP_VAR2: {
      const l0 = expr[1];
      const a0 = expr[2];
      const l1 = expr[3];
      const a1 = expr[4];
      const l2 = expr[5];

      return (values) => l0 + readPlainArg(values, a0, false) + l1 + readPlainArg(values, a1, false) + l2;
    }

    case OP_POUND1: {
      const l0 = expr[1];
      const l1 = expr[2];
      const loc = localeOf(ctx);

      return (_values, pv) => (pv === undefined ? l0 + l1 : l0 + formatDefaultNumber(loc, pv) + l1);
    }

    case OP_ARG: {
      const name = expr[1];

      return (values) => readPlainArg(values, name, false);
    }

    case OP_NUM: {
      const name = expr[1];
      const styleIdx = expr[2];

      if (styleIdx === undefined) {
        const loc = localeOf(ctx);

        return (values) => formatDefaultNumber(loc, readValueArg(values, name, "number"));
      }

      const slot = isSlotKeyed(ctx, "number", ctx.ns?.[styleIdx])
        ? resolveBoundNumber(ctx, styleIdx)
        : undefined;

      return (values) =>
        formatCachedNumber(slot ?? resolveBoundNumber(ctx, styleIdx), readValueArg(values, name, "number"));
    }

    case OP_DATE:
    case OP_TIME: {
      const name = expr[1];
      const styleIdx = expr[2];
      const isTime = expr[0] === OP_TIME;
      const style = styleIdx === undefined ? undefined : (isTime ? ctx.ts : ctx.ds)?.[styleIdx];
      const slot =
        style === undefined || isSlotKeyed(ctx, "dateTime", style)
          ? resolveBoundDateTimeSlot(ctx, styleIdx, isTime)
          : undefined;

      return (values) =>
        formatCachedDateTime(
          slot ?? resolveBoundDateTimeSlot(ctx, styleIdx, isTime),
          readValueArg(values, name, "Date")
        );
    }

    case OP_SELECT:
    case OP_TAG:
      return (values) => evalText(expr, ctx, values);

    case OP_PLURAL:
    case OP_ORDINAL: {
      const name = expr[1];
      const exactRaw = expr[2];
      const catsRaw = expr[3];
      const other = buildTextEntry(expr[4], ctx);
      const offset = expr[5] ?? 0;
      const isOrdinal = expr[0] === OP_ORDINAL;
      const loc = localeOf(ctx);

      let exact: Record<string, TextBranchFn> | undefined;
      if (exactRaw !== 0) {
        exact = emptyBranchMap();
        for (const [k, v] of Object.entries(exactRaw)) {
          exact[k] = buildTextEntry(v, ctx);
        }
      }

      let cats: Record<string, TextBranchFn> | undefined;
      if (catsRaw !== 0) {
        cats = emptyBranchMap();
        for (const [k, v] of Object.entries(catsRaw)) {
          cats[k] = buildTextEntry(v, ctx);
        }
      }

      return (values) => {
        const raw = readValueArg(values, name, "number");
        const adjusted = offset === 0 ? Number(raw) : Number(raw) - offset;

        if (exact !== undefined) {
          // SAFETY: `exact` has null prototype, so indexing by string/number/bigint hits only compiled exact keys.
          const hit = exact[raw as string | number];

          if (hit !== undefined) {
            return hit(values, adjusted);
          }
        }

        const branch = cats?.[selectPluralCategory(loc, adjusted, isOrdinal)] ?? other;

        return branch(values, adjusted);
      };
    }

    case OP_SEQ: {
      const parts = expr[1];
      const loc = localeOf(ctx);
      const compiled: Array<string | TextBranchFn> = [];

      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];

        if (typeof part === "string") {
          compiled.push(part);
        } else if (part === 0) {
          compiled.push((_values, pv) => (pv === undefined ? "" : formatDefaultNumber(loc, pv)));
        } else if (part !== undefined) {
          compiled.push(buildTextNode(part, ctx));
        }
      }

      // Fuse the dominant 2- and 3-part sequences into straight-line concatenation with zero loop overhead.
      if (compiled.length === 2) {
        const p0 = compiled[0];
        const p1 = compiled[1];

        if (typeof p0 === "string" && typeof p1 === "function") {
          return (values, pv) => p0 + p1(values, pv);
        }

        if (typeof p0 === "function" && typeof p1 === "string") {
          return (values, pv) => p0(values, pv) + p1;
        }
      } else if (compiled.length === 3) {
        const p0 = compiled[0];
        const p1 = compiled[1];
        const p2 = compiled[2];

        if (typeof p0 === "string" && typeof p1 === "function" && typeof p2 === "string") {
          return (values, pv) => p0 + p1(values, pv) + p2;
        }
      }

      return (values, pv) => {
        let out = "";
        for (let i = 0; i < compiled.length; i += 1) {
          const step = compiled[i];

          if (typeof step === "string") {
            out += step;
          } else if (step !== undefined) {
            out += step(values, pv);
          }
        }

        return out;
      };
    }
  }
}

/**
 * Pre-compile a structured IR expression for plain-text `t` / `t.from` calls, eliminating per-call opcode dispatch,
 * sequence loops, and rich-mode branch checks.
 *
 * @param expr - The compiled IR expression.
 * @param ctx - The locale/zone/formats formatting context.
 * @returns A specialized plain-text evaluator closure.
 */
export function buildTextEvaluator(expr: IrExpr, ctx: EvalContext): TextEvaluator {
  const fn = buildTextNode(expr, ctx);

  return (values) => fn(values, undefined);
}

/**
 * Evaluate a compiled expression to plain text. Never invokes function values: a tag's renderer, given or not, is
 * missing (`MissingValueError`), and any other value given for a tag is of the wrong type (`InvalidValueTypeError`).
 *
 * @param expr - The compiled IR expression.
 * @param ctx - The locale/zone/formats formatting context.
 * @param values - The caller's argument values.
 * @returns The formatted string.
 */
export function evalText(expr: IrExpr, ctx: EvalContext, values: RichValues<string>): string {
  const res = evalNode<string, never>(expr, ctx, values, undefined, undefined);

  return typeof res === "string" ? res : "";
}

/**
 * Evaluate a compiled expression in rich mode, supporting both `<T>`'s positional elements (zero per-element
 * closures) and named `FormatXMLElementFn` tag renderers in `values`.
 *
 * @template R - Rendered element type (e.g. `ReactNode`).
 * @template E - Element type stored in `elements` (e.g. `ReactElement`).
 * @param entry - The compiled IR entry.
 * @param ctx - The locale/zone/formats formatting context.
 * @param values - Argument values and optional named tag renderers.
 * @param elements - Optional positional elements array from `<T>`.
 * @param renderTag - Optional positional tag renderer paired with `elements`.
 * @returns A single string, a single `R`, or an array of merged `string | R` chunks.
 */
export function evalRich<R, E = never>(
  entry: IrEntry,
  ctx: EvalContext,
  values: RichValues<R>,
  elements?: ReadonlyArray<E>,
  renderTag?: PositionalTagRenderer<E, R>
): string | R | Array<string | R> {
  if (typeof entry === "string") {
    return entry;
  }

  const rich: RichTagContext<E, R> =
    elements !== undefined && renderTag !== undefined ? { elements, renderTag } : NAMED_RICH;
  const res = evalNode(entry, ctx, values, undefined, rich);

  if (res === EMPTY_PARTS) {
    return "";
  }

  if (typeof res === "string" || res.length !== 1) {
    return res;
  }

  // SAFETY: `res` has exactly one element, so index 0 is that part; a renderer's own `undefined` stays one, which a
  // narrowing check would turn back into the list. intl-messageformat's `format` returns a single part as itself.
  return res[0] as string | R;
}

/**
 * Evaluate a single compiled `IrEntry` against explicit style pools, locale, zone and formats. Used by
 * `compileCatalog`'s dry-format so build-time validation runs through the runtime's own evaluator.
 *
 * @template R - Rendered element type.
 * @param entry - The JSON-round-tripped IR entry.
 * @param styles - The JSON-round-tripped typed style pools referenced by `entry`.
 * @param locale - Locale to format in.
 * @param timeZone - IANA time zone.
 * @param formats - Resolved formats.
 * @param values - Sample values and tag renderers.
 * @returns The formatted output.
 */
export function formatEntry<R>(
  entry: IrEntry,
  styles: CatalogStyles | undefined,
  locale: string,
  timeZone: string,
  formats: ResolvedFormats,
  values: RichValues<R>
): string | R | Array<string | R> {
  return evalRich(entry, makeEvalContext(styles, locale, timeZone, formats), values);
}
