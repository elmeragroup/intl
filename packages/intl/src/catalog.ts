// The compiled catalog: what `compileCatalog` (the tools' `/compile`) emits and the runtime executes directly with no
// ICU parser and no decode step. Entries are keyed by `hashKey(keyOf(source, context))`; plain messages are bare
// strings, structured messages are compact executable tuples referencing deduplicated typed style pools (`ns`, `ds`,
// `ts`). The IR exists only in generated output, never in a committed file, so `CATALOG_VERSION` can change freely.

/**
 * The locale sources are written in. Its catalog compiles the msgids, and an entry compiled from the source for want
 * of a translation formats in it.
 */
export const SOURCE_LOCALE = "en";

/** Version of the catalog shape and its executable IR. The runtime rejects a catalog of another version. */
export const CATALOG_VERSION = 2;

/** ECMA-402 `Intl.NumberFormat` options (including v3 fields), as next-intl types a number style. */
export type NumberStyle = Omit<Intl.NumberFormatOptions, "signDisplay" | "useGrouping"> & {
  localeMatcher?: "lookup" | "best fit";
  style?: "decimal" | "percent" | "currency" | "unit";
  compactDisplay?: "short" | "long";
  currencyDisplay?: "symbol" | "code" | "name" | "narrowSymbol";
  currencySign?: "standard" | "accounting";
  notation?: "standard" | "scientific" | "engineering" | "compact";
  signDisplay?: "auto" | "always" | "never" | "exceptZero" | "negative";
  unit?: string;
  unitDisplay?: "long" | "short" | "narrow";
  numberingSystem?: string;
  minimumIntegerDigits?: number;
  minimumSignificantDigits?: number;
  maximumSignificantDigits?: number;
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  trailingZeroDisplay?: "auto" | "stripIfInteger";
  roundingPriority?: "auto" | "morePrecision" | "lessPrecision";
  roundingIncrement?: number;
  roundingMode?:
    | "ceil"
    | "floor"
    | "expand"
    | "trunc"
    | "halfCeil"
    | "halfFloor"
    | "halfExpand"
    | "halfTrunc"
    | "halfEven";
  useGrouping?: "min2" | "auto" | "always" | boolean;
};

/** Stripped number skeleton options stored in `catalog.ns`, including an optional `::scale/N` multiplier. */
export type IrNumberOptions = NumberStyle & {
  /** Multiplier from a `::scale/N` skeleton token, applied before formatting. */
  readonly scale?: number;
};

/** One entry in `catalog.ns`: a named number style reference, or stripped number skeleton options. */
export type IrNumberStyle = string | Readonly<IrNumberOptions>;

/** One entry in `catalog.ds` or `catalog.ts`: a named date/time style reference, or stripped skeleton options. */
export type IrDateTimeStyle = string | Readonly<Intl.DateTimeFormatOptions>;

/** Deduplicated typed style pools referenced by `OP_NUM` (`ns`), `OP_DATE` (`ds`) and `OP_TIME` (`ts`). */
export type CatalogStyles = {
  /** Number styles indexed by `OP_NUM`. */
  readonly ns?: ReadonlyArray<IrNumberStyle> | undefined;
  /** Date styles indexed by `OP_DATE`. */
  readonly ds?: ReadonlyArray<IrDateTimeStyle> | undefined;
  /** Time styles indexed by `OP_TIME`. */
  readonly ts?: ReadonlyArray<IrDateTimeStyle> | undefined;
};

