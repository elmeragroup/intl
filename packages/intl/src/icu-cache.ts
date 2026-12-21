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
  /**
   * The app's styles with an option value no cache key stands for (see `optionKey`), by name: their formatters are
   * built afresh on every use, never remembered by name or slot. Absent when every style has a key.
   */
  readonly unkeyed?: Readonly<Record<StyleKind, ReadonlySet<string>>>;
};

/** A kind of the app's `formats`. */
export type StyleKind = "dateTime" | "number" | "list";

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
const DATE_MEMO_LIMIT = 256;
const SMALL_PLURAL_LIMIT = 100;
const PLURAL_MEMO_LIMIT = 256;
const MAX_LOOKUP_ENTRIES = 16_384;
// ECMA-262 TimeClip range: exact integer epoch milliseconds Intl.DateTimeFormat accepts without throwing RangeError.
const MAX_TIME_MS = 8_640_000_000_000_000;

/**
 * Insert `key`, first dropping the oldest eighth of the map (at least one entry) when it is full and `key` is new;
 * replacing never evicts. One eviction pass serves the next `limit / 8` insertions, so a key stream past the bound costs
 * amortized O(1) per insertion: a `Map` keeps a deleted entry's slot until it rehashes, so a fresh iterator per
 * insertion would walk every earlier deletion to reach the oldest live key.
 *
 * @param cache - The map.
 * @param key - The key.
 * @param value - Its value.
 * @param limit - The most entries the map holds.
 */
export function setBounded<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.size >= limit && !cache.has(key)) {
    let evict = Math.max(1, limit >>> 3);
    for (const oldest of cache.keys()) {
      cache.delete(oldest);
      evict -= 1;

      if (evict === 0) {
        break;
      }
    }
  }

  cache.set(key, value);
}

const resolvedByKey = new Map<string, ResolvedFormats>();
let nextFormatsId = 1;

type StyleSnapshot = {
  readonly ref: Readonly<Record<string, OptionValue>>;
  readonly keys: ReadonlyArray<string>;
  readonly vals: ReadonlyArray<OptionValue>;
};

type KindSnapshot = {
  readonly ref: Readonly<Record<string, Readonly<Record<string, OptionValue>>>> | undefined;
  readonly names: ReadonlyArray<string>;
  readonly styles: ReadonlyArray<StyleSnapshot>;
};

type FastFormatsSnapshot = {
  readonly frozen: boolean;
  readonly dt: KindSnapshot;
  readonly num: KindSnapshot;
  readonly list: KindSnapshot;
  readonly resolved: ResolvedFormats;
};

const resolvedByRef = new WeakMap<Formats, FastFormatsSnapshot>();

type InspectableFormatObject =
  | Formats
  | Readonly<Record<string, Readonly<IntlOptions>>>
  | Readonly<IntlOptions>;

function isDataProperty(target: InspectableFormatObject, key: string): boolean {
  const desc = Object.getOwnPropertyDescriptor(target, key);

  return desc !== undefined && desc.get === undefined && desc.set === undefined;
}

function buildKindSnapshot(
  kindObj: Readonly<Record<string, Readonly<IntlOptions>>> | undefined,
  styles: ReadonlyArray<readonly [string, OwnOptions]>
): { readonly snap: KindSnapshot; readonly frozen: boolean } | undefined {
  if (kindObj === undefined) {
    return { snap: { ref: undefined, names: [], styles: [] }, frozen: true };
  }

  let frozen = Object.isFrozen(kindObj);
  const names: Array<string> = [];
  const styleSnaps: Array<StyleSnapshot> = [];

  for (let i = 0; i < styles.length; i += 1) {
    const pair = styles[i];

    if (pair === undefined) {
      continue;
    }

    const [name, opts] = pair;

    if (!isDataProperty(kindObj, name)) {
      return undefined;
    }

    const styleObj = kindObj[name];

    if (styleObj === undefined) {
      return undefined;
    }

    if (frozen && !Object.isFrozen(styleObj)) {
      frozen = false;
    }

    const keys: Array<string> = [];
    const vals: Array<OptionValue> = [];

    for (let j = 0; j < opts.length; j += 1) {
      const entry = opts[j];

      if (entry === undefined) {
        continue;
      }

      if (!isDataProperty(styleObj, entry[0])) {
        return undefined;
      }

      keys.push(entry[0]);
      vals.push(entry[1]);
    }

    names.push(name);
    styleSnaps.push({ ref: styleObj, keys, vals });
  }

  return {
    snap: {
      ref: kindObj,
      names,
      styles: styleSnaps,
    },
    frozen,
  };
}

