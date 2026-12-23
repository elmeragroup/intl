// The runtime's parser-free ICU evaluator: compiles a catalog's IR tuples to closures, with no decode step and no
// dependency on intl-messageformat.
import type { CatalogStyles, IrBranchMap, IrEntry, IrPart } from "./catalog";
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
import type {
  EvalContext,
  Formatter,
  FormatterKind,
  FormatterOptions,
  ResolvedFormats,
  StylePool,
} from "./icu-cache";
import { contextFormatter, messageOptions } from "./icu-cache";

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

// One of the caller's values, read once. A message sees what the previous release passed intl-messageformat: an own
// enumerable property, except that rich mode (`<T>`) reads a plain `{x}` from any own property. A non-enumerable one (an
// `Error`'s `message`) is missing otherwise. The bag is never copied.
function readValue<R>(values: RichValues<R>, name: string, own = false): RichValues<R>[string] {
  if (own ? !Object.hasOwn(values, name) : !Object.prototype.propertyIsEnumerable.call(values, name)) {
    throw new MissingValueError(name);
  }

  return values[name];
}

function readPlainArg<R>(values: RichValues<R>, name: string, rich: boolean): string {
  const value = readValue(values, name, rich);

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
  const raw = readValue(values, name);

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

/** Positional tags as `<T>` renders them: each tag's element, and what renders it around the tag's chunks. */
type Rich<E, R> = {
  readonly elements: ReadonlyArray<E> | undefined;
  readonly renderTag: PositionalTagRenderer<E, R> | undefined;
};

// Never an empty list: that is `undefined`, no part at all.
type Parts<R> = [string | R, ...Array<string | R>];
type Output<R> = string | Parts<R> | undefined;

/**
 * A compiled entry: text, or the parts tags rendered it to, a list until the outermost boundary (`evalRich`), as
 * intl-messageformat keeps parts: a renderer's `[null]` or `[[a, b]]` is one opaque part, never unwrapped on its way into
 * a parent tag. `undefined` is no part at all (an empty branch or tag body, `<x0></x0>`), which a tag's renderer tells
 * from an argument that is `""`. Without `rich` it is text only, and any tag throws.
 */
export type Evaluator = <R, E>(values: RichValues<R>, pluralValue?: number, rich?: Rich<E, R>) => Output<R>;

// `part` after `out`, text joining the text it follows. The list is always one made here, never a renderer's own.
function join<R>(out: Output<R>, part: Output<R>): Output<R> {
  if (part === undefined) {
    return out;
  }

  if (out === undefined) {
    return part;
  }

  if (typeof out === "string" && typeof part === "string") {
    return out + part;
  }

  const parts: Parts<R> = typeof out === "string" ? [out] : out;

  for (const added of typeof part === "string" ? [part] : part) {
    append(parts, added);
  }

  return parts;
}

function append<R>(parts: Parts<R>, part: string | R): void {
  const last = parts.at(-1);

  if (typeof part === "string" && typeof last === "string") {
    parts[parts.length - 1] = last + part;
  } else {
    parts.push(part);
  }
}

// A sequence as its text up to the first argument or tag, that one, and the rest compiled likewise; text alone as itself.
function sequenceOf(parts: ReadonlyArray<IrPart>, ctx: EvalContext): string | Evaluator {
  let before = "";

  for (const [at, part] of parts.entries()) {
    if (typeof part !== "string") {
      return joined(before, evaluatorOf(part, ctx), sequenceOf(parts.slice(at + 1), ctx));
    }

    before += part;
  }

  return before;
}

function joined(before: string, evaluate: Evaluator, rest: string | Evaluator): Evaluator {
  return (values, pluralValue, rich) => {
    const part = evaluate(values, pluralValue, rich);
    const after = typeof rest === "string" ? rest : rest(values, pluralValue, rich);

    // Text on both sides joins as it is. Empty literal text is no part, unlike an argument that is `""`.
    return typeof part === "string" && typeof after === "string"
      ? before + part + after
      : join(join(before === "" ? undefined : before, part), rest === "" ? undefined : after);
  };
}

// Branches by key, in a map, so a key read from the caller's value finds only a branch.
function branchesOf(branches: IrBranchMap | 0, ctx: EvalContext): ReadonlyMap<string, Evaluator> | undefined {
  return branches === 0
    ? undefined
    : new Map(Object.entries(branches).map(([key, branch]) => [key, evaluatorOf(branch, ctx)]));
}

// An argument's formatter, resolved on its first use: a branch that is never taken builds none, and a value is read, and
// rejected, before its formatter. Not kept when the formats may change inside (`ResolvedFormats.keyed`).
function lazyFormatter<K extends FormatterKind>(
  ctx: EvalContext,
  kind: K,
  key: string,
  options: FormatterOptions | undefined
): () => Formatter<K> {
  let formatter: Formatter<K> | undefined;

  return () => {
    if (formatter !== undefined) {
      return formatter;
    }

    const resolved = contextFormatter(ctx, kind, key, () => options);

    if (ctx.formats.keyed) {
      formatter = resolved;
    }

    return resolved;
  };
}

/**
 * The evaluator of an entry, or of one part of a sequence, in a context. No opcode is read again when it runs.
 *
 * @param entry - The IR.
 * @param ctx - The context it formats in.
 * @returns The evaluator.
 */
export function evaluatorOf(entry: IrPart, ctx: EvalContext): Evaluator {
  if (typeof entry === "string") {
    return () => (entry === "" ? undefined : entry);
  }

  if (entry === 0) {
    const number = lazyFormatter(ctx, "NumberFormat", "", undefined);

    return (_values, pluralValue) => (pluralValue === undefined ? undefined : number().text(pluralValue));
  }

  switch (entry[0]) {
    case OP_SEQ:
    case OP_VAR1:
    case OP_VAR2:
    case OP_POUND1: {
      const sequence = sequenceOf(partsOf(entry), ctx);

      return typeof sequence === "string" ? evaluatorOf(sequence, ctx) : sequence;
    }

    case OP_ARG: {
      const [, name] = entry;

      return (values, _pluralValue, rich) => readPlainArg(values, name, rich !== undefined);
    }

    case OP_NUM: {
      const [, name, index] = entry;
      const options = messageOptions(ctx, "ns", index);
      const scale = options?.scale;
      const number = lazyFormatter(ctx, "NumberFormat", `ns${index}`, options);

      return (values) => {
        const raw = readValueArg(values, name, "number");

        // Unscaled, the value read reaches Intl unconverted, every digit of a decimal string kept.
        // oxlint-disable-next-line typescript/strict-boolean-expressions -- intl-messageformat scales only by a truthy `scale`: `null`, `0` and `NaN` leave the value as is
        return number().text(scale ? scaled(raw, scale) : raw);
      };
    }

    case OP_DATE:
    case OP_TIME: {
      const [op, name, index] = entry;
      const pool: StylePool = op === OP_DATE ? "ds" : "ts";
      const date = lazyFormatter(ctx, "DateTimeFormat", pool + index, messageOptions(ctx, pool, index));

      return (values) => {
        const raw = readValueArg(values, name, "Date");

        return date().text(raw);
      };
    }

    case OP_SELECT: {
      const [, name, branches, otherBranch] = entry;
      const cases = branchesOf(branches, ctx);
      const other = evaluatorOf(otherBranch, ctx);

      return (values, _pluralValue, rich) => {
        const raw = readValue(values, name);

        if (rich === undefined && typeof raw === "function") {
          throw new MissingValueError(name);
        }

        // A select resets the enclosing `#`, matching ICU / intl-messageformat.
        return (cases?.get(String(raw)) ?? other)(values, undefined, rich);
      };
    }

    case OP_PLURAL:
    case OP_ORDINAL: {
      const [op, name, exactBranches, categoryBranches, otherBranch, offset = 0] = entry;
      const exact = branchesOf(exactBranches, ctx);
      const categories = branchesOf(categoryBranches, ctx);
      const other = evaluatorOf(otherBranch, ctx);
      const type = op === OP_PLURAL ? "cardinal" : "ordinal";
      const rules = lazyFormatter(ctx, "PluralRules", type, { type });

      return (values, _pluralValue, rich) => {
        const raw = readValueArg(values, name, "number");
        // Exact matching uses the raw value before offset; category selection and `#` use `Number(value) - offset`.
        const adjusted = Number(raw) - offset;
        const branch = exact?.get(String(raw)) ?? categories?.get(rules().text(adjusted)) ?? other;

        return branch(values, adjusted, rich);
      };
    }

    case OP_TAG: {
      const [, tag, bodyEntry] = entry;
      const name = typeof tag === "number" ? `x${tag}` : tag;
      const body = evaluatorOf(bodyEntry, ctx);

      return (values, pluralValue, rich) => {
        // A tag's renderer is checked before its body runs, so an invalid outer tag calls none of its children's
        // renderers, as intl-messageformat rejects it first.
        const chunks = () => {
          const out = body(values, pluralValue, rich) ?? [];

          return typeof out === "string" ? [out] : out;
        };

        if (typeof tag === "number" && rich?.elements !== undefined && rich.renderTag !== undefined) {
          const element = rich.elements[tag];

          if (element === undefined) {
            throw new MissingValueError(name);
          }

          return renderedParts(rich.renderTag(element, tag, chunks()));
        }

        const render = readValue(values, name);

        if (typeof render !== "function") {
          throw new InvalidValueTypeError(name, "function", render);
        }

        // Text mode calls no renderer: a function it is given is missing, as an absent one.
        if (rich === undefined) {
          throw new MissingValueError(name);
        }

        return renderedParts(render(chunks()));
      };
    }
  }
}

// The parts of a specialized opcode's sequence.
function partsOf(
  entry: Extract<
    IrPart,
    readonly [typeof OP_SEQ | typeof OP_VAR1 | typeof OP_VAR2 | typeof OP_POUND1, ...ReadonlyArray<unknown>]
  >
): ReadonlyArray<IrPart> {
  switch (entry[0]) {
    case OP_SEQ:
      return entry[1];
    case OP_VAR1:
      return [entry[1], [OP_ARG, entry[2]], entry[3]];
    case OP_VAR2:
      return [entry[1], [OP_ARG, entry[2]], entry[3], [OP_ARG, entry[4]], entry[5]];
    case OP_POUND1:
      return [entry[1], 0, entry[2]];
  }
}

function renderedParts<R>(rendered: string | R | Array<string | R>): Parts<R> | undefined {
  if (!Array.isArray(rendered)) {
    return [rendered];
  }

  let parts: Parts<R> | undefined;

  for (const part of rendered) {
    if (parts === undefined) {
      parts = [part];
    } else {
      append<R>(parts, part);
    }
  }

  return parts;
}

function scaled(raw: string | number | bigint, scale: number): number | bigint {
  if (typeof raw !== "bigint") {
    return Number(raw) * scale;
  }

  if (!Number.isInteger(scale)) {
    throw new TypeError(
      `Cannot apply fractional scale ${scale} to bigint value. Scale must be an integer when formatting bigint.`
    );
  }

  return raw * BigInt(scale);
}

/**
 * Run an evaluator in text mode, which calls no function value: a tag's renderer, given or not, is missing
 * (`MissingValueError`), and any other value given for a tag is of the wrong type (`InvalidValueTypeError`).
 *
 * @param evaluator - The compiled entry.
 * @param values - The caller's argument values.
 * @returns The text.
 */
export function evalText(evaluator: Evaluator, values: RichValues<string>): string {
  const out = evaluator(values);

  return typeof out === "string" ? out : "";
}

/**
 * Run an evaluator in rich mode, with `<T>`'s positional elements (no closure per element) or named tag renderers in
 * `values`.
 *
 * @template R - Rendered element type (e.g. `ReactNode`).
 * @template E - Element type stored in `elements` (e.g. `ReactElement`).
 * @param evaluator - The compiled entry.
 * @param values - Argument values and optional named tag renderers.
 * @param elements - Optional positional elements from `<T>`.
 * @param renderTag - Optional positional tag renderer paired with `elements`.
 * @returns A single string, a single `R`, or a list of merged `string | R` chunks.
 */
export function evalRich<R, E = never>(
  evaluator: Evaluator,
  values: RichValues<R>,
  elements?: ReadonlyArray<E>,
  renderTag?: PositionalTagRenderer<E, R>
): string | R | Array<string | R> {
  const out = evaluator(values, undefined, { elements, renderTag }) ?? "";

  // intl-messageformat's `format` returns a single part as itself.
  return typeof out !== "string" && out.length === 1 ? out[0] : out;
}

/**
 * Run an evaluator with named tag renderers in `values`, for `t.rich`: its parts as they are, always a list.
 *
 * @template R - What a tag's renderer returns.
 * @param evaluator - The compiled entry.
 * @param values - Argument values and one renderer per tag name.
 * @returns The parts in order, adjacent text joined.
 */
export function evalParts<R>(evaluator: Evaluator, values: RichValues<R>): ReadonlyArray<string | R> {
  const out = evaluator<R, never>(values, undefined, { elements: undefined, renderTag: undefined }) ?? [];

  return typeof out === "string" ? [out] : out;
}

/**
 * Evaluate a single compiled `IrEntry` against explicit style pools, locale, zone and formats. Used by
 * `compileCatalog`'s dry-format so build-time validation runs through the runtime's own evaluator.
 *
 * @template R - Rendered element type.
 * @param entry - The IR entry, checked to ship through JSON unchanged.
 * @param styles - The typed style pools referenced by `entry`, each style checked to ship through JSON unchanged.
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
  return evalRich(evaluatorOf(entry, { locale, timeZone, formats, styles, formatters: {} }), values);
}