/** Opcode: general sequence of literals, `#` (`0`), and structured expressions. */
export const OP_SEQ = 0;
/** Opcode: specialized single plain variable interpolation `[OP_VAR1, l0, arg, l1]`. */
export const OP_VAR1 = 1;
/** Opcode: specialized two plain variable interpolation `[OP_VAR2, l0, a0, l1, a1, l2]`. */
export const OP_VAR2 = 2;
/** Opcode: specialized plural branch with a single `#`: `[OP_POUND1, l0, l1]`. */
export const OP_POUND1 = 3;
/** Opcode: plain variable `{arg}` inside a sequence. */
export const OP_ARG = 4;
/** Opcode: formatted number `{arg, number, ...}` with optional `catalog.ns` style index. */
export const OP_NUM = 5;
/** Opcode: formatted date `{arg, date, ...}` with optional `catalog.ds` style index. */
export const OP_DATE = 6;
/** Opcode: formatted time `{arg, time, ...}` with optional `catalog.ts` style index. */
export const OP_TIME = 7;
/** Opcode: select `{arg, select, ...}` with hoisted `other` branch. */
export const OP_SELECT = 8;
/** Opcode: cardinal plural `{arg, plural, ...}` with separate exact/category maps and hoisted `other`. */
export const OP_PLURAL = 9;
/** Opcode: ordinal plural `{arg, selectordinal, ...}` with separate exact/category maps and hoisted `other`. */
export const OP_ORDINAL = 10;
/** Opcode: rich tag `<tag>body</tag>`; positional tags `x0..xN` are stored as numeric indices `0..N`. */
export const OP_TAG = 11;

/** Map from select key, exact plural value (without leading `=`), or CLDR plural category to its compiled branch. */
export type IrBranchMap = Readonly<Record<string, IrEntry>>;

/** One element inside an `OP_SEQ` tuple: a literal string, `0` for `#`, or a structured expression. */
export type IrPart = string | 0 | IrExpr;

/** One executable structured message node. */
export type IrExpr =
  | readonly [typeof OP_SEQ, ReadonlyArray<IrPart>]
  | readonly [typeof OP_VAR1, string, string, string]
  | readonly [typeof OP_VAR2, string, string, string, string, string]
  | readonly [typeof OP_POUND1, string, string]
  | readonly [typeof OP_ARG, string]
  | readonly [typeof OP_NUM, string]
  | readonly [typeof OP_NUM, string, number]
  | readonly [typeof OP_DATE, string]
  | readonly [typeof OP_DATE, string, number]
  | readonly [typeof OP_TIME, string]
  | readonly [typeof OP_TIME, string, number]
  | readonly [typeof OP_SELECT, string, IrBranchMap, IrEntry]
  | readonly [typeof OP_PLURAL, string, IrBranchMap | 0, IrBranchMap | 0, IrEntry]
  | readonly [typeof OP_PLURAL, string, IrBranchMap | 0, IrBranchMap | 0, IrEntry, number]
  | readonly [typeof OP_ORDINAL, string, IrBranchMap | 0, IrBranchMap | 0, IrEntry]
  | readonly [typeof OP_ORDINAL, string, IrBranchMap | 0, IrBranchMap | 0, IrEntry, number]
  | readonly [typeof OP_TAG, string | number, IrEntry];

/** One compiled catalog entry or branch: a bare string for plain text, or an executable tuple. */
export type IrEntry = string | IrExpr;

/**
 * JSON-serializable wire view of `IrEntry` stored on `Catalog.m`. Uses `ReadonlyArray` rather than recursive fixed-length
 * tuples so framework serialization validators (such as TanStack Start's `ValidateSerializable`) do not hit circular
 * tuple-mapping limits on `Catalog`.
 */
export type IrWireEntry =
  | string
  | ReadonlyArray<string | number | Readonly<Record<string, IrWireEntry>> | IrWireEntry>;

declare const COMPILED: unique symbol;

/**
 * A locale's compiled catalog. Only `compileCatalog` from `@elmeragroup/intl/compile` makes one (through a `*.po` import,
 * `loadCatalog` or `compileCatalog` itself), so a raw PO or a JSON object of translations cannot be passed where a
 * catalog is expected. Plain JSON at runtime: the brand is type-only, so the catalog crosses Flight and loader data.
 */
