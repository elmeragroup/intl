// The formatter: next-intl's `createFormatter` (v4.14.9) for one IntlInstance, on the process-wide Intl caches in
// icu-cache.ts. Same methods, overloads, fallbacks and relative-time units; `relativeTime` takes its `now` explicitly.
//
// The relative-time unit thresholds and rounding are copied from next-intl's createFormatter.tsx.
// MIT License. Copyright (c) 2024 Jan Amann. Permission is hereby granted, free of charge, to any person obtaining a
// copy of this software and associated documentation files (the "Software"), to deal in the Software without
// restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,
// and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to
// the following conditions: The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
// SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
import type { NumberStyle } from "./catalog";
import type { EvalContext, RelativeTimeFormatOptions, ResolvedFormats } from "./icu-cache";
import {
  cachedDateTimeFormat,
  cachedListFormat,
  cachedNumberFormat,
  cachedRelativeTimeFormat,
  formatDefaultNumber,
  isStyleKeyed,
  localeOf,
  resolveBoundDateTime,
  setBounded,
} from "./icu-cache";

/** Options of `relativeTime`: next-intl's, with `now` required. */
export type RelativeTimeOptions = {
  /** The point in time `date` is phrased against. */
  readonly now: number | Date;
  /** A fixed unit; by default the largest that fits. */
  readonly unit?: Intl.RelativeTimeFormatUnit;
  /** The numbering system digits render in (`"arab"`). */
  readonly numberingSystem?: string;
  /** `long` (default), `short` or `narrow`. */
  readonly style?: Intl.RelativeTimeFormatStyle;
};

/**
 * Formats values in the instance's locale and zone, as next-intl's `useFormatter()` does. A named format is looked up
 * in the configured `formats` only; a name that is not there, or options `Intl` rejects, call `onError` and render
 * next-intl's fallback (`String(value)`).
 */
export type Format = {
  /**
   * Format a date or time in the configured zone, unless the options set their own.
   *
   * @param value - The date; a number is a UTC timestamp.
   * @param options - `Intl.DateTimeFormat` options.
   * @returns The formatted date.
   */
  dateTime(value: Date | number, options?: Intl.DateTimeFormatOptions): string;
  /**
   * Format a date or time with a named `dateTime` format, merged with `options`.
   *
   * @param value - The date; a number is a UTC timestamp.
   * @param format - The name of a configured `dateTime` format.
   * @param options - Options that override the named format's.
   * @returns The formatted date.
   */
  dateTime(value: Date | number, format?: string, options?: Intl.DateTimeFormatOptions): string;
  /**
   * Format a date range in the configured zone, unless the options set their own.
   *
   * @param start - The range's start; a number is a UTC timestamp.
   * @param end - The range's end; a number is a UTC timestamp.
   * @param options - `Intl.DateTimeFormat` options.
   * @returns The formatted range.
   */
  dateTimeRange(start: Date | number, end: Date | number, options?: Intl.DateTimeFormatOptions): string;
  /**
   * Format a date range with a named `dateTime` format, merged with `options`.
   *
   * @param start - The range's start; a number is a UTC timestamp.
   * @param end - The range's end; a number is a UTC timestamp.
   * @param format - The name of a configured `dateTime` format.
   * @param options - Options that override the named format's.
   * @returns The formatted range.
   */
  dateTimeRange(
    start: Date | number,
    end: Date | number,
    format?: string,
    options?: Intl.DateTimeFormatOptions
  ): string;
  /**
   * Format a number.
   *
   * @param value - The number.
   * @param options - `Intl.NumberFormat` options.
   * @returns The formatted number.
   */
  number(value: number | bigint, options?: NumberStyle): string;
  /**
   * Format a number with a named `number` format, merged with `options`.
   *
   * @param value - The number.
   * @param format - The name of a configured `number` format.
   * @param options - Options that override the named format's.
   * @returns The formatted number.
   */
  number(value: number | bigint, format?: string, options?: NumberStyle): string;
  /**
   * Phrase a date relative to `now` ("2 hours ago", "in 3 days"), in the largest unit that fits.
   *
   * @param date - The date; a number is a UTC timestamp.
   * @param now - The point in time it is phrased against.
   * @returns The phrase.
   */
  relativeTime(date: Date | number, now: Date | number): string;
  /**
   * Phrase a date relative to `options.now`.
   *
   * @param date - The date; a number is a UTC timestamp.
   * @param options - `now`, and optionally a fixed unit, numbering system and style.
   * @returns The phrase.
   */
  relativeTime(date: Date | number, options: RelativeTimeOptions): string;
  /**
   * Join texts into a list ("a, b, and c").
   *
   * @param values - The items.
   * @param options - `Intl.ListFormat` options.
   * @returns The list.
   */
  list(values: Iterable<string>, options?: Intl.ListFormatOptions): string;
  /**
   * Join texts into a list with a named `list` format, merged with `options`.
   *
   * @param values - The items.
   * @param format - The name of a configured `list` format.
   * @param options - Options that override the named format's.
   * @returns The list.
   */
  list(values: Iterable<string>, format?: string, options?: Intl.ListFormatOptions): string;
};