function matchesKindSnapshot(
  kindObj: Readonly<Record<string, Readonly<IntlOptions>>> | undefined,
  snap: KindSnapshot
): boolean {
  if (kindObj !== snap.ref) {
    return false;
  }

  if (kindObj === undefined) {
    return true;
  }

  const { names, styles } = snap;

  if (Object.keys(kindObj).length !== names.length) {
    return false;
  }

  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    const styleSnap = styles[i];

    if (name === undefined || styleSnap === undefined) {
      return false;
    }

    const styleObj = kindObj[name];

    if (styleObj !== styleSnap.ref) {
      return false;
    }

    const { keys, vals } = styleSnap;

    if (Object.keys(styleObj).length !== keys.length) {
      return false;
    }

    for (let j = 0; j < keys.length; j += 1) {
      const optKey = keys[j];

      if (optKey === undefined || !Object.is(styleSnap.ref[optKey], vals[j])) {
        return false;
      }
    }
  }

  return true;
}

function matchesFormatsSnapshot(formats: Formats, snap: FastFormatsSnapshot): boolean {
  return (
    snap.frozen ||
    (matchesKindSnapshot(formats.dateTime, snap.dt) &&
      matchesKindSnapshot(formats.number, snap.num) &&
      matchesKindSnapshot(formats.list, snap.list))
  );
}

/**
 * Prepare formats for evaluation and formatting: next-intl's `dateTime` merges over built-in `date` and `time` styles
 * key by key, and `number` over built-in `number` styles. Keyed structurally from the styles' own option values as
 * copied, so mutating a caller's `formats` object before a later `createIntl` call never returns stale styles. Styles
 * with an option value no key stands for (see `optionKey`) are prepared afresh, uncached, and listed in `unkeyed`, so
 * their formatters are built afresh on every use.
 *
 * @param formats - The app's formats, if any; an untyped caller's `null` is none, as `undefined` is.
 * @returns The prepared formats.
 */