export type Catalog = {
  /** `CATALOG_VERSION` of the compiler that made it, which may be another package version's. */
  readonly v: number;
  /** Entries by hashed key. An entry whose message is its own source text is left out (see `isLiteralSource`). */
  readonly m: Readonly<Record<string, IrWireEntry>>;
  /** Deduplicated number styles indexed by `OP_NUM`; omitted when empty. */
  readonly ns?: ReadonlyArray<IrNumberStyle>;
  /** Deduplicated date styles indexed by `OP_DATE`; omitted when empty. */
  readonly ds?: ReadonlyArray<IrDateTimeStyle>;
  /** Deduplicated time styles indexed by `OP_TIME`; omitted when empty. */
  readonly ts?: ReadonlyArray<IrDateTimeStyle>;
  /** Hashed keys of entries compiled from the English source for want of a translation; they format in `en`. */
  readonly e?: ReadonlyArray<string>;
  readonly [COMPILED]: true;
};

/**
 * Read a compiled `IrEntry` from `catalog.m` by wire hash, using `Object.hasOwn` to guard against prototype keys.
 *
 * @param catalog - The branded compiled catalog.
 * @param hash - The wire key from `hashKey`.
 * @returns The compiled entry, or `undefined` when absent.
 */
export function readCatalogEntry(catalog: Catalog, hash: string): IrEntry | undefined {
  const { m } = catalog;

  if (!Object.hasOwn(m, hash)) {
    return undefined;
  }

  // SAFETY: `makeCatalog` is the sole branded constructor of `Catalog` and only populates `m` with validated `IrEntry`
  // values; `IrWireEntry` widens only the tuple-length precision for framework serialization validators.
  return m[hash] as IrEntry | undefined;
}

// `Catalog` without its brand, writable while `makeCatalog` fills in the optional fields.
type CatalogPayload = { -readonly [K in keyof Omit<Catalog, typeof COMPILED>]: Catalog[K] };

/**
 * Make a catalog from compiled entries. For `compileCatalog` only: the entries must be its validated output.
 *
 * @param entries - Compiled IR entries by hashed key.
 * @param english - Hashed keys of the entries compiled from the English source.
 * @param styles - Deduplicated typed style pools referenced by style indices in `entries`.
 * @returns The catalog.
 */
export function makeCatalog(
  entries: ReadonlyArray<readonly [string, IrEntry]>,
  english: ReadonlyArray<string>,
  styles: CatalogStyles
): Catalog {
  const m = Object.fromEntries(entries);
  const catalog: CatalogPayload = { v: CATALOG_VERSION, m };

  if (styles.ns !== undefined && styles.ns.length > 0) {
    catalog.ns = styles.ns;
  }

  if (styles.ds !== undefined && styles.ds.length > 0) {
    catalog.ds = styles.ds;
  }

  if (styles.ts !== undefined && styles.ts.length > 0) {
    catalog.ts = styles.ts;
  }

  if (english.length > 0) {
    catalog.e = english;
  }

  // SAFETY: Catalog's brand is a declared-only symbol, so no runtime value carries it. compileCatalog is this
  // function's only caller, after checking every entry and style ships through JSON unchanged, validating each plain
  // literal statically (it parses to itself and cannot throw) and dry-formatting every other entry.
  return catalog as Catalog;
}

/**
 * Whether a source formats to its own text: it holds no ICU syntax and no apostrophe (an apostrophe may quote).
 * The compiler leaves such an entry out, and the runtime renders a missing key's source as is only when this holds,
 * so the two share this one predicate.
 *
 * @param source - The English ICU source.
 * @returns `true` when the source is its own rendering.
 */
export function isLiteralSource(source: string): boolean {
  for (let i = 0; i < source.length; i += 1) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII ICU syntax characters sit in single BMP code units
    const code = source.charCodeAt(i);

    if (code === 123 || code === 125 || code === 60 || code === 62 || code === 39) {
      return false;
    }
  }

  return true;
}

/** The custom HMR event the Vite plugin sends when a `.po` changes in dev; `/start`'s catalog reload listens. */
export const CATALOG_UPDATE_EVENT = "elmera-intl:catalog";
