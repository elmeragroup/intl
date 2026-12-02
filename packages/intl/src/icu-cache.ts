// Process-wide Intl caches, format resolution, and per-(catalog, locale, timeZone, formats) execution bindings.
import type {
  Catalog,
  CatalogStyles,
  IrDateTimeStyle,
  IrExpr,
  IrNumberOptions,
  IrNumberStyle,
  NumberStyle,
} from "./catalog";
import { CATALOG_VERSION, SOURCE_LOCALE } from "./catalog";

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

/** `Formats` prepared once for the evaluator and formatter, with a numeric id for cache keys. */
export type ResolvedFormats = {
  /** Equal for equal formats, distinct otherwise. */
  readonly id: number;
  /** Built-in `date` styles merged key-by-key with `formats.dateTime`. */
  readonly messageDate: Readonly<Record<string, Readonly<Intl.DateTimeFormatOptions>>>;
  /** Built-in `time` styles merged key-by-key with `formats.dateTime`. */
  readonly messageTime: Readonly<Record<string, Readonly<Intl.DateTimeFormatOptions>>>;
  /** Built-in `number` styles merged key-by-key with `formats.number`. */
  readonly messageNumber: Readonly<Record<string, Readonly<IrNumberOptions>>>;
  /** The app's styles as configured, frozen: the formatter's named lookup, which merges over no built-in. */
  readonly named: {
    readonly dateTime: Readonly<Record<string, Readonly<Intl.DateTimeFormatOptions>>>;
    readonly number: Readonly<Record<string, Readonly<NumberStyle>>>;
    readonly list: Readonly<Record<string, Readonly<Intl.ListFormatOptions>>>;
  };
};

// Built-in ICU styles, matching IntlMessageFormat.formats (internal only; never mutated or exposed to callers).
const BUILTIN_NUMBER = {
  integer: { maximumFractionDigits: 0 },
  currency: { style: "currency" },
  percent: { style: "percent" },
} as const satisfies Readonly<Record<string, Readonly<IrNumberOptions>>>;
const BUILTIN_DATE = {
  short: { month: "numeric", day: "numeric", year: "2-digit" },
  medium: { month: "short", day: "numeric", year: "numeric" },
  long: { month: "long", day: "numeric", year: "numeric" },
  full: { weekday: "long", month: "long", day: "numeric", year: "numeric" },
} as const satisfies Readonly<Record<string, Readonly<Intl.DateTimeFormatOptions>>>;
const TIME_LONG = {
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
  timeZoneName: "short",
} as const satisfies Readonly<Intl.DateTimeFormatOptions>;
const BUILTIN_TIME = {
  short: { hour: "numeric", minute: "numeric" },
  medium: { hour: "numeric", minute: "numeric", second: "numeric" },
  long: TIME_LONG,
  full: TIME_LONG,
} as const satisfies Readonly<Record<string, Readonly<Intl.DateTimeFormatOptions>>>;

const EMPTY_RECORD: Readonly<Record<string, never>> = /* @__PURE__ */ Object.freeze({});

/** Singleton `ResolvedFormats` for instances without custom `formats`, avoiding all hashing on the default path. */
export const EMPTY_FORMATS: ResolvedFormats = {
  id: 0,
  messageDate: BUILTIN_DATE,
  messageTime: BUILTIN_TIME,
  messageNumber: BUILTIN_NUMBER,
  named: {
    dateTime: EMPTY_RECORD,
    number: EMPTY_RECORD,
    list: EMPTY_RECORD,
  },
};

const MAX_RESOLVED_FORMATS = 128;
const MAX_LOCALE_CACHES = 128;
const MAX_CATALOG_BINDINGS = 16;
const MAX_INTL_FORMATS = 256;
const SMALL_NUM_LIMIT = 1000;
const NUM_MEMO_LIMIT = 256;
const SMALL_PLURAL_LIMIT = 100;
const PLURAL_MEMO_LIMIT = 256;
const MAX_LOOKUP_ENTRIES = 16_384;

