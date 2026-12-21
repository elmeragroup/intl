// AST-to-IR lowering and deduplicated typed style tables for `compileCatalog`.
import { isDeepStrictEqual } from "node:util";

import type {
  IrBranchMap,
  IrDateTimeStyle,
  IrEntry,
  IrExpr,
  IrNumberOptions,
  IrNumberStyle,
  IrPart,
} from "@elmeragroup/intl/internal/catalog";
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
} from "@elmeragroup/intl/internal/catalog";

import type { MessageFormatElement } from "./icu-parse";
import { compareText } from "./po";

/** Deduplicated typed style pools for a catalog compilation, each style checked to ship through JSON unchanged. */
export type StyleTable = {
  /** Number styles indexed by `OP_NUM`. */
  readonly ns: Array<IrNumberStyle>;
  /** Date styles indexed by `OP_DATE`. */
  readonly ds: Array<IrDateTimeStyle>;
  /** Time styles indexed by `OP_TIME`. */
  readonly ts: Array<IrDateTimeStyle>;
  readonly nsIndex: Map<string, number>;
  readonly dsIndex: Map<string, number>;
  readonly tsIndex: Map<string, number>;
  /** Count of style candidates JSON would change (each is kept out of the pools). */
  codecFailures: number;
};

/**
 * Create an empty typed style table for a catalog or probe compilation.
 *
 * @returns A fresh style table.
 */
export function createStyleTable(): StyleTable {
  return {
    ns: [],
    ds: [],
    ts: [],
    nsIndex: new Map<string, number>(),
    dsIndex: new Map<string, number>(),
    tsIndex: new Map<string, number>(),
    codecFailures: 0,
  };
}

type JsonInspectable =
  | IrEntry
  | IrNumberStyle
  | IrDateTimeStyle
  | IrBranchMap
  | number
  | boolean
  | null
  | undefined;

// Whether JSON ships `value` as it is: strings (a lone surrogate included, which JSON escapes and parses back),
// finite numbers other than `-0`, booleans, `null`, and dense arrays and plain objects of them with no `toJSON` or
// `__proto__` key. A fresh IR or style value nearly always is, so only another takes the round-trip.
function isJsonExact(value: JsonInspectable): boolean {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- IR and style values are unions of primitives, arrays and option objects
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value) && !Object.is(value, -0);
    case "object":
      return value === null || isJsonExactObject(value);
    default:
      return false;
  }
}

function isJsonExactObject(value: Extract<JsonInspectable, object>): boolean {
  if ("toJSON" in value) {
    return false;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      // SAFETY: elements of `IrExpr` / `IrPart` arrays are `JsonInspectable`.
      if (!Object.hasOwn(value, i) || !isJsonExact(value[i] as JsonInspectable)) {
        return false;
      }
    }

    return true;
  }

  return (
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.entries(value).every(
      ([key, inner]) =>
        // SAFETY: own values of `IrBranchMap`, `IrNumberOptions` and `IrDateTimeStyle` are `JsonInspectable`.
        key !== "__proto__" && isJsonExact(inner as JsonInspectable)
    )
  );
}

/**
 * A value as the compiled catalog ships it on the wire, or `undefined` when JSON changes it (drops an `undefined`
 * field, turns `-0` into `0`, calls a `toJSON`).
 *
 * @template T - The value type.
 * @param value - The value to ship.
 * @returns `value` itself or its JSON copy, or `undefined`.
 */
function shipJson<T extends JsonInspectable>(value: T): T | undefined {
  if (isJsonExact(value)) {
    return value;
  }

  // SAFETY: JSON.stringify of IR (strings, numbers, arrays and plain objects of them) parses back to the same type;
  // any value JSON changes is exactly what the deep-equal check is there to catch.
  const shipped = JSON.parse(JSON.stringify(value)) as T;

  return isDeepStrictEqual(shipped, value) ? shipped : undefined;
}

function internStyle<T extends IrNumberStyle | IrDateTimeStyle>(
  pool: Array<T>,
  indices: Map<string, number>,
  style: T,
  table: StyleTable
): number {
  // Every candidate is checked before the lookup, not only a pool's first: a style JSON changes (a `-0` scale) shares
  // its JSON key with the one it becomes, so checking on insertion alone would pass or fail it by catalog order. The
  // check is one style's, never the pool's. A failed style stays out of the pools; its entry is dropped.
  const shipped = shipJson(style);

  if (shipped === undefined) {
    table.codecFailures += 1;

    return -1;
  }

  const key = styleKey(style);
  const existing = indices.get(key);

  if (existing !== undefined) {
    return existing;
  }

  const index = pool.length;
  pool.push(shipped);
  indices.set(key, index);

  return index;
}