export function resolveFormats(formats: Formats | null | undefined): ResolvedFormats {
  if (formats === undefined || formats === null) {
    return EMPTY_FORMATS;
  }

  const fast = resolvedByRef.get(formats);

  if (fast !== undefined && matchesFormatsSnapshot(formats, fast)) {
    return fast.resolved;
  }

  const { dateTime: dateTimeIn, number: numberIn, list: listIn } = formats;

  if (dateTimeIn === undefined && numberIn === undefined && listIn === undefined) {
    return EMPTY_FORMATS;
  }

  // Each style's own options are read once: the key and the frozen copies come from the same values.
  const dateTimeStyles = ownStyles(dateTimeIn);
  const numberStyles = ownStyles(numberIn);
  const listStyles = ownStyles(listIn);
  const dateTimeKeys = styleKeys(dateTimeStyles);
  const numberKeys = styleKeys(numberStyles);
  const listKeys = styleKeys(listStyles);
  const unkeyed =
    dateTimeKeys.unkeyed.size > 0 || numberKeys.unkeyed.size > 0 || listKeys.unkeyed.size > 0
      ? { dateTime: dateTimeKeys.unkeyed, number: numberKeys.unkeyed, list: listKeys.unkeyed }
      : undefined;
  const key =
    unkeyed === undefined
      ? JSON.stringify([dateTimeKeys.entries, numberKeys.entries, listKeys.entries])
      : undefined;
  let resolved = key === undefined ? undefined : resolvedByKey.get(key);

  if (resolved === undefined) {
    const dateTime = frozenCopies<Intl.DateTimeFormatOptions>(dateTimeStyles);
    const number = frozenCopies<NumberStyle>(numberStyles);
    const list = frozenCopies<Intl.ListFormatOptions>(listStyles);
    const id = nextFormatsId;
    nextFormatsId += 1;
    resolved = {
      id,
      messageDate: mergeBuiltins(BUILTIN_DATE, dateTime),
      messageTime: mergeBuiltins(BUILTIN_TIME, dateTime),
      messageNumber: mergeBuiltins(BUILTIN_NUMBER, number),
      named: { dateTime, number, list },
      unkeyed,
    };
    if (key !== undefined) {
      setBounded(resolvedByKey, key, resolved, MAX_RESOLVED_FORMATS);
    }
  }

  if (
    unkeyed === undefined &&
    (dateTimeIn === undefined || isDataProperty(formats, "dateTime")) &&
    (numberIn === undefined || isDataProperty(formats, "number")) &&
    (listIn === undefined || isDataProperty(formats, "list"))
  ) {
    const dtSnap = buildKindSnapshot(dateTimeIn, dateTimeStyles);
    const numSnap = dtSnap === undefined ? undefined : buildKindSnapshot(numberIn, numberStyles);
    const listSnap = numSnap === undefined ? undefined : buildKindSnapshot(listIn, listStyles);

    if (dtSnap !== undefined && numSnap !== undefined && listSnap !== undefined) {
      resolvedByRef.set(formats, {
        frozen: Object.isFrozen(formats) && dtSnap.frozen && numSnap.frozen && listSnap.frozen,
        dt: dtSnap.snap,
        num: numSnap.snap,
        list: listSnap.snap,
        resolved,
      });
    }
  }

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

/**
 * Whether a formatter built from the app's style `name` of `kind` may be remembered: every one of its option values has
 * a key (see `optionKey`), so it reads alike on every use.
 *
 * @param formats - The prepared formats.
 * @param kind - The style's kind.
 * @param name - The style's name.
 * @returns `false` for a style whose formatter must be built afresh on each use.
 */
export function isStyleKeyed(formats: ResolvedFormats, kind: StyleKind, name: string): boolean {
  return formats.unkeyed === undefined || !formats.unkeyed[kind].has(name);
}

// A style's own enumerable options, each read once.
type OwnOptions = ReadonlyArray<readonly [string, OptionValue]>;

function ownStyles(
  styles: Readonly<Record<string, Readonly<IntlOptions>>> | undefined
): ReadonlyArray<readonly [string, OwnOptions]> {
  return styles === undefined
    ? []
    : Object.entries(styles).map(([name, options]): readonly [string, OwnOptions] => [
        name,
        ownOptions(options),
      ]);
}

// One kind's styles as a cache key reads them: the keyed ones' tagged options, and the names of those without a key.
type StyleKeys = {
  readonly entries: Array<[string, Array<[string, string]>]>;
  readonly unkeyed: Set<string>;
};

function styleKeys(styles: ReadonlyArray<readonly [string, OwnOptions]>): StyleKeys {
  const entries: Array<[string, Array<[string, string]>]> = [];
  const unkeyed = new Set<string>();

  for (const [name, options] of styles) {
    const keyed = taggedOptions(options);

    if (keyed === undefined) {
      unkeyed.add(name);
    } else {
      entries.push([name, keyed]);
    }
  }

  return { entries, unkeyed };
}

function frozenCopies<O extends Intl.DateTimeFormatOptions | NumberStyle | Intl.ListFormatOptions>(
  styles: ReadonlyArray<readonly [string, OwnOptions]>
): Readonly<Record<string, Readonly<O>>> {
  return styles.length === 0
    ? EMPTY_RECORD
    : Object.fromEntries(
        // SAFETY: the entries are an `O`'s own options, read once; an object of them has the same options and values.
        styles.map(([name, options]) => [name, Object.freeze(Object.fromEntries(options) as O)])
      );
}

/**
 * A style option's value: every `Intl` date, number and list option is text, a number or a boolean. An untyped caller
 * may pass anything else (`null`, a boxed string, an array).
 */
type OptionValue = string | number | boolean | null | undefined;

// JSON writes `undefined`, `NaN`, `±Infinity` as `null` and `-0` as `0`, so a JSON key could hide options Intl tells
// apart (an `Infinity` that throws behind an `undefined` that does not). Each value is tagged by its type instead, and
// `null`, immutable as the primitives are, by its own tag. Any other value has no key (`undefined`): Intl converts it
// itself, by rules a key would have to copy (a boxed string's text, an array's `toString`), and it may change between
// calls, so whatever reads one builds its formatter uncached.
function optionKey(value: OptionValue): string | undefined {
  if (value === null) {
    return "z";
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- an option's value is text, a number or a boolean; the tag is which
  switch (typeof value) {
    case "undefined":
      return "u";
    case "string":
      return `s${value}`;
    case "number":
      return Object.is(value, -0) ? "n-0" : `n${String(value)}`;
    case "boolean":
      return value ? "T" : "F";
    default:
      return undefined;
  }
}

type IntlOptions =
  | Intl.DateTimeFormatOptions
  | NumberStyle
  | Intl.ListFormatOptions
  | Intl.RelativeTimeFormatOptions;

// One options object's own enumerable options, each value read once. Throws on an untyped caller's `null` options, as
// `Intl` does.
function ownOptions(options: Readonly<IntlOptions>): OwnOptions {
  return Object.entries(options);
}

// Own options losslessly: each paired with its type-tagged value. `undefined` when a value has no key.
function taggedOptions(options: OwnOptions): Array<[string, string]> | undefined {
  const tagged: Array<[string, string]> = [];

  for (const [option, value] of options) {
    const key = optionKey(value);

    if (key === undefined) {
      return undefined;
    }

    tagged.push([option, key]);
  }

  return tagged;
}

// The process-wide formatter for `locales` and `options`' own options, read once: the same values key the cache and,
// on a miss, build the formatter, so a formatter is shared only by options Intl reads alike: an inherited option is in
// neither, a getter that changes a sibling option cannot store one formatter under another's key, and options Intl
// tells apart (an `Infinity` it rejects, a `null` it reads as 0) never share a formatter. Options with a value that has
// no key (see `optionKey`) build a formatter uncached, and so does an untyped caller's `null` or primitive options value,
// passed to the constructor as given so it applies its own validation in its own order (`Intl.ListFormat` rejects
// `false`, where `{}` from enumerating it would not, and checks the locale before rejecting `null`). A function is an
// options object: its own enumerable options are read as any object's.
function cachedFormatter<O extends IntlOptions, F>(
  cache: Map<string, F>,
  locales: Intl.LocalesArgument,
  options: Readonly<O> | undefined,
  create: (locales: Intl.LocalesArgument, options: O | undefined) => F
): F {
  // An untyped caller's options, which the types rule out as `null` or a primitive.
  const given: unknown = options;

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- an untyped caller's null or primitive options reach the constructor as given
  if (given === null || (given !== undefined && typeof given !== "object" && typeof given !== "function")) {
    return create(locales, options);
  }

  const own = options === undefined ? undefined : ownOptions(options);
  const tagged = own === undefined ? "u" : taggedOptions(own);
  const key = tagged === undefined ? undefined : JSON.stringify([locales, tagged]);
  const cached = key === undefined ? undefined : cache.get(key);

  if (cached !== undefined) {
    return cached;
  }

  // SAFETY: the entries are an `O`'s own options, read once; an object of them has the same options and values.
  const created = create(locales, own === undefined ? undefined : (Object.fromEntries(own) as O));

  if (key !== undefined) {
    setBounded(cache, key, created, MAX_INTL_FORMATS);
  }

  return created;
}

/** Process-wide lazy Intl cache for a single locale tag. */
export type LocaleCache = {
  /** The full locale tag passed to `Intl`. */
  readonly locale: string;
  /** Lazily constructed default `Intl.NumberFormat(locale)`. */
  numDef?: Intl.NumberFormat;
  /** Lazy memo table of `numDef.format(n)` for integers `0..1000` (excluding `-0`). */
  numSmall?: Array<string | undefined>;
  /** 1-slot inline cache for the most recent integer outside `0..1000`. */
  lastNumKey?: number;
  lastNumVal?: string;
  /** Bounded memo map of `numDef.format(n)` for other finite integers (excluding `-0`). */
  numMemo?: Map<number, string>;
  /** Lazily constructed cardinal (`plural`) rules and memos. */
  cardinal?: PluralCache;
  /** Lazily constructed ordinal (`selectordinal`) rules and memos. */
  ordinal?: PluralCache;
};

/** One plural type's `Intl.PluralRules` for a locale, with its memos of `rules.select(n)`. */
type PluralCache = {
  readonly rules: Intl.PluralRules;
  /** Memo table for integers `0..100` (`-0` takes 0's slot, as Intl selects alike). */
  readonly small: Array<string | undefined>;
  /** Bounded memo for other numbers. */
  readonly memo: Map<number, string>;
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
  return (loc.numDef ??= new Intl.NumberFormat(loc.locale));
}

/**
 * Format a number with the locale's default `Intl.NumberFormat`, using a bounded memo of actual `Intl.NumberFormat`
 * outputs for finite integers (excluding `-0`). Any other value (a fraction, `-0`, a bigint, a decimal string, or what
 * an untyped `format.number` caller passes) goes to `Intl.NumberFormat.format` as given, which converts it itself.
 *
 * @param loc - The locale's cache.
 * @param value - The value to format.
 * @returns The formatted string.
 */
export function formatDefaultNumber(loc: LocaleCache, value: string | number | bigint): string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- only a primitive number takes the integer memo; the discriminant for integer memoization
  if (typeof value === "number" && Number.isInteger(value) && (value !== 0 || 1 / value > 0)) {
    if (value >= 0 && value <= SMALL_NUM_LIMIT) {
      const small = (loc.numSmall ??= Array.from<string | undefined>({ length: SMALL_NUM_LIMIT + 1 }));

      return (small[value] ??= defaultNumberFormat(loc).format(value));
    }

    if (loc.lastNumKey === value && loc.lastNumVal !== undefined) {
      return loc.lastNumVal;
    }

    const memo = (loc.numMemo ??= new Map<number, string>());
    let formatted = memo.get(value);

    if (formatted === undefined) {
      formatted = defaultNumberFormat(loc).format(value);
      setBounded(memo, value, formatted, NUM_MEMO_LIMIT);
    }

    loc.lastNumKey = value;
    loc.lastNumVal = formatted;

    return formatted;
  }

  // SAFETY: ES2022 lib declares `Intl.NumberFormat.format(number | bigint)`, while ECMA-402 ToIntlMathematicalValue
  // converts any value itself, a decimal string without float64 precision loss.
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
  const plural = isOrdinal
    ? (loc.ordinal ??= newPluralCache(loc.locale, "ordinal"))
    : (loc.cardinal ??= newPluralCache(loc.locale, "cardinal"));

  if (n >= 0 && n <= SMALL_PLURAL_LIMIT && Number.isInteger(n)) {
    return (plural.small[n] ??= plural.rules.select(n));
  }

  let cat = plural.memo.get(n);

  if (cat === undefined) {
    cat = plural.rules.select(n);
    setBounded(plural.memo, n, cat, PLURAL_MEMO_LIMIT);
  }

  return cat;
}

function newPluralCache(locale: string, type: Intl.PluralRuleType): PluralCache {
  return {
    rules: new Intl.PluralRules(locale, { type }),
    small: Array.from<string | undefined>({ length: SMALL_PLURAL_LIMIT + 1 }),
    memo: new Map<number, string>(),
  };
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
  return cachedFormatter(
    numberFormats,
    locales,
    options as Readonly<Intl.NumberFormatOptions> | undefined,
    newNumberFormat
  );
}

function newNumberFormat(
  locales: Intl.LocalesArgument,
  options: Intl.NumberFormatOptions | undefined
): Intl.NumberFormat {
  return new Intl.NumberFormat(locales, options);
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
  return cachedFormatter(dateTimeFormats, locales, options, newDateTimeFormat);
}

function newDateTimeFormat(
  locales: Intl.LocalesArgument,
  options: Intl.DateTimeFormatOptions | undefined
): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locales, options);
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
  return cachedFormatter(relativeTimeFormats, locale, options, newRelativeTimeFormat);
}