// Inserts `key`, evicting the oldest entry first when the map is full and `key` is new (replacing never evicts).
function setBounded<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.size >= limit && !cache.has(key)) {
    const oldest = cache.keys().next().value;

    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }

  cache.set(key, value);
}

const resolvedByKey = new Map<string, ResolvedFormats>();
let nextFormatsId = 1;

/**
 * Prepare formats for evaluation and formatting: next-intl's `dateTime` merges over built-in `date` and `time` styles
 * key by key, and `number` over built-in `number` styles. Keyed structurally from current option values so mutating a
 * caller's `formats` object before a later `createIntl` call never returns stale styles.
 *
 * @param formats - The app's formats, if any.
 * @returns The prepared formats.
 */
export function resolveFormats(formats: Formats | undefined): ResolvedFormats {
  if (
    formats === undefined ||
    (formats.dateTime === undefined && formats.number === undefined && formats.list === undefined)
  ) {
    return EMPTY_FORMATS;
  }

  const key = JSON.stringify([
    styleEntries(formats.dateTime),
    styleEntries(formats.number),
    styleEntries(formats.list),
  ]);
  const byKey = resolvedByKey.get(key);

  if (byKey !== undefined) {
    return byKey;
  }

  const dateTime = frozenCopies(formats.dateTime);
  const number = frozenCopies(formats.number);
  const list = frozenCopies(formats.list);
  const id = nextFormatsId;
  nextFormatsId += 1;
  const resolved: ResolvedFormats = {
    id,
    messageDate: mergeBuiltins(BUILTIN_DATE, dateTime),
    messageTime: mergeBuiltins(BUILTIN_TIME, dateTime),
    messageNumber: mergeBuiltins(BUILTIN_NUMBER, number),
    named: { dateTime, number, list },
  };
  setBounded(resolvedByKey, key, resolved, MAX_RESOLVED_FORMATS);

  return resolved;
}

function mergeBuiltins<O extends object>(
  builtin: Readonly<Record<string, Readonly<O>>>,
  overrides: Readonly<Record<string, Readonly<O>>>
): Readonly<Record<string, Readonly<O>>> {
  const entries = Object.entries(overrides);

  if (entries.length === 0) {
    return builtin;
  }

  return Object.fromEntries([
    ...Object.entries(builtin),
    ...entries.map(([name, opts]): readonly [string, Readonly<O>] => [
      name,
      Object.hasOwn(builtin, name) ? Object.freeze({ ...builtin[name], ...opts }) : opts,
    ]),
  ]);
}

function frozenCopies<O extends Intl.DateTimeFormatOptions | NumberStyle | Intl.ListFormatOptions>(
  styles: Readonly<Record<string, O>> | undefined
): Readonly<Record<string, Readonly<O>>> {
  if (styles === undefined) {
    return EMPTY_RECORD;
  }

  const entries = Object.entries(styles);

  return entries.length === 0
    ? EMPTY_RECORD
    : Object.fromEntries(entries.map(([name, options]) => [name, Object.freeze<O>({ ...options })]));
}

/** A style option's value: every `Intl` date, number and list option is text, a number or a boolean. */
type OptionValue = string | number | boolean | null | undefined;

