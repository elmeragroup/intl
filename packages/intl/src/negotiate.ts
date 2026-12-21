// Accept-Language negotiation: which of an app's locales a request's header asks for. Pure and platform-neutral, so
// any host (a Next adapter, a Start server function, an Effect middleware) calls it with the header it read.

// Sticky concrete language range (RFC 4647 §2.1): a primary subtag of 1 to 8 letters and subtags of 1 to 8 letters or
// digits, matched in-place on header slices without substring allocations.
const CONCRETE_RANGE_STICKY = /[A-Za-z]{1,8}(?:-[A-Za-z\d]{1,8})*/uy;

/**
 * Options of `negotiateLocale`.
 *
 * @template L - The locales the app ships.
 */
export type NegotiateLocaleOptions<L extends string> = {
  /**
   * Ranges standing for a shipped locale, case-insensitive, checked along the lookup chain after the locales
   * themselves: `{ no: "nb", nn: "nb" }`, `{ "zh-HK": "zh-Hant" }`. Each target is written exactly as in `locales`.
   */
  readonly aliases?: Readonly<Record<string, L>>;
};

type Resolution = { readonly locale: string; readonly via: "name" | "alias" };

type ResolvedTable = {
  readonly names: ReadonlyMap<string, Resolution>;
  readonly lengthsDesc: ReadonlyArray<number>;
  readonly maxLen: number;
};

type CachedAliases = ResolvedTable & {
  readonly keys: ReadonlyArray<string>;
  readonly vals: ReadonlyArray<string>;
};

type CachedBase = ResolvedTable & {
  readonly localesCopy: ReadonlyArray<string>;
  readonly frozen: boolean;
  readonly shipped: ReadonlySet<string>;
  lastAliases: CachedAliases | undefined;
};

const BASE_CACHE = /* @__PURE__ */ new WeakMap<ReadonlyArray<string>, CachedBase>();
// Synchronous scratch buffers for parsed entries in multi-range headers; `negotiateLocale` invokes no user callbacks
// once `resolveTable` finishes, so sharing these eliminates per-call array allocations.
const SCRATCH_STARTS: Array<number> = [];
const SCRATCH_ENDS: Array<number> = [];
const SCRATCH_QUALITIES: Array<number> = [];

const CODE_TAB = 9;
const CODE_SPACE = 32;
const CODE_HYPHEN = 45;
const CODE_DOT = 46;
const CODE_ZERO = 48;
const CODE_ONE = 49;
const CODE_EQ = 61;
const CODE_UPPER_Q = 81;
const CODE_LOWER_Q = 113;

function isConcreteRangeSlice(text: string, start: number, end: number): boolean {
  if (start >= end) {
    return false;
  }
  CONCRETE_RANGE_STICKY.lastIndex = start;

  return CONCRETE_RANGE_STICKY.test(text) && CONCRETE_RANGE_STICKY.lastIndex === end;
}

function trimLeftOws(text: string, start: number, end: number): number {
  let i = start;
  while (i < end) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- RFC 9110 §5.6.3 OWS is ASCII space or horizontal tab
    const c = text.charCodeAt(i);
    if (c !== CODE_SPACE && c !== CODE_TAB) {
      break;
    }
    i += 1;
  }

  return i;
}

function trimRightOws(text: string, start: number, end: number): number {
  let i = end;
  while (i > start) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- RFC 9110 §5.6.3 OWS is ASCII space or horizontal tab
    const c = text.charCodeAt(i - 1);
    if (c !== CODE_SPACE && c !== CODE_TAB) {
      break;
    }
    i -= 1;
  }

  return i;
}