/** A formatter method named a format the configured `formats` do not have (next-intl's `MISSING_FORMAT`). */
export class FormatNotFound extends Error {
  /** The error's tag. */
  readonly _tag = "FormatNotFound" as const;
  /** The `formats` kind looked in. */
  readonly kind: "dateTime" | "number" | "list";
  /** The name. */
  readonly format: string;

  /**
   * Name the missing format.
   *
   * @param kind - The `formats` kind looked in.
   * @param format - The name.
   */
  constructor(kind: "dateTime" | "number" | "list", format: string) {
    super(`Format \`${format}\` is not available in formats.${kind}.`);
    this.kind = kind;
    this.format = format;
  }
}

function describeCause(cause: unknown): string {
  try {
    return String(cause instanceof Error ? cause.message : cause);
  } catch {
    return "unknown error";
  }
}

/** `Intl` rejected a formatter call's value or options (next-intl's `FORMATTING_ERROR`). */
export class FormatFailed extends Error {
  /** The error's tag. */
  readonly _tag = "FormatFailed" as const;
  /** The formatter method. */
  readonly method: keyof Format;
  /** What `Intl` threw. */
  override readonly cause: unknown;

  /**
   * Wrap what `Intl` threw.
   *
   * @param method - The formatter method.
   * @param cause - What `Intl` threw.
   */
  constructor(method: keyof Format, cause: unknown) {
    super(`format.${method} failed: ${describeCause(cause)}`);
    this.method = method;
    this.cause = cause;
  }
}

/** An instance's error reporter: its `onError`, or the default. */
export type Report = (error: Error, key: string) => void;

// Spread and read through `?.`, so an untyped caller's `null` options or `null` zone format in the configured zone, as
// the previous release did.
function zonedOptions(
  options: Readonly<Intl.DateTimeFormatOptions> | undefined,
  timeZone: string
): Intl.DateTimeFormatOptions {
  return {
    ...options,
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- next-intl's applyTimeZone treats an empty zone as unset
    timeZone: options?.timeZone || timeZone,
  };
}

// The formatter's one failure boundary (next-intl's getFormattedValue). A missing named style reports and falls back
// before the try, so a throwing `onError` propagates once instead of being caught and re-reported as `FormatFailed`;
// every formatting path (the default, a cached named style, inline options) then runs inside the one catch, and the
// fallback (such as dateTimeRange's pair of dateTime calls) runs outside it.
type FormatCall<O extends object, F> = {
  readonly method: keyof Format;
  readonly kind: FormatNotFound["kind"];
  /** The instance's formats, which say whether a named style's formatter may be remembered. */
  readonly formats: ResolvedFormats;
  readonly styles: Readonly<Record<string, Readonly<O>>>;
  readonly cache: () => Map<string, F>;
  readonly build: (options: Readonly<O> | undefined) => F;
  readonly apply: (formatter: F) => string;
  /** Formats with no options at all; defaults to `apply(build(undefined))`. */
  readonly formatDefault?: () => string;
  readonly fallback: () => string;
};

