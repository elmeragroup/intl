// Named styles, and the `Intl` formatters built from them, remembered process-wide with their outputs.
import { appendBounded, isSameList, setBounded } from "./bounded";
import type { CatalogStyles, IrNumberOptions, NumberStyle } from "./catalog";

/**
 * next-intl's global `formats`: the named styles a message refers to (`{d, date, short}`, `{n, number, currency}`)
 * and the formatter's methods take by name (`format.dateTime(d, "long")`). In a message, a `dateTime` style serves
 * both `{d, date, x}` and `{d, time, x}`, a style named like a built-in one (`short`, `currency`) merges over it key by
 * key, and a style that is neither built in nor configured renders the kind's default format. The formatter looks a
 * name up in these styles only, with no built-ins, as next-intl's does. A date or time style without its own
 * `timeZone` formats in the configured zone.
 */
export type Formats = {
  /** Date and time styles, by name. */
  readonly dateTime?: Readonly<Record<string, Intl.DateTimeFormatOptions>>;
  /** Number styles, by name. */
  readonly number?: Readonly<Record<string, NumberStyle>>;
  /** List styles, by name; only the formatter's `list` reads them. */
  readonly list?: Readonly<Record<string, Intl.ListFormatOptions>>;
};

/** A kind of the app's `formats`. */
export type StyleKind = keyof Formats;

/**
 * A style option's value: every `Intl` date, number and list option is text, a number or a boolean. An untyped caller
 * may pass anything else (`null`, a boxed string, an array).
 */
type OptionValue = string | number | boolean | null | undefined;
type Options = Readonly<Record<string, OptionValue>>;

/** `Formats` prepared for the evaluator and the formatter: each style's own options, as read once. */
export type ResolvedFormats = Readonly<Record<StyleKind, Readonly<Record<string, Options>>>> & {
  /**
   * Whether every option value is a primitive, which reads alike on every use. Otherwise (an untyped caller's array or
   * boxed string, which may change inside) neither these formats nor any formatter of their context is remembered.
   */
  readonly keyed: boolean;
};

// The formats resolved so far, each with what it was read as. The first is no formats at all.
const NO_FORMATS: ResolvedFormats & { readonly read: ReadonlyArray<OptionValue> } = {
  read: [0, 0, 0],
  dateTime: {},
  number: {},
  list: {},
  keyed: true,
};
const resolvedFormats = [NO_FORMATS];

const MAX_RESOLVED_FORMATS = 128;
const MAX_FORMATTERS = 256;
const MAX_OUTPUTS = 256;
const DENSE_OUTPUTS = 1000;

/**
 * Whether an option's value is its own cache key: a primitive. `Intl` converts any other value itself, by rules a key
 * would have to copy (a boxed string's text, an array's `toString`), and it may change between calls.
 *
 * @param value - The value.
 * @returns `true` for a primitive.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the check itself, of what an untyped caller passed
export function isPrimitive(value: unknown): boolean {
  return Object(value) !== value;
}

/**
 * Prepare formats for evaluation and formatting. Equal formats resolve to one object, which keys a catalog's bindings,
 * whether or not the caller passes the same `formats` again; formats changed since resolve anew, so mutating an object
 * before a later `createIntl` never returns stale styles. Each option is read once per call, a getter's included, and
 * the comparison and the copies come from that one read.
 *
 * @param formats - The app's formats, if any; an untyped caller's `null` is none, as `undefined` is.
 * @returns The prepared formats.
 */