// Parse an Accept-Language weight (RFC 9110 §12.4.2) on `text[start..end)` into integer thousandths `0..1000`, or `-1`.
function parseWeightSlice(text: string, start: number, end: number): number {
  const len = end - start;
  if (len < 3 || len > 7) {
    return -1;
  }
  // oxlint-disable-next-line unicorn/prefer-code-point -- RFC 9110 §12.4.2 qvalues are strictly ASCII
  const q = text.charCodeAt(start);
  // oxlint-disable-next-line unicorn/prefer-code-point -- RFC 9110 §12.4.2 qvalues are strictly ASCII
  if ((q !== CODE_LOWER_Q && q !== CODE_UPPER_Q) || text.charCodeAt(start + 1) !== CODE_EQ) {
    return -1;
  }
  // oxlint-disable-next-line unicorn/prefer-code-point -- RFC 9110 §12.4.2 qvalues are strictly ASCII
  const first = text.charCodeAt(start + 2);
  if (first !== CODE_ZERO && first !== CODE_ONE) {
    return -1;
  }
  if (len === 3) {
    return first === CODE_ONE ? 1000 : 0;
  }
  // oxlint-disable-next-line unicorn/prefer-code-point -- RFC 9110 §12.4.2 qvalues are strictly ASCII
  if (text.charCodeAt(start + 3) !== CODE_DOT) {
    return -1;
  }
  let value = first === CODE_ONE ? 1000 : 0;
  let scale = 100;
  for (let i = start + 4; i < end; i += 1) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- RFC 9110 §12.4.2 qvalues are strictly ASCII
    const digit = text.charCodeAt(i) - CODE_ZERO;
    if (digit >>> 0 >= 10 || (first === CODE_ONE && digit !== 0)) {
      return -1;
    }
    value += digit * scale;
    scale /= 10;
  }

  return value;
}

function uniqueLengthsDesc(names: ReadonlyMap<string, Resolution>) {
  const seen = new Set<number>();
  for (const key of names.keys()) {
    seen.add(key.length);
  }
  const lengthsDesc = Array.from(seen).sort((a, b) => b - a);

  return { lengthsDesc, maxLen: lengthsDesc[0] ?? 0 };
}

function getBaseTable(locales: ReadonlyArray<string>): CachedBase {
  const cached = BASE_CACHE.get(locales);
  if (cached !== undefined) {
    if (cached.frozen) {
      return cached;
    }
    const { localesCopy } = cached;
    if (locales.length === localesCopy.length) {
      let same = true;
      for (let i = 0; i < localesCopy.length; i += 1) {
        if (locales[i] !== localesCopy[i]) {
          same = false;
          break;
        }
      }
      if (same) {
        return cached;
      }
    }
  }

  const names = new Map<string, Resolution>();
  const localesCopy: Array<string> = [];
  for (let i = 0; i < locales.length; i += 1) {
    const locale = locales[i];
    if (locale === undefined) {
      continue;
    }
    localesCopy.push(locale);
    const key = locale.toLowerCase();
    const existing = names.get(key);
    if (existing !== undefined && existing.locale !== locale) {
      throw new RangeError(
        `negotiateLocale: the locales "${existing.locale}" and "${locale}" differ only in case`
      );
    }
    names.set(key, { locale, via: "name" });
  }

  const { lengthsDesc, maxLen } = uniqueLengthsDesc(names);
  const built: CachedBase = {
    localesCopy,
    frozen: Object.isFrozen(locales),
    names,
    shipped: new Set(localesCopy),
    lengthsDesc,
    maxLen,
    lastAliases: undefined,
  };
  BASE_CACHE.set(locales, built);

  return built;
}

function matchesAliases(aliases: Readonly<Record<string, string>>, cached: CachedAliases): boolean {
  const { keys, vals } = cached;
  if (Object.keys(aliases).length !== keys.length) {
    return false;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined || !Object.hasOwn(aliases, key) || aliases[key] !== vals[i]) {
      return false;
    }
  }

  return true;
}

function resolveTable(
  locales: ReadonlyArray<string>,
  aliases: Readonly<Record<string, string>> | undefined
): ResolvedTable {
  const base = getBaseTable(locales);
  if (aliases === undefined) {
    return base;
  }

  const last = base.lastAliases;
  if (last !== undefined && matchesAliases(aliases, last)) {
    return last;
  }

  const aliasKeysList = Object.keys(aliases);
  if (aliasKeysList.length === 0) {
    return base;
  }

  const names = new Map<string, Resolution>(base.names);
  const seen = new Set<string>();
  const vals: Array<string> = [];
  for (let i = 0; i < aliasKeysList.length; i += 1) {
    const range = aliasKeysList[i];
    if (range === undefined) {
      continue;
    }
    const locale = aliases[range];
    if (!isConcreteRangeSlice(range, 0, range.length)) {
      throw new RangeError(`negotiateLocale: the alias "${range}" is not a concrete language range`);
    }
    if (locale === undefined || !base.shipped.has(locale)) {
      throw new RangeError(
        `negotiateLocale: the alias "${range}" names "${locale}", which is not in locales`
      );
    }
    const key = range.toLowerCase();
    if (seen.has(key)) {
      throw new RangeError(`negotiateLocale: the alias "${range}" is given twice, in different case`);
    }
    seen.add(key);
    vals.push(locale);
    if (!names.has(key)) {
      names.set(key, { locale, via: "alias" });
    }
  }

  const { lengthsDesc, maxLen } = uniqueLengthsDesc(names);
  const built: CachedAliases = { keys: aliasKeysList, vals, names, lengthsDesc, maxLen };
  base.lastAliases = built;

  return built;
}