function formatted<O extends object, F>(
  call: FormatCall<O, F>,
  formatOrOptions: string | O | undefined,
  overrides: O | undefined,
  report: Report
): string {
  const key = `format.${call.method}`;
  let named: string | undefined;
  let base: Readonly<O> | undefined;

  if (typeof formatOrOptions === "string") {
    // Own keys only, so a name like `toString` is missing rather than Object.prototype's.
    if (!Object.hasOwn(call.styles, formatOrOptions)) {
      report(new FormatNotFound(call.kind, formatOrOptions), key);

      return call.fallback();
    }

    named = formatOrOptions;
    base = call.styles[formatOrOptions];
  } else {
    base = formatOrOptions;
  }

  try {
    // Spread even with no base, as the previous release did: the formatter reads the overrides' own options as they
    // are now, never an inherited one, and an untyped caller's `null` overrides as none.
    if (overrides !== undefined) {
      return call.apply(call.build({ ...base, ...overrides }));
    }

    if (named !== undefined) {
      const cache = call.cache();
      let formatter = cache.get(named);

      if (formatter === undefined) {
        formatter = call.build(base);

        // A style with an option value no key stands for (an untyped caller's array) is read afresh on every call.
        if (isStyleKeyed(call.formats, call.kind, named)) {
          cache.set(named, formatter);
        }
      }

      return call.apply(formatter);
    }

    return base === undefined && call.formatDefault !== undefined
      ? call.formatDefault()
      : call.apply(call.build(base));
  } catch (error) {
    report(new FormatFailed(call.method, error), key);

    return call.fallback();
  }
}

function zonedDateTime(
  ctx: EvalContext
): (options: Readonly<Intl.DateTimeFormatOptions> | undefined) => Intl.DateTimeFormat {
  return (options) => cachedDateTimeFormat(ctx.locale, zonedOptions(options, ctx.timeZone));
}

function runDateTime(
  ctx: EvalContext,
  report: Report,
  value: Date | number,
  formatOrOptions: string | Intl.DateTimeFormatOptions | undefined,
  overrides: Intl.DateTimeFormatOptions | undefined
): string {
  return formatted(
    {
      method: "dateTime",
      kind: "dateTime",
      formats: ctx.formats,
      styles: ctx.formats.named.dateTime,
      cache: () => (ctx.namedDate ??= new Map<string, Intl.DateTimeFormat>()),
      build: zonedDateTime(ctx),
      apply: (dtf) => dtf.format(value),
      formatDefault: () => resolveBoundDateTime(ctx, undefined, false).dtf.format(value),
      fallback: () => String(value),
    },
    formatOrOptions,
    overrides,
    report
  );
}

function runDateTimeRange(
  ctx: EvalContext,
  report: Report,
  start: Date | number,
  end: Date | number,
  formatOrOptions: string | Intl.DateTimeFormatOptions | undefined,
  overrides: Intl.DateTimeFormatOptions | undefined
): string {
  return formatted(
    {
      method: "dateTimeRange",
      kind: "dateTime",
      formats: ctx.formats,
      styles: ctx.formats.named.dateTime,
      cache: () => (ctx.namedDate ??= new Map<string, Intl.DateTimeFormat>()),
      build: zonedDateTime(ctx),
      apply: (dtf) => dtf.formatRange(start, end),
      formatDefault: () => resolveBoundDateTime(ctx, undefined, false).dtf.formatRange(start, end),
      fallback: () =>
        `${runDateTime(ctx, report, start, undefined, undefined)}\u2009–\u2009${runDateTime(ctx, report, end, undefined, undefined)}`,
    },
    formatOrOptions,
    overrides,
    report
  );
}

function runNumber(
  ctx: EvalContext,
  report: Report,
  value: number | bigint,
  formatOrOptions: string | NumberStyle | undefined,
  overrides: NumberStyle | undefined
): string {
  return formatted(
    {
      method: "number",
      kind: "number",
      formats: ctx.formats,
      styles: ctx.formats.named.number,
      cache: () => (ctx.namedNum ??= new Map<string, Intl.NumberFormat>()),
      build: (opts) => cachedNumberFormat(ctx.locale, opts),
      apply: (nf) => nf.format(value),
      formatDefault: () => formatDefaultNumber(localeOf(ctx), value),
      fallback: () => String(value),
    },
    formatOrOptions,
    overrides,
    report
  );
}