function newRelativeTimeFormat(
  locales: Intl.LocalesArgument,
  options: RelativeTimeFormatOptions | undefined
): Intl.RelativeTimeFormat {
  return new Intl.RelativeTimeFormat(locales, options);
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
  return cachedFormatter(listFormats, locale, options, newListFormat);
}

function newListFormat(
  locales: Intl.LocalesArgument,
  options: Intl.ListFormatOptions | undefined
): Intl.ListFormat {
  return new Intl.ListFormat(locales, options);
}

/** Resolved `OP_NUM` slot: its `Intl.NumberFormat`, optional `::scale/N` multiplier, and bounded output memo. */
export type CachedNumberFormat = {
  readonly nf: Intl.NumberFormat;
  readonly scale: number | undefined;
  lastKey?: number;
  lastVal?: string;
  memo?: Map<number, string>;
};

/** Resolved `OP_DATE`/`OP_TIME` slot: its `Intl.DateTimeFormat` and bounded timestamp output memo. */
export type CachedDateTimeFormat = {
  readonly dtf: Intl.DateTimeFormat;
  lastKey?: number;
  lastVal?: string;
  memo?: Map<number, string>;
};

/** Pre-compiled plain-text evaluator closure for a structured catalog entry. */
export type TextEvaluator = (values: Readonly<Record<string, string | number | bigint | Date>>) => string;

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
  dateFmt?: Array<CachedDateTimeFormat | undefined>;
  /** O(1) cache of `OP_TIME` formatters, indexed by `ts`. */
  timeFmt?: Array<CachedDateTimeFormat | undefined>;
  /** Cached default `{d, date}` formatter in `locale` + `timeZone`. */
  dateDef?: CachedDateTimeFormat;
  /** Cached default `{d, time}` formatter (`time.medium`) in `locale` + `timeZone`. */
  timeDef?: CachedDateTimeFormat;
  /** Cached named formatters for `format.number/dateTime/list` with no overrides. */
  namedNum?: Map<string, Intl.NumberFormat>;
  namedDate?: Map<string, Intl.DateTimeFormat>;
  namedList?: Map<string, Intl.ListFormat>;
  /** Cached `format.relativeTime` formatters with no style or numbering system, by `numeric`. */
  relDef?: { auto?: Intl.RelativeTimeFormat; always?: Intl.RelativeTimeFormat };
  /** Recent `format.relativeTime` formatters with a text style or numbering system, by `numeric`, style and system. */
  relStyled?: Map<string, Intl.RelativeTimeFormat>;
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
  /** Key -> plain string, compiled `TextEvaluator`, or `LITERAL_SOURCE` for `t`/`t.from` fast path; bounded by `MAX_LOOKUP_ENTRIES`. */
  readonly fast: Map<string, string | TextEvaluator | typeof LITERAL_SOURCE>;
  /** Lazily allocated set of English-fallback wire keys (only when `catalog.e` is present). */
  english?: ReadonlySet<string>;
  /** Set once the locale passed intl-messageformat's locale check (`assertBoundLocale`). */
  localeValid?: true;
  /** Lazily created `EvalContext` for `SOURCE_LOCALE`, only when an English-fallback entry executes. */
  en?: EvalContext;
};