/**
 * The key a style is deduplicated by: a named style by its name, an options object by its entries in key order, so two
 * skeletons that parse to the same options (`::+!` and `::sign-always`, tokens in either order) share one key.
 *
 * @param style - A style as the compiler ships it (`numberStyle` for a number argument's).
 * @returns Its key.
 */
export function styleKey(style: IrNumberStyle | IrDateTimeStyle): string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- style is either a named style string or a plain options object
  return typeof style === "string"
    ? `s:${style}`
    : `o:${JSON.stringify(Object.entries(style).toSorted(([a], [b]) => compareText(a, b)))}`;
}

/**
 * A number argument's style as the compiler ships it: a named style as written, a skeleton as the options it parses to
 * (`scale` included), without the fields it leaves undefined.
 *
 * @param style - The argument's style as parsed: a name, or a skeleton.
 * @returns The style.
 */
export function numberStyle(
  style: NonNullable<Extract<MessageFormatElement, { type: 2 }>["style"]>
): IrNumberStyle {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- FormatJS represents a named style as string and a skeleton as an object
  return typeof style === "string"
    ? style
    : // SAFETY: FormatJS NumberSkeleton.parsedOptions holds Intl.NumberFormatOptions plus optional `scale`.
      cleanOptions(style.parsedOptions as IrNumberOptions);
}

/**
 * A date or time argument's style as the compiler ships it: a named style as written, a skeleton as the options it
 * parses to, without the fields it leaves undefined.
 *
 * @param style - The argument's style as parsed: a name, or a skeleton.
 * @returns The style.
 */
export function dateTimeStyle(
  style: NonNullable<Extract<MessageFormatElement, { type: 3 | 4 }>["style"]>
): IrDateTimeStyle {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- FormatJS represents a named style as string and a skeleton as an object
  return typeof style === "string" ? style : cleanOptions(style.parsedOptions);
}

function cleanOptions<T extends object>(options: T): Readonly<T> {
  // SAFETY: filtering out undefined keys preserves the options shape, so JSON ships the options unchanged.
  return Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== undefined)
  ) as Readonly<T>;
}

const POSITIONAL_TAG = /^x(?:0|[1-9]\d*)$/u;

function encodeTagName(name: string): string | number {
  if (!POSITIONAL_TAG.test(name)) {
    return name;
  }

  const digits = name.slice(1);
  const index = Number(digits);

  // Only encode as a positional index when round-tripping through `Number` is lossless (keeps `<x9007199254740993>` exact).
  return Number.isSafeInteger(index) && String(index) === digits ? index : name;
}

// Merge adjacent literals and drop empty literals before selecting specialized opcodes.
function mergeLiterals(elements: ReadonlyArray<MessageFormatElement>): Array<MessageFormatElement> {
  const merged: Array<MessageFormatElement> = [];
  for (const element of elements) {
    if (element.type === 0) {
      if (element.value.length === 0) {
        continue;
      }

      const prev = merged.at(-1);

      if (prev?.type === 0) {
        merged[merged.length - 1] = { type: 0, value: prev.value + element.value };
      } else {
        merged.push(element);
      }
    } else {
      merged.push(element);
    }
  }

  return merged;
}

// A message of literals around at most two plain `{x}` arguments, or around one `#`, gets a fixed-arity opcode the
// evaluator runs without a sequence loop. One pass splits the literals at each placeholder.
function trySpecialize(merged: ReadonlyArray<MessageFormatElement>): IrExpr | undefined {
  const literals = [""];
  const holes: Array<Extract<MessageFormatElement, { readonly type: 1 | 7 }>> = [];
  for (const el of merged) {
    if (el.type === 0) {
      literals[literals.length - 1] += el.value;
    } else if (el.type === 1 || el.type === 7) {
      holes.push(el);
      literals.push("");
    } else {
      return undefined;
    }
  }

  const [l0 = "", l1 = "", l2 = ""] = literals;
  const [first, second] = holes;

  if (first === undefined || holes.length > 2) {
    return undefined;
  }

  if (holes.length === 1) {
    if (first.type === 7) {
      return [OP_POUND1, l0, l1];
    }

    return l0 === "" && l1 === "" ? [OP_ARG, first.value] : [OP_VAR1, l0, first.value, l1];
  }

  return first.type === 1 && second?.type === 1
    ? [OP_VAR2, l0, first.value, l1, second.value, l2]
    : undefined;
}