function runRelativeTime(
  ctx: EvalContext,
  report: Report,
  date: Date | number,
  nowOrOptions: Date | number | RelativeTimeOptions
): string {
  // Inside the try, as in next-intl: an untyped call without `now` reports and falls back.
  try {
    const { now, unit, numberingSystem, style } =
      typeof nowOrOptions === "number" || nowOrOptions instanceof Date ? { now: nowOrOptions } : nowOrOptions;
    // `new Date(...).getTime()` applies ECMA-262 TimeClip: truncates fractional ms toward zero and clips out-of-range
    // timestamps to NaN so Intl rejects them as RangeError, matching next-intl verbatim.
    const seconds = (new Date(date).getTime() - new Date(now).getTime()) / 1000;
    const resolvedUnit = unit ?? unitFor(seconds);
    // `numeric: "auto"` says "yesterday" only for whole days, so a rounded value across a day boundary would lie;
    // next-intl keeps "auto" for seconds alone, where it gives "now".
    const numeric = resolvedUnit === "second" ? "auto" : "always";
    const rtf = relativeTimeFormat(ctx, numeric, style, numberingSystem);

    return rtf.format(Math.round(seconds / UNIT_SECONDS[resolvedUnit]), resolvedUnit);
  } catch (error) {
    report(new FormatFailed("relativeTime", error), "format.relativeTime");

    return String(date);
  }
}

// The most `format.relativeTime` formatters with a style or numbering system one context remembers.
const MAX_STYLED_RELATIVE = 16;

// The context keeps the formatters with neither style nor numbering system by `numeric`, and a few recent ones with
// either by `numeric`, style and numbering system, so a repeated call skips the process-wide cache key. Only text (or
// no) style and numbering system are remembered: `Intl` converts any other value itself on every call, and an untyped
// caller's array may change between calls.
function relativeTimeFormat(
  ctx: EvalContext,
  numeric: "auto" | "always",
  style: Intl.RelativeTimeFormatStyle | undefined,
  numberingSystem: string | undefined
): Intl.RelativeTimeFormat {
  if (style === undefined && numberingSystem === undefined) {
    return ((ctx.relDef ??= {})[numeric] ??= cachedRelativeTimeFormat(ctx.locale, { numeric }));
  }

  const options: RelativeTimeFormatOptions = { style, numberingSystem, numeric };

  if (!isTextOrUnset(style) || !isTextOrUnset(numberingSystem)) {
    return cachedRelativeTimeFormat(ctx.locale, options);
  }

  const styled = (ctx.relStyled ??= new Map<string, Intl.RelativeTimeFormat>());
  const key = styledRelativeKey(numeric, style, numberingSystem);
  let rtf = styled.get(key);

  if (rtf === undefined) {
    rtf = cachedRelativeTimeFormat(ctx.locale, options);
    setBounded(styled, key, rtf, MAX_STYLED_RELATIVE);
  }

  return rtf;
}

// One key per (numeric, style, numbering system), each text or unset: the style's length ends where it does, and a
// tag tells an unset value from any text.
function styledRelativeKey(
  numeric: "auto" | "always",
  style: string | undefined,
  numberingSystem: string | undefined
): string {
  const head = numeric === "auto" ? "A" : "L";
  const styleKey = style === undefined ? "u" : `${String(style.length)}:${style}`;
  const systemKey = numberingSystem === undefined ? "u" : `s${numberingSystem}`;

  return head + styleKey + systemKey;
}

function isTextOrUnset(value: string | undefined): boolean {
  return value === undefined || typeof value === "string";
}