type CatalogSlot = {
  readonly first: LocaleBound;
  last: LocaleBound;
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
  return (ctx.loc ??= localeCacheOf(ctx.locale));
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
    fast: new Map<string, string | TextEvaluator | typeof LITERAL_SOURCE>(),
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
    boundByCatalog.set(catalog, { first, last: first });

    return first;
  }

  const { first, last } = slot;

  if (first.locale === locale && first.timeZone === timeZone && first.formats === resolved) {
    return first;
  }

  if (last.locale === locale && last.timeZone === timeZone && last.formats === resolved) {
    return last;
  }

  const key = JSON.stringify([locale, timeZone, resolved.id]);
  const more = (slot.more ??= new Map<string, LocaleBound>());
  let bound = more.get(key);

  if (bound === undefined) {
    bound = makeBound(catalog, locale, timeZone, resolved);
    setBounded(more, key, bound, MAX_CATALOG_BINDINGS - 1);
  }

  slot.last = bound;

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

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- entry is a plain string, `LITERAL_SOURCE` symbol, or structured IR tuple
  if (typeof entry === "string" || entry === LITERAL_SOURCE) {
    setBounded(bound.fast, key, entry, MAX_LOOKUP_ENTRIES);
  }
}

/**
 * Remember a compiled plain-text evaluator for `key` in `bound.fast`, bounded by `MAX_LOOKUP_ENTRIES`.
 *
 * @param bound - The binding.
 * @param key - The lookup key.
 * @param evaluator - The compiled text evaluator.
 */