function lookupRange(
  header: string,
  start: number,
  end: number,
  table: ResolvedTable,
  exactlyRejected: ReadonlySet<string> | undefined,
  aliasRejected: ReadonlySet<string> | undefined
): string | undefined {
  const rLen = end - start;
  const { names, lengthsDesc } = table;
  for (let i = 0; i < lengthsDesc.length; i += 1) {
    const len = lengthsDesc[i];
    if (len === undefined || len > rLen) {
      continue;
    }
    if (len < rLen) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- RFC 4647 subtag delimiter is ASCII `-`
      if (header.charCodeAt(start + len) !== CODE_HYPHEN) {
        continue;
      }
      // oxlint-disable-next-line unicorn/prefer-code-point -- RFC 4647 subtag delimiter is ASCII `-`
      if (len === 1 || header.charCodeAt(start + len - 2) === CODE_HYPHEN) {
        continue;
      }
    }

    const resolution = names.get(header.slice(start, start + len).toLowerCase());
    if (resolution === undefined || exactlyRejected?.has(resolution.locale) === true) {
      continue;
    }
    if (resolution.via === "alias" && aliasRejected?.has(resolution.locale) === true) {
      continue;
    }

    return resolution.locale;
  }

  return undefined;
}

/**
 * The most preferred of `locales` an Accept-Language header accepts: RFC 9110 §12.4.2 weights, with RFC 4647 §3.4
 * lookup, which drops a range's subtags until one of `locales`, or an alias of one, matches. Each prefix resolves
 * exact-first: to the locale it names, else to its alias's target. Equal weights keep the header's order.
 *
 * Weight 0 means "not acceptable": a range the header both asks for and rejects is skipped; a locale a rejected range
 * names exactly is no answer by any path, so `nb-NO, nb;q=0` is not `nb`; and the target of a rejected alias is no
 * answer through an alias, so with `{ no: "nb", nn: "nb" }`, when `no` is not shipped, `nn, no;q=0` is not `nb`, but
 * `nb, no;q=0` is. The alias is the app's mapping, not the client's, so it never takes away a locale the client asked
 * for by name.
 *
 * @template L - The locales the app ships, inferred from `locales`.
 * @template AliasTarget - The locales the aliases name, each one of `L`; inferred from `options`, it never widens `L`.
 * @param acceptLanguage - The request's Accept-Language header, if any.
 * @param locales - The locales the app ships, each named once whatever its case.
 * @param options - Aliases of the locales.
 * @returns The best eligible explicit match from `locales`, or `undefined` when no positive, concrete range resolves
 *   (a wildcard-only header included); the caller picks its default.
 * @throws A `RangeError` when two `locales` differ only in case, or an alias is not a concrete language range, names a
 *   locale not in `locales`, or is given twice: the app's configuration is wrong, whatever the header.
 */