// JSON writes `undefined`, `NaN`, `±Infinity` as `null` and `-0` as `0`, so a JSON key could hide options Intl tells
// apart (an `Infinity` that throws behind an `undefined` that does not). Each value is tagged by its type instead.
function optionKey(value: OptionValue): string {
  if (value === undefined) {
    return "u";
  }

  if (value === null) {
    return "z";
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- an option's value is text, a number or a boolean; the tag is which
  if (typeof value === "string") {
    return `s${value}`;
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- an option value that is a number tags its sign of zero
  if (typeof value === "number") {
    return Object.is(value, -0) ? "n-0" : `n${String(value)}`;
  }

  return value ? "T" : "F";
}

type IntlOptions =
  | Intl.DateTimeFormatOptions
  | NumberStyle
  | Intl.ListFormatOptions
  | Intl.RelativeTimeFormatOptions;

// One options object, losslessly: each option paired with its type-tagged value.
function optionEntries(options: Readonly<IntlOptions>): Array<[string, string]> {
  return Object.entries(options).map(([option, value]: [string, OptionValue]) => [option, optionKey(value)]);
}

function styleEntries<O extends IntlOptions>(
  styles: Readonly<Record<string, O>> | undefined
): Array<[string, Array<[string, string]>]> {
  return styles === undefined
    ? []
    : Object.entries(styles).map(([name, options]) => [name, optionEntries(options)]);
}

// A native formatter cache key: the locales and the options as `optionEntries` writes them, so options Intl tells
// apart (an `Infinity` it rejects, a `null` it reads as 0) never share a formatter.
function formatterKey(locales: Intl.LocalesArgument, options: Readonly<IntlOptions> | undefined): string {
  return JSON.stringify([locales, options === undefined ? "u" : optionEntries(options)]);
}

/** Process-wide lazy Intl cache for a single locale tag. */
export type LocaleCache = {
  /** The full locale tag passed to `Intl`. */
  readonly locale: string;
  /** Lazily constructed default `Intl.NumberFormat(locale)`. */
  numDef?: Intl.NumberFormat;
  /** Lazy memo table of `numDef.format(n)` for integers `0..1000` (excluding `-0`). */
  numSmall?: Array<string | undefined>;
  /** Bounded memo map of `numDef.format(n)` for other finite integers (excluding `-0`). */
  numMemo?: Map<number, string>;
  /** Lazily constructed cardinal `Intl.PluralRules(locale)`. */
  prCard?: Intl.PluralRules;
  /** Lazily constructed ordinal `Intl.PluralRules(locale, { type: "ordinal" })`. */
  prOrd?: Intl.PluralRules;
  /** Lazy memo table of `prCard.select(n)` for integers `0..100`. */
  cardSmall?: Array<string | undefined>;
  /** Lazy memo table of `prOrd.select(n)` for integers `0..100`. */
  ordSmall?: Array<string | undefined>;
  /** Bounded memo of `prCard.select(n)` for other numbers (`-0` takes the dense table's 0, as Intl selects alike). */
  cardMemo?: Map<number, string>;
  /** Bounded memo of `prOrd.select(n)` for other numbers. */
  ordMemo?: Map<number, string>;
};

const localeCaches = new Map<string, LocaleCache>();

/**
 * Retrieve or create the process-wide `LocaleCache` for `locale`, bounded to prevent unbounded growth across arbitrary
 * locale tags.
 *
 * @param locale - Full BCP 47 locale tag.
 * @returns The locale cache.
 */
export function localeCacheOf(locale: string): LocaleCache {
  let cache = localeCaches.get(locale);

  if (cache === undefined) {
    cache = { locale };
    setBounded(localeCaches, locale, cache, MAX_LOCALE_CACHES);
  }

  return cache;
}

function defaultNumberFormat(loc: LocaleCache): Intl.NumberFormat {
  let nf = loc.numDef;

  if (nf === undefined) {
    nf = new Intl.NumberFormat(loc.locale);
    loc.numDef = nf;
  }

  return nf;
}

/**
 * Format a number with the locale's default `Intl.NumberFormat`, using a bounded memo of actual `Intl.NumberFormat`
 * outputs for finite integers (excluding `-0`). Any other value (a fraction, `-0`, a bigint, a decimal string, an untyped
 * caller's `null` or boxed string) goes to `Intl.NumberFormat.format` as given, which converts it itself.
 *
 * @param loc - The locale's cache.
 * @param value - The value to format.
 * @returns The formatted string.
 */
export function formatDefaultNumber(
  loc: LocaleCache,
  value: string | number | bigint | Date | null | undefined
): string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- only a primitive number takes the integer memo; the discriminant for integer memoization
  if (typeof value === "number" && Number.isInteger(value) && (value !== 0 || 1 / value > 0)) {
    if (value >= 0 && value <= SMALL_NUM_LIMIT) {
      let small = loc.numSmall;

      if (small === undefined) {
        small = Array.from<string | undefined>({ length: SMALL_NUM_LIMIT + 1 });
        loc.numSmall = small;
      }

      let formatted = small[value];

      if (formatted === undefined) {
        formatted = defaultNumberFormat(loc).format(value);
        small[value] = formatted;
      }

      return formatted;
    }

    let memo = loc.numMemo;

    if (memo === undefined) {
      memo = new Map<number, string>();
      loc.numMemo = memo;
    }

    let formatted = memo.get(value);

    if (formatted === undefined) {
      formatted = defaultNumberFormat(loc).format(value);
      setBounded(memo, value, formatted, NUM_MEMO_LIMIT);
    }

    return formatted;
  }

  // SAFETY: ES2022 lib declares `Intl.NumberFormat.format(number | bigint)`, while ECMA-402 ToIntlMathematicalValue
  // converts any value itself, a decimal string (boxed or not) without float64 precision loss.
  return defaultNumberFormat(loc).format(value as number | bigint);
}

/**
 * Select the CLDR plural category for `n` in `loc` from `Intl.PluralRules`, memoized: a dense table for integers
 * `0..100`, a bounded map for other values.
 *
 * @param loc - The locale's cache.
 * @param n - The plural operand.
 * @param isOrdinal - Whether to use ordinal (`selectordinal`) rules instead of cardinal (`plural`).
 * @returns The CLDR plural category.
 */
export function selectPluralCategory(loc: LocaleCache, n: number, isOrdinal: boolean): string {
  if (n >= 0 && n <= SMALL_PLURAL_LIMIT && Number.isInteger(n)) {
    let cache = isOrdinal ? loc.ordSmall : loc.cardSmall;

    if (cache === undefined) {
      cache = Array.from<string | undefined>({ length: SMALL_PLURAL_LIMIT + 1 });

      if (isOrdinal) {
        loc.ordSmall = cache;
      } else {
        loc.cardSmall = cache;
      }
    }

    let cat = cache[n];

    if (cat === undefined) {
      cat = pluralRulesOf(loc, isOrdinal).select(n);
      cache[n] = cat;
    }

    return cat;
  }

  let memo = isOrdinal ? loc.ordMemo : loc.cardMemo;

  if (memo === undefined) {
    memo = new Map<number, string>();

    if (isOrdinal) {
      loc.ordMemo = memo;
    } else {
      loc.cardMemo = memo;
    }
  }

  let cat = memo.get(n);

  if (cat === undefined) {
    cat = pluralRulesOf(loc, isOrdinal).select(n);
    setBounded(memo, n, cat, PLURAL_MEMO_LIMIT);
  }

  return cat;
}

function pluralRulesOf(loc: LocaleCache, isOrdinal: boolean): Intl.PluralRules {
  if (isOrdinal) {
    let pr = loc.prOrd;

    if (pr === undefined) {
      pr = new Intl.PluralRules(loc.locale, { type: "ordinal" });
      loc.prOrd = pr;
    }

    return pr;
  }

  let pr = loc.prCard;

  if (pr === undefined) {
    pr = new Intl.PluralRules(loc.locale);
    loc.prCard = pr;
  }

  return pr;
}

const numberFormats = new Map<string, Intl.NumberFormat>();
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const relativeTimeFormats = new Map<string, Intl.RelativeTimeFormat>();
const listFormats = new Map<string, Intl.ListFormat>();

/**
 * The process-wide `Intl.NumberFormat` for these arguments.
 *
 * @param locales - The locales.
 * @param options - The options.
 * @returns The cached formatter.
 * @throws When `Intl` rejects the options (a `RangeError`).
 */
export function cachedNumberFormat(
  locales: Intl.LocalesArgument,
  options: NumberStyle | undefined
): Intl.NumberFormat {
  // SAFETY: a number style carries options and values ES2023's Intl.NumberFormat v3 added (`roundingMode`,
  // `useGrouping: "always"`), which the runtime's ES2022 library does not declare. An ES2022 engine's
  // InitializeNumberFormat (ECMA-402 9th edition) does not read an option it does not name; reads `useGrouping` with
  // GetOption type "boolean", so ToBoolean makes every non-empty string (`"always"`, `"min2"`) `true`, the locale's
  // ordinary grouping; and throws a RangeError on a value outside an enumeration it reads (`signDisplay: "negative"`),
  // as the @throws above documents for any options `Intl` rejects.
  return memoized(
    numberFormats,
    formatterKey(locales, options),
    () => new Intl.NumberFormat(locales, options as Intl.NumberFormatOptions | undefined)
  );
}

/**
 * The process-wide `Intl.DateTimeFormat` for these arguments. The caller sets the zone; none means the host's.
 *
 * @param locales - The locales.
 * @param options - The options, with the zone.
 * @returns The cached formatter.
 * @throws When `Intl` rejects the options (a `RangeError`).
 */
export function cachedDateTimeFormat(
  locales: Intl.LocalesArgument,
  options: Intl.DateTimeFormatOptions | undefined
): Intl.DateTimeFormat {
  return memoized(
    dateTimeFormats,
    formatterKey(locales, options),
    () => new Intl.DateTimeFormat(locales, options)
  );
}

/** `Intl.RelativeTimeFormat`'s options; ECMA-402 has `numberingSystem`, TypeScript's lib omits it. */
export type RelativeTimeFormatOptions = Intl.RelativeTimeFormatOptions & {
  readonly numberingSystem?: string;
};

/**
 * The process-wide `Intl.RelativeTimeFormat` for these arguments.
 *
 * @param locale - The locale.
 * @param options - The options.
 * @returns The cached formatter.
 * @throws When `Intl` rejects the options (a `RangeError`).
 */
export function cachedRelativeTimeFormat(
  locale: string,
  options: RelativeTimeFormatOptions
): Intl.RelativeTimeFormat {
  return memoized(
    relativeTimeFormats,
    formatterKey(locale, options),
    () => new Intl.RelativeTimeFormat(locale, options)
  );
}

/**
 * The process-wide `Intl.ListFormat` for these arguments.
 *
 * @param locale - The locale.
 * @param options - The options.
 * @returns The cached formatter.
 * @throws When `Intl` rejects the options (a `RangeError`).
 */
export function cachedListFormat(
  locale: string,
  options: Intl.ListFormatOptions | undefined
): Intl.ListFormat {
  return memoized(listFormats, formatterKey(locale, options), () => new Intl.ListFormat(locale, options));
}

function memoized<K, V>(cache: Map<K, V>, key: K, create: () => V): V {
  const cached = cache.get(key);

  if (cached !== undefined) {
    return cached;
  }

  const created = create();
  setBounded(cache, key, created, MAX_INTL_FORMATS);

  return created;
}

/** Resolved `OP_NUM` slot: its `Intl.NumberFormat` plus optional `::scale/N` multiplier. */
export type CachedNumberFormat = {
  readonly nf: Intl.NumberFormat;
  readonly scale: number | undefined;
};

/** Lightweight formatting context for IR evaluation and `format.*`, independent of catalog lookup. */
export type EvalContext = {
  readonly locale: string;
  readonly timeZone: string;
  readonly formats: ResolvedFormats;
  readonly ns: ReadonlyArray<IrNumberStyle> | undefined;
  readonly ds: ReadonlyArray<IrDateTimeStyle> | undefined;
  readonly ts: ReadonlyArray<IrDateTimeStyle> | undefined;
  /** Lazily acquired process-wide `LocaleCache`, allocated only when locale formatting runs. */
  loc?: LocaleCache;
  /** O(1) cache of `OP_NUM` formatters and optional scales, indexed by `ns`. */
  numFmt?: Array<CachedNumberFormat | undefined>;
  /** O(1) cache of `OP_DATE` formatters, indexed by `ds`. */
  dateFmt?: Array<Intl.DateTimeFormat | undefined>;
  /** O(1) cache of `OP_TIME` formatters, indexed by `ts`. */
  timeFmt?: Array<Intl.DateTimeFormat | undefined>;
  /** Cached default `{d, date}` formatter in `locale` + `timeZone`. */
  dateDef?: Intl.DateTimeFormat;
  /** Cached default `{d, time}` formatter (`time.medium`) in `locale` + `timeZone`. */
  timeDef?: Intl.DateTimeFormat;
  /** Cached named formatters for `format.number/dateTime/list` with no overrides. */
  namedNum?: Map<string, Intl.NumberFormat>;
  namedDate?: Map<string, Intl.DateTimeFormat>;
  namedList?: Map<string, Intl.ListFormat>;
};

/** Sentinel stored in `bound.table` for a key the catalog lacks that, read as a source, is plain text. */
export const LITERAL_SOURCE: unique symbol = Symbol("elmera.intl.literal-source");

/** Wrapper stored in `bound.table` for a structured entry compiled from the English source for want of a translation. */
export type EnglishFallbackEntry = {
  readonly _en: true;
  readonly expr: IrExpr;
};

/**
 * Whether a catalog hit is an English-fallback wrapper rather than an IR tuple (`Array.isArray`, cheaper than `in`).
 *
 * @param entry - A structured catalog hit.
 * @returns `true` for the wrapper.
 */
export function isEnglishFallback(entry: IrExpr | EnglishFallbackEntry): entry is EnglishFallbackEntry {
  return !Array.isArray(entry);
}

/** Cached lookup result in `bound.table`, keyed directly by `keyOf(source, context)`. */
export type ResolvedEntry = string | IrExpr | EnglishFallbackEntry;

/** Per-(catalog, locale, timeZone, formats) execution core shared across `createIntl` calls on the same catalog. */
export type LocaleBound = EvalContext & {
  readonly catalog: Catalog;
  /** Key -> catalog entry, or `LITERAL_SOURCE` for a remembered plain-text miss; bounded by `MAX_LOOKUP_ENTRIES`. */
  readonly table: Map<string, ResolvedEntry | typeof LITERAL_SOURCE>;
  /** Lazily allocated set of English-fallback wire keys (only when `catalog.e` is present). */
  english?: ReadonlySet<string>;
  /** Set once the locale passed intl-messageformat's locale check (`assertBoundLocale`). */
  localeValid?: true;
  /** Lazily created `EvalContext` for `SOURCE_LOCALE`, only when an English-fallback entry executes. */
  en?: EvalContext;
};

type CatalogSlot = {
  readonly first: LocaleBound;
  more?: Map<string, LocaleBound>;
};

const boundByCatalog = new WeakMap<Catalog, CatalogSlot>();

/**
 * Lazily acquire the `LocaleCache` for an `EvalContext`, avoiding process-wide cache allocation until formatting runs.
 *
 * @param ctx - The formatting context.
 * @returns The locale cache.
 */
export function localeOf(ctx: EvalContext): LocaleCache {
  let { loc } = ctx;

  if (loc === undefined) {
    loc = localeCacheOf(ctx.locale);
    ctx.loc = loc;
  }

  return loc;
}

/**
 * Construct a standalone `EvalContext` for formatting IR entries without a `Catalog` lookup table.
 *
 * @param styles - Deduplicated typed style pools referenced by IR indices.
 * @param locale - Target locale tag.
 * @param timeZone - IANA time zone.
 * @param formats - Resolved formats.
 * @returns A lightweight formatting context.
 */
export function makeEvalContext(
  styles: CatalogStyles | undefined,
  locale: string,
  timeZone: string,
  formats: ResolvedFormats
): EvalContext {
  return {
    locale,
    timeZone,
    formats,
    ns: styles?.ns,
    ds: styles?.ds,
    ts: styles?.ts,
  };
}

function makeBound(
  catalog: Catalog,
  locale: string,
  timeZone: string,
  formats: ResolvedFormats
): LocaleBound {
  return {
    catalog,
    locale,
    timeZone,
    formats,
    ns: catalog.ns,
    ds: catalog.ds,
    ts: catalog.ts,
    table: new Map<string, ResolvedEntry | typeof LITERAL_SOURCE>(),
  };
}

/**
 * Bind a compiled catalog to `(locale, timeZone, formats)`, reusing the cached `LocaleBound` core across requests.
 * Per-catalog variants are bounded so arbitrary locale/zone probes cannot leak memory.
 *
 * @param catalog - The compiled catalog.
 * @param locale - Target locale tag.
 * @param timeZone - IANA time zone.
 * @param formats - Optional custom formats.
 * @returns The bound execution core.
 * @throws When `catalog.v !== CATALOG_VERSION`.
 */
export function bindCatalog(
  catalog: Catalog,
  locale: string,
  timeZone: string,
  formats: Formats | undefined
): LocaleBound {
  if (catalog.v !== CATALOG_VERSION) {
    throw new Error(
      `@elmeragroup/intl: catalog version ${String(catalog.v)}, this runtime reads ${CATALOG_VERSION}; another version of @elmeragroup/intl compiled it: install one version and rebuild the catalogs with it`
    );
  }

  const resolved = resolveFormats(formats);
  const slot = boundByCatalog.get(catalog);

  if (slot === undefined) {
    const first = makeBound(catalog, locale, timeZone, resolved);
    boundByCatalog.set(catalog, { first });

    return first;
  }

  const { first } = slot;

  if (first.locale === locale && first.timeZone === timeZone && first.formats === resolved) {
    return first;
  }

  const key = JSON.stringify([locale, timeZone, resolved.id]);
  let { more } = slot;

  if (more === undefined) {
    more = new Map<string, LocaleBound>();
    slot.more = more;
  }

  let bound = more.get(key);

  if (bound === undefined) {
    bound = makeBound(catalog, locale, timeZone, resolved);
    setBounded(more, key, bound, MAX_CATALOG_BINDINGS - 1);
  }

  return bound;
}

/**
 * Throw the `RangeError` intl-messageformat's `resolveLocale` throws for a locale that is no valid tag (`en_US`), as
 * every catalog hit did in the previous release; a valid locale is checked once per binding.
 *
 * @param bound - The binding.
 * @throws When `bound.locale` is no valid BCP 47 tag (a `RangeError`).
 */
export function assertBoundLocale(bound: LocaleBound): void {
  if (bound.localeValid !== true) {
    Intl.NumberFormat.supportedLocalesOf(bound.locale);
    bound.localeValid = true;
  }
}

/**
 * Whether the binding's locale is a valid tag, so its catalog hits may be remembered and served without a check.
 *
 * @param bound - The binding.
 * @returns `true` for a valid locale.
 */
export function isBoundLocaleValid(bound: LocaleBound): boolean {
  try {
    assertBoundLocale(bound);

    return true;
  } catch {
    return false;
  }
}

/**
 * Remember a key's lookup in the binding: its catalog entry, or `LITERAL_SOURCE` for a plain-text miss. Every
 * insertion goes through here, bounded by `MAX_LOOKUP_ENTRIES`, so neither a catalog larger than the bound nor
 * arbitrary strings passed as sources grow the binding without limit.
 *
 * @param bound - The binding.
 * @param key - The lookup key.
 * @param entry - What the key resolves to.
 */
export function rememberEntry(
  bound: LocaleBound,
  key: string,
  entry: ResolvedEntry | typeof LITERAL_SOURCE
): void {
  setBounded(bound.table, key, entry, MAX_LOOKUP_ENTRIES);
}

/**
 * Lazily obtain the `SOURCE_LOCALE` formatting context for an English-fallback entry in `bound`.
 *
 * @param bound - The target locale's binding.
 * @returns The English fallback context sharing `styles`, `timeZone` and `formats`.
 */
export function englishContextOf(bound: LocaleBound): EvalContext {
  let { en } = bound;

  if (en === undefined) {
    en = makeEvalContext(bound, SOURCE_LOCALE, bound.timeZone, bound.formats);
    bound.en = en;
  }

  return en;
}

/**
 * Resolve and cache the `Intl.NumberFormat` and optional `scale` for an `OP_NUM` style index in `ctx.ns`.
 *
 * @param ctx - The formatting context.
 * @param styleIdx - Index into `ctx.ns`.
 * @returns The cached number formatter and optional scale.
 */
export function resolveBoundNumber(ctx: EvalContext, styleIdx: number): CachedNumberFormat {
  let { numFmt } = ctx;

  if (numFmt === undefined) {
    numFmt = [];
    ctx.numFmt = numFmt;
  }

  const cached = numFmt[styleIdx];

  if (cached !== undefined) {
    return cached;
  }

  const rawStyle = ctx.ns?.[styleIdx];
  const opts: Readonly<IrNumberOptions> | undefined =
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- IrNumberStyle is a named style string or stripped options object
    typeof rawStyle === "string"
      ? Object.hasOwn(ctx.formats.messageNumber, rawStyle)
        ? ctx.formats.messageNumber[rawStyle]
        : undefined
      : rawStyle;
  const nf = opts === undefined ? defaultNumberFormat(localeOf(ctx)) : cachedNumberFormat(ctx.locale, opts);
  const entry: CachedNumberFormat = {
    nf,
    scale: opts?.scale !== undefined && opts.scale !== 0 ? opts.scale : undefined,
  };
  numFmt[styleIdx] = entry;

  return entry;
}

function withIcuTimeZone(
  opts: Readonly<Intl.DateTimeFormatOptions> | undefined,
  timeZone: string
): Intl.DateTimeFormatOptions {
  // Nullish coalescing (not `||`): an explicitly empty `timeZone: ""` in a named style must reach `Intl.DateTimeFormat`
  // so invalid styles are rejected during `compileCatalog`, matching `IntlMessageFormat`.
  return opts === undefined ? { timeZone } : { ...opts, timeZone: opts.timeZone ?? timeZone };
}

/**
 * Resolve and cache the `Intl.DateTimeFormat` for an optional `OP_DATE` (`ctx.ds`) or `OP_TIME` (`ctx.ts`) index.
 *
 * @param ctx - The formatting context.
 * @param styleIdx - Optional index into `ctx.ds` (when `!isTime`) or `ctx.ts` (when `isTime`).
 * @param isTime - `true` for `{x, time}`, `false` for `{x, date}`.
 * @returns The cached date/time formatter.
 */
export function resolveBoundDateTime(
  ctx: EvalContext,
  styleIdx: number | undefined,
  isTime: boolean
): Intl.DateTimeFormat {
  if (styleIdx === undefined) {
    if (isTime) {
      let dtf = ctx.timeDef;

      if (dtf === undefined) {
        dtf = cachedDateTimeFormat(ctx.locale, withIcuTimeZone(ctx.formats.messageTime.medium, ctx.timeZone));
        ctx.timeDef = dtf;
      }

      return dtf;
    }

    let dtf = ctx.dateDef;

    if (dtf === undefined) {
      dtf = cachedDateTimeFormat(ctx.locale, { timeZone: ctx.timeZone });
      ctx.dateDef = dtf;
    }

    return dtf;
  }

  let pool = isTime ? ctx.timeFmt : ctx.dateFmt;

  if (pool === undefined) {
    pool = [];

    if (isTime) {
      ctx.timeFmt = pool;
    } else {
      ctx.dateFmt = pool;
    }
  }

  const cached = pool[styleIdx];

  if (cached !== undefined) {
    return cached;
  }

  const rawStyle = (isTime ? ctx.ts : ctx.ds)?.[styleIdx];
  const table = isTime ? ctx.formats.messageTime : ctx.formats.messageDate;
  const opts: Readonly<Intl.DateTimeFormatOptions> | undefined =
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- IrDateTimeStyle is a named style string or stripped options object
    typeof rawStyle === "string" ? (Object.hasOwn(table, rawStyle) ? table[rawStyle] : undefined) : rawStyle;
  const dtf = cachedDateTimeFormat(ctx.locale, withIcuTimeZone(opts, ctx.timeZone));
  pool[styleIdx] = dtf;

  return dtf;
}