export function rememberFast(bound: LocaleBound, key: string, evaluator: TextEvaluator): void {
  setBounded(bound.fast, key, evaluator, MAX_LOOKUP_ENTRIES);
}

/**
 * Lazily obtain the `SOURCE_LOCALE` formatting context for an English-fallback entry in `bound`.
 *
 * @param bound - The target locale's binding.
 * @returns The English fallback context sharing `styles`, `timeZone` and `formats`.
 */
export function englishContextOf(bound: LocaleBound): EvalContext {
  return (bound.en ??= makeEvalContext(bound, SOURCE_LOCALE, bound.timeZone, bound.formats));
}

/**
 * Resolve and cache the `Intl.NumberFormat` and optional `scale` for an `OP_NUM` style index in `ctx.ns`.
 *
 * @param ctx - The formatting context.
 * @param styleIdx - Index into `ctx.ns`.
 * @returns The cached number formatter and optional scale.
 */
export function resolveBoundNumber(ctx: EvalContext, styleIdx: number): CachedNumberFormat {
  const numFmt = (ctx.numFmt ??= []);
  const cached = numFmt[styleIdx];

  if (cached !== undefined) {
    return cached;
  }

  const style = ctx.ns?.[styleIdx];
  const opts = styleOptions(ctx.formats.messageNumber, style);
  const nf = opts === undefined ? defaultNumberFormat(localeOf(ctx)) : cachedNumberFormat(ctx.locale, opts);
  const entry: CachedNumberFormat = {
    nf,
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- intl-messageformat scales only by a truthy `scale`: `null`, `0` and `NaN` leave the value as is
    scale: opts?.scale || undefined,
  };

  if (isSlotKeyed(ctx, "number", style)) {
    numFmt[styleIdx] = entry;
  }

  return entry;
}

