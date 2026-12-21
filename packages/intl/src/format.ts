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
import type {
  EvalContext,
  Formatter,
  FormatterOptions,
  RelativeTimeFormatOptions,
  StyleKind,
} from "./icu-cache";
import { contextFormatter, isPrimitive, ownValue } from "./icu-cache";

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
  readonly kind: StyleKind;
  /** The name. */
  readonly format: string;

  /**
   * Name the missing format.
   *
   * @param kind - The `formats` kind looked in.
   * @param format - The name.
   */
  constructor(kind: StyleKind, format: string) {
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

// The `Intl` formatter each kind of named style configures.
const FORMATTER_KINDS = { dateTime: "DateTimeFormat", number: "NumberFormat", list: "ListFormat" } as const;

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

/**
 * The formatter for one instance's bound locale, zone and formats.
 *
 * @param ctx - Bound locale, zone and formats execution context.
 * @param report - The instance's error reporter; the key is the method (`format.dateTime`).
 * @returns The formatter.
 */
export function createFormat(ctx: EvalContext, report: Report): Format {
  // The formatter's one failure boundary (next-intl's getFormattedValue). A missing named style reports and falls back
  // before the try, so a throwing `onError` propagates once instead of being caught and re-reported as `FormatFailed`;
  // the fallback (such as dateTimeRange's pair of dateTime calls) runs outside it.
  const styled = <K extends StyleKind>(
    method: keyof Format,
    kind: K,
    nameOrOptions: string | FormatterOptions | undefined,
    overrides: FormatterOptions | undefined,
    apply: (formatter: Formatter<(typeof FORMATTER_KINDS)[K]>) => string,
    fallback: () => string
  ): string => {
    const named = typeof nameOrOptions === "string";
    // Own keys only, so a name like `toString` is missing rather than Object.prototype's.
    const base = named ? ownValue(ctx.formats[kind], nameOrOptions) : nameOrOptions;

    if (named && base === undefined) {
      report(new FormatNotFound(kind, nameOrOptions), `format.${method}`);

      return fallback();
    }

    try {
      return apply(
        contextFormatter(
          ctx,
          FORMATTER_KINDS[kind],
          // Only a named style or no options at all is known by a key; `:` keeps the names apart from a message's keys.
          overrides === undefined && (named || base === undefined)
            ? `:${named ? nameOrOptions : ""}`
            : undefined,
          () => {
            // Spread even with no base, as the previous release did: the formatter reads the overrides' own options as
            // they are now, never an inherited one, and an untyped caller's `null` overrides as none.
            const options: Intl.DateTimeFormatOptions | undefined =
              overrides === undefined ? base : { ...base, ...overrides };

            return kind === "dateTime"
              ? {
                  ...options,
                  // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- next-intl's applyTimeZone treats an empty zone as unset
                  timeZone: options?.timeZone || ctx.timeZone,
                }
              : options;
          }
        )
      );
    } catch (error) {
      report(new FormatFailed(method, error), `format.${method}`);

      return fallback();
    }
  };

  const dateTime = (
    value: Date | number,
    formatOrOptions?: string | Intl.DateTimeFormatOptions,
    overrides?: Intl.DateTimeFormatOptions
  ): string =>
    styled(
      "dateTime",
      "dateTime",
      formatOrOptions,
      overrides,
      ({ text }) => text(value),
      () => String(value)
    );

  return {
    dateTime,
    dateTimeRange: (
      start: Date | number,
      end: Date | number,
      formatOrOptions?: string | Intl.DateTimeFormatOptions,
      overrides?: Intl.DateTimeFormatOptions
    ) =>
      styled(
        "dateTimeRange",
        "dateTime",
        formatOrOptions,
        overrides,
        ({ intl }) => intl.formatRange(start, end),
        () => `${dateTime(start)}\u2009–\u2009${dateTime(end)}`
      ),
    number: (value: number | bigint, formatOrOptions?: string | NumberStyle, overrides?: NumberStyle) =>
      styled(
        "number",
        "number",
        formatOrOptions,
        overrides,
        ({ text }) => text(value),
        () => String(value)
      ),
    relativeTime: (date: Date | number, nowOrOptions: Date | number | RelativeTimeOptions) => {
      // Inside the try, as in next-intl: an untyped call without `now` reports and falls back.
      try {
        const { now, unit, numberingSystem, style } =
          typeof nowOrOptions === "number" || nowOrOptions instanceof Date
            ? { now: nowOrOptions }
            : nowOrOptions;
        // `new Date(...).getTime()` applies ECMA-262 TimeClip: truncates fractional ms toward zero and clips out-of-range
        // timestamps to NaN so Intl rejects them as RangeError, matching next-intl verbatim.
        const seconds = (new Date(date).getTime() - new Date(now).getTime()) / 1000;
        const resolvedUnit = unit ?? unitFor(seconds);
        // `numeric: "auto"` says "yesterday" only for whole days, so a rounded value across a day boundary would lie;
        // next-intl keeps "auto" for seconds alone, where it gives "now".
        const options: RelativeTimeFormatOptions = {
          numeric: resolvedUnit === "second" ? "auto" : "always",
          style,
          numberingSystem,
        };
        // `|` is no value and `:` starts one. `Intl` accepts no value holding either, and what it rejects is never
        // remembered, so no other options share a remembered key. It converts an untyped caller's object itself on every
        // call, so options with one have no key.
        const key =
          style === undefined && numberingSystem === undefined
            ? options.numeric
            : isPrimitive(style) && isPrimitive(numberingSystem)
              ? options.numeric +
                (style === undefined ? "|" : `:${style}`) +
                (numberingSystem === undefined ? "|" : `:${numberingSystem}`)
              : undefined;

        return contextFormatter(ctx, "RelativeTimeFormat", key, () => options).intl.format(
          Math.round(seconds / secondsIn(resolvedUnit)),
          resolvedUnit
        );
      } catch (error) {
        report(new FormatFailed("relativeTime", error), "format.relativeTime");

        return String(date);
      }
    },
    list: (
      values: Iterable<string>,
      formatOrOptions?: string | Intl.ListFormatOptions,
      overrides?: Intl.ListFormatOptions
    ) => {
      const fallback = () => listFallback(values);
      // Materialize `values` before resolving options (matching next-intl's evaluation order when an iterator mutates
      // the options object), while catching non-iterables, `undefined`, and throwing iterators inside `FormatFailed`.
      let items: ReadonlyArray<string>;
      try {
        items = [...values];
      } catch (cause) {
        report(new FormatFailed("list", cause), "format.list");

        return fallback();
      }

      return styled("list", "list", formatOrOptions, overrides, ({ intl }) => intl.format(items), fallback);
    },
  };
}

const MINUTE = 60;
const HOUR = MINUTE * 60;
const DAY = HOUR * 24;
const WEEK = DAY * 7;
// next-intl's approximation.
const MONTH = DAY * (365 / 12);
const YEAR = DAY * 365;

// By a unit's singular; `Intl` takes the plural (`days`) too.
const UNIT_SECONDS = {
  second: 1,
  minute: MINUTE,
  hour: HOUR,
  day: DAY,
  week: WEEK,
  month: MONTH,
  quarter: MONTH * 3,
  year: YEAR,
} as const satisfies Partial<Record<Intl.RelativeTimeFormatUnit, number>>;

function secondsIn(unit: Intl.RelativeTimeFormatUnit): number {
  return (
    ownValue(UNIT_SECONDS, unit) ??
    // An untyped caller's unknown unit has none, and `Intl` rejects it.
    // oxlint-disable-next-line typescript/no-unnecessary-type-conversion -- an untyped caller's unit may be no text at all
    ownValue(UNIT_SECONDS, String(unit).replace(/s$/u, "")) ??
    Number.NaN
  );
}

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