export function resolveFormats(formats: Formats | null | undefined): ResolvedFormats {
  if (!formats) {
    return NO_FORMATS;
  }

  const { dateTime = {}, number = {}, list = {} } = formats;
  // Every name, option and value, each list after its length, so no two different `formats` read alike. `Object.entries`
  // reads a kind's styles before any style's options (ES262 `EnumerableOwnProperties`), so a getter that deletes a
  // sibling neither crashes nor uncovers an inherited value.
  const read: Array<OptionValue> = [];

  for (const styles of [dateTime, number, list]) {
    const entries = Object.entries<FormatterOptions>(styles);
    read.push(entries.length);

    for (const [name, options] of entries) {
      const own = ownOptions(options);
      read.push(name, own.length);

      for (const [option, value] of own) {
        read.push(option, value);
      }
    }
  }

  for (const last of resolvedFormats) {
    if (isSameList(last.read, read)) {
      return last;
    }
  }

  let at = 0;
  const next = () => read[at++];
  const recordOf = <V>(valueOf: () => V) =>
    Object.fromEntries(
      Array.from({ length: Number(next()) }, (): readonly [string, V] => [String(next()), valueOf()])
    );
  const stylesOf = () => recordOf(() => recordOf(next));
  const resolved = {
    read,
    dateTime: stylesOf(),
    number: stylesOf(),
    list: stylesOf(),
    keyed: read.every((value) => isPrimitive(value)),
  };

  return resolved.keyed ? appendBounded(resolvedFormats, resolved, MAX_RESOLVED_FORMATS) : resolved;
}

/** `Intl.RelativeTimeFormat`'s options; ECMA-402 has `numberingSystem`, TypeScript's lib omits it. */
export type RelativeTimeFormatOptions = Intl.RelativeTimeFormatOptions & {
  readonly numberingSystem?: string | undefined;
};

/**
 * The options of any formatter. `Readonly` turns the lib's interfaces into types TypeScript can check against
 * `Options`.
 */
export type FormatterOptions = Readonly<
  | NumberStyle
  | Intl.DateTimeFormatOptions
  | Intl.PluralRulesOptions
  | Intl.ListFormatOptions
  | RelativeTimeFormatOptions
  | Options
>;

// One options object's own enumerable options, each value read once. Throws on an untyped caller's `null`, as `Intl`
// does for options.
function ownOptions(options: Options): Array<[string, OptionValue]> {
  return Object.entries(options);
}

/** An `Intl` formatter that writes one value, with its outputs. */
type Writer<I, V> = {
  readonly intl: I;
  /**
   * `intl.format(value)`, or `intl.select(value)` for plural rules, remembered for numbers. Any other value (a bigint,
   * a decimal string, a `Date`, what an untyped caller passes) goes to `Intl` as given, which converts it itself.
   */
  readonly text: (value: V) => string;
};

// `Intl.NumberFormat` as ECMA-402 specifies `format`: it takes text too, a decimal string without float64 precision loss
// from ES2023 on.
// SAFETY: the ES2022 lib this source is checked against declares numbers and bigints only, and TypeScript accepts a
// method declared with wider parameters without checking them. ECMA-402 converts any value itself.
type DecimalFormat = Intl.NumberFormat & { format(value: string | number | bigint): string };

type Formatters = {
  readonly NumberFormat: Writer<Intl.NumberFormat, string | number | bigint>;
  readonly DateTimeFormat: Writer<Intl.DateTimeFormat, number | Date>;
  readonly PluralRules: Writer<Intl.PluralRules, number>;
  readonly ListFormat: { readonly intl: Intl.ListFormat };
  readonly RelativeTimeFormat: { readonly intl: Intl.RelativeTimeFormat };
};

/** An `Intl` constructor's name. */
export type FormatterKind = keyof Formatters;

/** An `Intl` formatter, with its outputs for a kind that writes one value. */
export type Formatter<K extends FormatterKind> = Formatters[K];

/** Formatters by kind, then by key. */
export type FormatterCache = { [K in FormatterKind]?: Map<string, Formatter<K>> };

const formatters: FormatterCache = {};

// The cache's formatter for `key`, made on a miss; with no key it is made on every call.
function remember<K extends FormatterKind>(
  cache: FormatterCache,
  kind: K,
  key: string | undefined,
  make: () => Formatter<K>
): Formatter<K> {
  if (key === undefined) {
    return make();
  }

  // A map of nothing is a map of any kind's formatters.
  const byKey: Map<string, Formatter<K>> = (cache[kind] ??= new Map<never, never>());
  let formatter = byKey.get(key);

  if (formatter === undefined) {
    formatter = make();
    setBounded(byKey, key, formatter, MAX_FORMATTERS);
  }

  return formatter;
}