/**
 * Whether a style slot's formatter may be cached once per bound context (inline styles and keyed named styles).
 *
 * @param ctx - The formatting context.
 * @param kind - The style kind (`number` or `dateTime`).
 * @param style - The style entry from `ctx.ns`, `ctx.ds`, or `ctx.ts`.
 * @returns `true` when the resolved formatter slot is stable across calls.
 */
export function isSlotKeyed(
  ctx: EvalContext,
  kind: StyleKind,
  style: IrNumberStyle | IrDateTimeStyle | undefined
): boolean {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a style slot is a named style string or stripped options object
  return typeof style !== "string" || isStyleKeyed(ctx.formats, kind, style);
}

// A style slot's options: a named style from the merged table (own names only), or the options written inline.
function styleOptions<O extends object>(
  table: Readonly<Record<string, Readonly<O>>>,
  style: string | Readonly<O> | undefined
): Readonly<O> | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a style slot is a named style string or stripped options object
  return typeof style === "string" ? (Object.hasOwn(table, style) ? table[style] : undefined) : style;
}

function withIcuTimeZone(
  opts: Readonly<Intl.DateTimeFormatOptions> | undefined,
  timeZone: string
): Intl.DateTimeFormatOptions {
  // Nullish coalescing (not `||`): an explicitly empty `timeZone: ""` in a named style must reach `Intl.DateTimeFormat`
  // so invalid styles are rejected during `compileCatalog`, matching `IntlMessageFormat`.
  return opts === undefined ? { timeZone } : { ...opts, timeZone: opts.timeZone ?? timeZone };
}

function formatMemoizedNumber(entry: CachedNumberFormat, num: number): string {
  if (!Number.isFinite(num) || (num === 0 && 1 / num < 0)) {
    return entry.nf.format(num);
  }

  if (entry.lastKey === num && entry.lastVal !== undefined) {
    return entry.lastVal;
  }

  const memo = (entry.memo ??= new Map<number, string>());
  let formatted = memo.get(num);

  if (formatted === undefined) {
    formatted = entry.nf.format(num);
    setBounded(memo, num, formatted, NUM_MEMO_LIMIT);
  }

  entry.lastKey = num;
  entry.lastVal = formatted;

  return formatted;
}

/**
 * Format a numeric value through a resolved `CachedNumberFormat`, with a bounded per-slot memo for finite primitive
 * numbers (excluding `-0`).
 *
 * @param entry - The resolved number formatter slot.
 * @param raw - The numeric argument value.
 * @returns The formatted string.
 */