/**
 * Lower a parsed ICU AST into executable Catalog IR as a browser receives it, interning referenced styles into
 * `table`. The one lowering API for catalog entries and dry-format probes alike: IR that a failed style made (its
 * index is `-1`) or that JSON changes is never returned, so it can never be evaluated.
 *
 * @param elements - Parsed ICU AST elements.
 * @param table - Style table receiving deduplicated number/date/time styles.
 * @returns The IR as it ships through JSON, or `undefined` when a style or the entry does not survive JSON.
 */
export function compileEntry(
  elements: ReadonlyArray<MessageFormatElement>,
  table: StyleTable
): IrEntry | undefined {
  const failuresBefore = table.codecFailures;
  const ir = compileNodes(elements, table);

  return table.codecFailures === failuresBefore ? shipJson(ir) : undefined;
}

/**
 * Lower a parsed ICU AST into executable Catalog IR, interning referenced styles into `table`.
 *
 * @param elements - Parsed ICU AST elements.
 * @param table - Style table receiving deduplicated number/date/time styles.
 * @returns The compiled IR entry.
 */
function compileNodes(elements: ReadonlyArray<MessageFormatElement>, table: StyleTable): IrEntry {
  const merged = mergeLiterals(elements);

  if (merged.length === 0) {
    return "";
  }

  const [first] = merged;

  if (merged.length === 1 && first?.type === 0) {
    return first.value;
  }

  const specialized = trySpecialize(merged);

  if (specialized !== undefined) {
    return specialized;
  }

  if (merged.length === 1 && first !== undefined && first.type !== 0 && first.type !== 7) {
    return compileExpr(first, table);
  }

  const parts: Array<IrPart> = merged.map((el) => compilePart(el, table));

  return [OP_SEQ, parts];
}

function compilePart(element: MessageFormatElement, table: StyleTable): IrPart {
  if (element.type === 0) {
    return element.value;
  }

  if (element.type === 7) {
    return 0;
  }

  return compileExpr(element, table);
}

function compileExpr(
  element: Exclude<MessageFormatElement, { readonly type: 0 | 7 }>,
  table: StyleTable
): IrExpr {
  switch (element.type) {
    case 1:
      return [OP_ARG, element.value];

    case 2: {
      if (element.style === null || element.style === undefined) {
        return [OP_NUM, element.value];
      }

      return [OP_NUM, element.value, internStyle(table.ns, table.nsIndex, numberStyle(element.style), table)];
    }

    case 3:
    case 4: {
      const isTime = element.type === 4;
      const op = isTime ? OP_TIME : OP_DATE;

      if (element.style === null || element.style === undefined) {
        return [op, element.value];
      }

      const style = dateTimeStyle(element.style);
      const index = isTime
        ? internStyle(table.ts, table.tsIndex, style, table)
        : internStyle(table.ds, table.dsIndex, style, table);

      return [op, element.value, index];
    }

    case 5: {
      let other: IrEntry = "";
      const cases: Array<readonly [string, IrEntry]> = [];
      for (const [key, option] of Object.entries(element.options)) {
        const compiled = compileNodes(option.value, table);

        if (key === "other") {
          other = compiled;
        } else {
          cases.push([key, compiled]);
        }
      }

      return [OP_SELECT, element.value, Object.fromEntries(cases), other];
    }

    case 6: {
      let other: IrEntry = "";
      const exactEntries: Array<readonly [string, IrEntry]> = [];
      const catEntries: Array<readonly [string, IrEntry]> = [];
      for (const [key, option] of Object.entries(element.options)) {
        const compiled = compileNodes(option.value, table);

        if (key === "other") {
          other = compiled;
        } else if (key.startsWith("=")) {
          exactEntries.push([key.slice(1), compiled]);
        } else {
          catEntries.push([key, compiled]);
        }
      }

      const exact: IrBranchMap | 0 = exactEntries.length === 0 ? 0 : Object.fromEntries(exactEntries);
      const cats: IrBranchMap | 0 = catEntries.length === 0 ? 0 : Object.fromEntries(catEntries);
      const op = element.pluralType === "ordinal" ? OP_ORDINAL : OP_PLURAL;

      return element.offset === 0
        ? [op, element.value, exact, cats, other]
        : [op, element.value, exact, cats, other, element.offset];
    }

    case 8:
      return [OP_TAG, encodeTagName(element.value), compileNodes(element.children, table)];

    default: {
      const unhandled: never = element;

      return unhandled;
    }
  }
}