function writer<I, V>(intl: I, write: (intl: I, value: V | number) => string): Writer<I, V | number> {
  // Counts and quantities, the common numbers, read from an array; any other number, a timestamp among them, from a map.
  const dense: Array<string | undefined> = [];
  const outputs = new Map<number, string>();

  return {
    intl,
    text: (value) => {
      // `-0` equals the `0` a map keys it as, which a number format writes without its sign.
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- only a primitive number is remembered; Intl converts any other value itself
      if (typeof value !== "number" || Object.is(value, -0)) {
        return write(intl, value);
      }

      if (value >= 0 && value < DENSE_OUTPUTS && Number.isInteger(value)) {
        return (dense[value] ??= write(intl, value));
      }

      let text = outputs.get(value);

      if (text === undefined) {
        // A value `Intl` rejects throws before anything is remembered.
        text = write(intl, value);
        setBounded(outputs, value, text, MAX_OUTPUTS);
      }

      return text;
    },
  };
}

type Makers = {
  readonly [K in FormatterKind]: (locale: string, options: Options | undefined) => Formatter<K>;
};

// SAFETY: TypeScript relates a record to a constructor's optional fields without checking its values, so a wrong one
// (`currency: 5`) reaches `Intl`, and each constructor checks its options itself. A number style carries options
// ES2023's Intl.NumberFormat v3 added (`roundingMode`, `useGrouping: "always"`): an ES2022 engine ignores an option it
// does not name, reads any `useGrouping` text as `true`, and throws a RangeError on a value outside an enumeration it
// reads (`signDisplay: "negative"`).
const MAKE: Makers = {
  NumberFormat: (locale, options) =>
    writer<DecimalFormat, string | bigint>(new Intl.NumberFormat(locale, options), (intl, value) =>
      intl.format(value)
    ),
  DateTimeFormat: (locale, options) =>
    writer<Intl.DateTimeFormat, Date>(new Intl.DateTimeFormat(locale, options), (intl, value) =>
      intl.format(value)
    ),
  PluralRules: (locale, options) =>
    writer(new Intl.PluralRules(locale, options), (intl, value) => intl.select(value)),
  ListFormat: (locale, options) => ({ intl: new Intl.ListFormat(locale, options) }),
  RelativeTimeFormat: (locale, options) => ({ intl: new Intl.RelativeTimeFormat(locale, options) }),
};

/**
 * The process-wide formatter for `options`' own options, read once: the same values key the cache and, on a miss, build
 * the formatter, so a formatter is shared only by options Intl reads alike: an inherited option is in neither, and a
 * getter that changes a sibling option cannot store one formatter under another's key. Each value is tagged by its type,
 * so options Intl tells apart (an `Infinity` it rejects, a `null` it reads as 0) never share one. Options with a value no
 * key stands for build a formatter on every call, and so does an untyped caller's `null` or primitive options value,
 * passed to the constructor as given so it applies its own validation in its own order.
 *
 * @template K - The kind.
 * @param kind - The kind.
 * @param locale - The locale.
 * @param options - The options.
 * @returns The formatter.
 * @throws When `Intl` rejects the locale or the options (a `RangeError`).
 */
export function formatterFor<K extends FormatterKind>(
  kind: K,
  locale: string,
  options: FormatterOptions | undefined
): Formatter<K> {
  const own = options === undefined || isPrimitive(options) ? undefined : ownOptions(options);
  const keyed = own === undefined ? options === undefined : own.every(([, value]) => isPrimitive(value));

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the tag that keeps `"0"`, `0` and `false` apart in the key
  const tagged = own?.map(([option, value]) => [option, typeof value, String(value)]);

  return remember(formatters, kind, keyed ? JSON.stringify([locale, tagged]) : undefined, () =>
    MAKE[kind](locale, own === undefined ? options : Object.fromEntries(own))
  );
}