export function negotiateLocale<const L extends string, AliasTarget extends L = L>(
  acceptLanguage: string | null | undefined,
  locales: ReadonlyArray<L>,
  options?: NegotiateLocaleOptions<AliasTarget>
): L | undefined {
  const table = resolveTable(locales, options?.aliases);

  if (acceptLanguage === null || acceptLanguage === undefined || acceptLanguage.length === 0) {
    return undefined;
  }

  const headerLen = acceptLanguage.length;
  let count = 0;
  let hasRejected = false;
  let needsSort = false;
  let prevPositiveQ = 1000;
  let pos = 0;

  while (pos <= headerLen) {
    const nextComma = acceptLanguage.indexOf(",", pos);
    const segEnd = nextComma === -1 ? headerLen : nextComma;
    const semi = acceptLanguage.indexOf(";", pos);
    let rangeLimit: number;
    let quality: number;

    if (semi === -1 || semi >= segEnd) {
      rangeLimit = segEnd;
      quality = 1000;
    } else {
      const secondSemi = acceptLanguage.indexOf(";", semi + 1);
      if (secondSemi !== -1 && secondSemi < segEnd) {
        if (nextComma === -1) {
          break;
        }
        pos = nextComma + 1;
        continue;
      }
      rangeLimit = semi;
      quality = parseWeightSlice(
        acceptLanguage,
        trimLeftOws(acceptLanguage, semi + 1, segEnd),
        trimRightOws(acceptLanguage, semi + 1, segEnd)
      );
      if (quality < 0) {
        if (nextComma === -1) {
          break;
        }
        pos = nextComma + 1;
        continue;
      }
    }

    const rStart = trimLeftOws(acceptLanguage, pos, rangeLimit);
    const rEnd = trimRightOws(acceptLanguage, rStart, rangeLimit);

    if (isConcreteRangeSlice(acceptLanguage, rStart, rEnd)) {
      if (quality === 0) {
        hasRejected = true;
      } else {
        if (quality > prevPositiveQ) {
          needsSort = true;
        }
        prevPositiveQ = quality;
      }
      SCRATCH_STARTS[count] = rStart;
      SCRATCH_ENDS[count] = rEnd;
      SCRATCH_QUALITIES[count] = quality;
      count += 1;
    }

    if (nextComma === -1) {
      break;
    }
    pos = nextComma + 1;
  }

  if (count === 0) {
    return undefined;
  }

  if (!hasRejected && !needsSort) {
    for (let i = 0; i < count; i += 1) {
      const start = SCRATCH_STARTS[i];
      const end = SCRATCH_ENDS[i];
      if (start === undefined || end === undefined) {
        continue;
      }
      const locale = lookupRange(acceptLanguage, start, end, table, undefined, undefined);
      if (locale !== undefined) {
        // SAFETY: `table.names` only contains locales from `locales` (`L`).
        return locale as L;
      }
    }

    return undefined;
  }

  let rejectedRanges: Set<string> | undefined;
  let rejectedLens: Set<number> | undefined;
  let exactlyRejected: Set<string> | undefined;
  let aliasRejected: Set<string> | undefined;

  if (hasRejected) {
    rejectedRanges = new Set<string>();
    rejectedLens = new Set<number>();
    for (let i = 0; i < count; i += 1) {
      if (SCRATCH_QUALITIES[i] !== 0) {
        continue;
      }
      const start = SCRATCH_STARTS[i];
      const end = SCRATCH_ENDS[i];
      if (start === undefined || end === undefined) {
        continue;
      }
      const rLen = end - start;
      const lower = acceptLanguage.slice(start, end).toLowerCase();
      rejectedRanges.add(lower);
      rejectedLens.add(rLen);
      if (rLen > table.maxLen) {
        continue;
      }
      const resolution = table.names.get(lower);
      if (resolution === undefined) {
        continue;
      }
      if (resolution.via === "name") {
        exactlyRejected ??= new Set<string>();
        exactlyRejected.add(resolution.locale);
      } else {
        aliasRejected ??= new Set<string>();
        aliasRejected.add(resolution.locale);
      }
    }
  }

  const accepted: Array<number> = [];
  for (let i = 0; i < count; i += 1) {
    const q = SCRATCH_QUALITIES[i];
    if (q === undefined || q === 0) {
      continue;
    }
    const start = SCRATCH_STARTS[i];
    const end = SCRATCH_ENDS[i];
    if (start === undefined || end === undefined) {
      continue;
    }
    if (
      rejectedRanges !== undefined &&
      rejectedLens !== undefined &&
      rejectedLens.has(end - start) &&
      rejectedRanges.has(acceptLanguage.slice(start, end).toLowerCase())
    ) {
      continue;
    }
    accepted.push(i);
  }

  if (needsSort) {
    // `sort` is stable (ES2019), so equal weights keep the header's order.
    accepted.sort((left, right) => (SCRATCH_QUALITIES[right] ?? 0) - (SCRATCH_QUALITIES[left] ?? 0));
  }

  for (let i = 0; i < accepted.length; i += 1) {
    const idx = accepted[i];
    if (idx === undefined) {
      continue;
    }
    const start = SCRATCH_STARTS[idx];
    const end = SCRATCH_ENDS[idx];
    if (start === undefined || end === undefined) {
      continue;
    }
    const locale = lookupRange(acceptLanguage, start, end, table, exactlyRejected, aliasRejected);
    if (locale !== undefined) {
      // SAFETY: `table.names` only contains locales from `locales` (`L`).
      return locale as L;
    }
  }

  return undefined;
}