export function formatCachedNumber(entry: CachedNumberFormat, raw: string | number | bigint): string {
  const { nf, scale } = entry;

  if (scale !== undefined) {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- raw is `string | number | bigint`, and bigint scales without float coercion
    if (typeof raw === "bigint") {
      if (!Number.isInteger(scale)) {
        throw new TypeError(
          `Cannot apply fractional scale ${scale} to bigint value. Scale must be an integer when formatting bigint.`
        );
      }

      return nf.format(raw * BigInt(scale));
    }

    return formatMemoizedNumber(entry, Number(raw) * scale);
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- only finite primitive numbers (excluding -0) take the memo
  if (typeof raw === "number") {
    return formatMemoizedNumber(entry, raw);
  }

  // SAFETY: ES2022 lib declares `Intl.NumberFormat.format(number | bigint)`, while ECMA-402 ToIntlMathematicalValue
  // converts any value itself, a decimal string without float64 precision loss.
  return nf.format(raw as number | bigint);
}

/**
 * Resolve and cache the `CachedDateTimeFormat` slot for an optional `OP_DATE` or `OP_TIME` index.
 *
 * @param ctx - The formatting context.
 * @param styleIdx - Optional index into `ctx.ds` or `ctx.ts`.
 * @param isTime - `true` for `{x, time}`, `false` for `{x, date}`.
 * @returns The cached formatter slot.
 */
export function resolveBoundDateTimeSlot(
  ctx: EvalContext,
  styleIdx: number | undefined,
  isTime: boolean
): CachedDateTimeFormat {
  if (styleIdx === undefined) {
    if (!isTime) {
      return (ctx.dateDef ??= { dtf: cachedDateTimeFormat(ctx.locale, { timeZone: ctx.timeZone }) });
    }

    if (ctx.timeDef !== undefined) {
      return ctx.timeDef;
    }

    // `{t, time}` is `time.medium`, which the app's own `medium` style may override.
    const slot: CachedDateTimeFormat = {
      dtf: cachedDateTimeFormat(ctx.locale, withIcuTimeZone(ctx.formats.messageTime.medium, ctx.timeZone)),
    };

    if (isStyleKeyed(ctx.formats, "dateTime", "medium")) {
      ctx.timeDef = slot;
    }

    return slot;
  }

  const pool = isTime ? (ctx.timeFmt ??= []) : (ctx.dateFmt ??= []);
  const cached = pool[styleIdx];

  if (cached !== undefined) {
    return cached;
  }

  const style = isTime ? ctx.ts?.[styleIdx] : ctx.ds?.[styleIdx];
  const opts = styleOptions(isTime ? ctx.formats.messageTime : ctx.formats.messageDate, style);
  const slot: CachedDateTimeFormat = {
    dtf: cachedDateTimeFormat(ctx.locale, withIcuTimeZone(opts, ctx.timeZone)),
  };

  if (isSlotKeyed(ctx, "dateTime", style)) {
    pool[styleIdx] = slot;
  }

  return slot;
}

/**
 * Format an epoch millisecond timestamp through a `CachedDateTimeFormat`, with a bounded per-slot memo keyed by
 * ECMA-262 `TimeClip` integer ms (out-of-range and `NaN` values go directly to `Intl.DateTimeFormat.format`).
 *
 * @param slot - The resolved formatter slot.
 * @param timestamp - The timestamp in milliseconds.
 * @returns The formatted date or time string.
 */
export function formatCachedDateTime(slot: CachedDateTimeFormat, timestamp: number): string {
  if (timestamp >= -MAX_TIME_MS && timestamp <= MAX_TIME_MS) {
    const clipped = Number.isInteger(timestamp) ? timestamp : Math.trunc(timestamp);
    const key = clipped === 0 ? 0 : clipped;

    if (slot.lastKey === key && slot.lastVal !== undefined) {
      return slot.lastVal;
    }

    const memo = (slot.memo ??= new Map<number, string>());
    let formatted = memo.get(key);

    if (formatted === undefined) {
      formatted = slot.dtf.format(key);
      setBounded(memo, key, formatted, DATE_MEMO_LIMIT);
    }

    slot.lastKey = key;
    slot.lastVal = formatted;

    return formatted;
  }

  return slot.dtf.format(timestamp);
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
  return resolveBoundDateTimeSlot(ctx, styleIdx, isTime).dtf;
}
