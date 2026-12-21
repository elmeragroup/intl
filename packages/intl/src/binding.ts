// A compiled catalog bound to what it formats in, with the entries looked up so far.
import { appendBounded, setBounded } from "./bounded";
import type { Catalog } from "./catalog";
import { CATALOG_VERSION, readCatalogEntry, SOURCE_LOCALE } from "./catalog";
import type { Evaluator } from "./icu";
import { evaluatorOf } from "./icu";
import type { EvalContext, Formats } from "./icu-cache";
import { resolveFormats } from "./icu-cache";
import { hashKey } from "./message";

/** A catalog entry ready to run: its text, or its evaluator. */
export type BoundEntry = string | Evaluator;

/** A catalog bound to a locale, time zone and formats, shared by every `createIntl` call with the same four. */
export type LocaleBound = EvalContext & {
  readonly styles: Catalog;
  /** The entries looked up so far, by `keyOf(source, context)`, and each plain source the catalog lacks as itself. */
  readonly table: Map<string, BoundEntry>;
  /** The wire keys of the entries compiled from the English source for want of a translation. */
  readonly english: ReadonlySet<string>;
  /** The context those entries format in, once one was looked up. */
  en?: EvalContext;
  /** What `Intl` answered for the locale; unset until it took it for a valid tag. */
  supported?: ReadonlyArray<string>;
};

const MAX_BINDINGS = 16;
const MAX_ENTRIES = 16_384;
const bindings = new WeakMap<Catalog, Array<LocaleBound>>();

/**
 * Bind a compiled catalog to a locale, time zone and formats, reusing the binding across requests. Each catalog keeps a
 * bounded number, its first one always, so arbitrary locale and zone probes neither leak memory nor drop the app's own.
 *
 * @param catalog - The compiled catalog.
 * @param locale - The locale.
 * @param timeZone - The IANA time zone.
 * @param formats - The app's formats, if any.
 * @returns The binding.
 * @throws When `catalog.v` is not `CATALOG_VERSION`.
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
  let bounds = bindings.get(catalog);

  if (bounds === undefined) {
    bounds = [];
    bindings.set(catalog, bounds);
  }

  for (const bound of bounds) {
    if (bound.locale === locale && bound.timeZone === timeZone && bound.formats === resolved) {
      return bound;
    }
  }

  return appendBounded(
    bounds,
    {
      locale,
      timeZone,
      formats: resolved,
      styles: catalog,
      formatters: {},
      table: new Map(),
      english: new Set(catalog.e),
    },
    MAX_BINDINGS
  );
}

/**
 * Look `key` up in the catalog and remember its entry, ready to run. An entry compiled from the English source formats in
 * English whatever the locale. Any other needs a valid one: an invalid tag (`en_US`) throws on every call, as
 * intl-messageformat's `resolveLocale` does, since what throws is not remembered.
 *
 * @param bound - The binding.
 * @param key - `keyOf(source, context)`.
 * @returns The entry, or `undefined` when the catalog lacks the key.
 * @throws A `RangeError` when the binding's locale is no valid BCP 47 tag.
 */
export function lookUp(bound: LocaleBound, key: string): BoundEntry | undefined {
  const hash = hashKey(key);
  const entry = readCatalogEntry(bound.styles, hash);

  if (entry === undefined) {
    return undefined;
  }

  let ctx: EvalContext = bound;

  if (bound.english.has(hash)) {
    ctx = bound.en ??= { ...bound, locale: SOURCE_LOCALE, formatters: {} };
  } else {
    bound.supported ??= Intl.NumberFormat.supportedLocalesOf(bound.locale);
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- an entry is its text or an IR tuple
  const ready = typeof entry === "string" ? entry : evaluatorOf(entry, ctx);
  rememberEntry(bound, key, ready);

  return ready;
}

/**
 * Remember what `key` resolves to, within a bound, so neither a catalog larger than it nor arbitrary strings passed as
 * sources grow the binding without limit.
 *
 * @param bound - The binding.
 * @param key - The key.
 * @param entry - What it resolves to.
 */
export function rememberEntry(bound: LocaleBound, key: string, entry: BoundEntry): void {
  setBounded(bound.table, key, entry, MAX_ENTRIES);
}