/** A locale, time zone and formats to format in, with the style pools a catalog's entries refer to. */
export type EvalContext = {
  readonly locale: string;
  readonly timeZone: string;
  readonly formats: ResolvedFormats;
  readonly styles: CatalogStyles | undefined;
  /** The formatters this context has used, by a key of their own that costs less than reading their options. */
  readonly formatters: FormatterCache;
};

/**
 * The context's formatter for `key`, made from `options` on first use.
 *
 * @template K - The kind.
 * @param ctx - The context.
 * @param kind - The kind.
 * @param key - What names the options within the context; `undefined` when nothing does.
 * @param options - The options, read only on a miss.
 * @returns The formatter.
 */
export function contextFormatter<K extends FormatterKind>(
  ctx: EvalContext,
  kind: K,
  key: string | undefined,
  options: () => FormatterOptions | undefined
): Formatter<K> {
  return remember(ctx.formatters, kind, ctx.formats.keyed ? key : undefined, () =>
    formatterFor(kind, ctx.locale, options())
  );
}

// Built-in ICU styles, matching IntlMessageFormat.formats, by the pool whose styles name them.
const TIME_LONG = {
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
  timeZoneName: "short",
} as const satisfies Intl.DateTimeFormatOptions;
const BUILTIN_STYLES = {
  ns: {
    integer: { maximumFractionDigits: 0 },
    currency: { style: "currency" },
    percent: { style: "percent" },
  },
  ds: {
    short: { month: "numeric", day: "numeric", year: "2-digit" },
    medium: { month: "short", day: "numeric", year: "numeric" },
    long: { month: "long", day: "numeric", year: "numeric" },
    full: { weekday: "long", month: "long", day: "numeric", year: "numeric" },
  },
  ts: {
    short: { hour: "numeric", minute: "numeric" },
    medium: { hour: "numeric", minute: "numeric", second: "numeric" },
    long: TIME_LONG,
    full: TIME_LONG,
  },
} as const satisfies {
  readonly ns: Readonly<Record<string, IrNumberOptions>>;
  readonly ds: Readonly<Record<string, Intl.DateTimeFormatOptions>>;
  readonly ts: Readonly<Record<string, Intl.DateTimeFormatOptions>>;
};

/** A catalog's style pool: numbers, dates or times. */
export type StylePool = keyof CatalogStyles;

/**
 * A record's own property, so a name a message or a caller gives (`toString`) never finds an inherited one.
 *
 * @template V - The record's values.
 * @param record - The record.
 * @param name - The name.
 * @returns Its value, or `undefined`.
 */
export function ownValue<V>(record: Readonly<Record<string, V>>, name: string): V | undefined {
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

/**
 * The options a number, date or time argument formats with: a skeleton's own, or a named style's, the app's merged key by
 * key over the built-in one. A style neither has takes the kind's default format. A date or time without its own zone
 * takes the context's; an empty one reaches `Intl.DateTimeFormat`, which rejects it, as `IntlMessageFormat` does.
 *
 * @param ctx - The context.
 * @param pool - The argument's style pool.
 * @param index - Its style's index there; none for an unstyled argument, whose time format is `medium`.
 * @returns The options.
 */
export function messageOptions(
  ctx: EvalContext,
  pool: StylePool,
  index: number | undefined
): (Options & { readonly scale?: number }) | undefined {
  const style = index === undefined ? (pool === "ts" ? "medium" : undefined) : ctx.styles?.[pool]?.[index];
  const options: Options | undefined =
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a style slot is a style's name or its own options
    typeof style === "string"
      ? {
          ...ownValue<Options>(BUILTIN_STYLES[pool], style),
          ...ownValue(ctx.formats[pool === "ns" ? "number" : "dateTime"], style),
        }
      : style;

  // SAFETY: TypeScript relates a record to the optional `scale` without checking it. A skeleton's is a number, and
  // `NumberStyle` has none; an untyped caller's converts as it does in intl-messageformat, which multiplies by it.
  return pool === "ns" ? options : { ...options, timeZone: options?.timeZone ?? ctx.timeZone };
}