// next-intl's fallback, `String(values)` verbatim ("[object Set]" for a Set), or empty when that throws too: an array
// whose element getter threw while it was read throws again from its `join`, past the error boundary.
function listFallback(values: Iterable<string>): string {
  try {
    // oxlint-disable-next-line typescript/no-base-to-string -- next-intl's fallback is String(values) verbatim: "[object Set]" for a Set
    return String(values);
  } catch {
    return "";
  }
}

function runList(
  ctx: EvalContext,
  report: Report,
  values: Iterable<string>,
  formatOrOptions: string | Intl.ListFormatOptions | undefined,
  overrides: Intl.ListFormatOptions | undefined
): string {
  // Materialize `values` before resolving options (matching next-intl's evaluation order when an iterator mutates
  // the options object), while catching non-iterables, `undefined`, and throwing iterators inside `FormatFailed`.
  let items: ReadonlyArray<string>;
  try {
    items = [...values];
  } catch (cause) {
    report(new FormatFailed("list", cause), "format.list");

    return listFallback(values);
  }

  return formatted(
    {
      method: "list",
      kind: "list",
      formats: ctx.formats,
      styles: ctx.formats.named.list,
      cache: () => (ctx.namedList ??= new Map<string, Intl.ListFormat>()),
      build: (opts) => cachedListFormat(ctx.locale, opts),
      apply: (lf) => lf.format(items),
      fallback: () => listFallback(values),
    },
    formatOrOptions,
    overrides,
    report
  );
}

/**
 * The formatter for one instance's bound locale, zone and formats.
 *
 * @param ctx - Bound locale, zone and formats execution context.
 * @param report - The instance's error reporter; the key is the method (`format.dateTime`).
 * @returns The formatter.
 */
export function createFormat(ctx: EvalContext, report: Report): Format {
  return {
    dateTime: (
      value: Date | number,
      formatOrOptions?: string | Intl.DateTimeFormatOptions,
      overrides?: Intl.DateTimeFormatOptions
    ) => runDateTime(ctx, report, value, formatOrOptions, overrides),
    dateTimeRange: (
      start: Date | number,
      end: Date | number,
      formatOrOptions?: string | Intl.DateTimeFormatOptions,
      overrides?: Intl.DateTimeFormatOptions
    ) => runDateTimeRange(ctx, report, start, end, formatOrOptions, overrides),
    number: (value: number | bigint, formatOrOptions?: string | NumberStyle, overrides?: NumberStyle) =>
      runNumber(ctx, report, value, formatOrOptions, overrides),
    relativeTime: (date: Date | number, nowOrOptions: Date | number | RelativeTimeOptions) =>
      runRelativeTime(ctx, report, date, nowOrOptions),
    list: (
      values: Iterable<string>,
      formatOrOptions?: string | Intl.ListFormatOptions,
      overrides?: Intl.ListFormatOptions
    ) => runList(ctx, report, values, formatOrOptions, overrides),
  };
}

const SECOND = 1;
const MINUTE = SECOND * 60;
const HOUR = MINUTE * 60;
const DAY = HOUR * 24;
const WEEK = DAY * 7;
// next-intl's approximation.
const MONTH = DAY * (365 / 12);
const QUARTER = MONTH * 3;
const YEAR = DAY * 365;

const UNIT_SECONDS = {
  second: SECOND,
  seconds: SECOND,
  minute: MINUTE,
  minutes: MINUTE,
  hour: HOUR,
  hours: HOUR,
  day: DAY,
  days: DAY,
  week: WEEK,
  weeks: WEEK,
  month: MONTH,
  months: MONTH,
  quarter: QUARTER,
  quarters: QUARTER,
  year: YEAR,
  years: YEAR,
} as const satisfies Record<Intl.RelativeTimeFormatUnit, number>;

function unitFor(seconds: number): Intl.RelativeTimeFormatUnit {
  const abs = Math.abs(seconds);

  if (abs < MINUTE) {
    return "second";
  }

  if (abs < HOUR) {
    return "minute";
  }

  if (abs < DAY) {
    return "hour";
  }

  if (abs < WEEK) {
    return "day";
  }

  if (abs < MONTH) {
    return "week";
  }

  if (abs < YEAR) {
    return "month";
  }

  return "year";
}
