// Accept-Language negotiation: which of an app's locales a request's header asks for. Pure and platform-neutral, so
// any host (a Next adapter, a Start server function, an Effect middleware) calls it with the header it read.

// A concrete language range (RFC 4647 §2.1): a primary subtag of 1 to 8 letters and subtags of 1 to 8 letters or
// digits. The range `*` is well formed but not concrete: it names no locale, so it is neither an entry nor an alias.
const CONCRETE_RANGE = /^[A-Za-z]{1,8}(?:-[A-Za-z\d]{1,8})*$/u;

// One well-formed header entry: a concrete range, then optionally `;`, `q` in either case and a weight (RFC 9110
// §12.4.2) from 0 to 1 with at most three decimals, each padded only by HTTP's optional whitespace (RFC 9110 §5.6.3:
// spaces and horizontal tabs, nothing else). An entry without a weight weighs 1; one with a malformed range or weight,
// or anything after the weight, is dropped rather than given the default. Anchored at both ends, with no two ways to
// match the same text, so it runs in time linear in the entry, an entry of whitespace included.
const ENTRY =
  /^[\t ]*[A-Za-z]{1,8}(?:-[A-Za-z\d]{1,8})*[\t ]*(?:;[\t ]*[Qq]=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)[\t ]*)?$/u;
const CODE_ZERO = 48;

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

// What a lowercased name resolves to, and how: the locale it names, or else its alias's target.
type Resolution = { readonly locale: string; readonly via: "name" | "alias" };

type NameTable = {
  // The names a range or prefix can resolve through: the locales and the aliases by their lowercased text, the locales
  // winning over an alias of the same text, so every name resolves exact-first. Header text is only ever a key of this
  // map, never an object property.
  readonly names: ReadonlyMap<string, Resolution>;
  // The names' distinct lengths, longest first: a prefix matches only a name of its own length.
  readonly lengths: ReadonlyArray<number>;
};

// The last table built for a locales array, with what it was built from: its first `count` values are the locales,
// the rest each alias's range and target. Every call reads those values once, as it would to build the table, and
// reuses the table only when it read the same ones: a getter runs once per call, and no table outlives its values.
const TABLES = /* @__PURE__ */ new WeakMap<
  ReadonlyArray<string>,
  { readonly count: number; readonly values: ReadonlyArray<string | undefined>; readonly table: NameTable }
>();

// Two locales one name apart in case would make the answer depend on the list's order, and an alias must be a concrete
// language range naming one of `locales` as written there, so the answer is always written exactly as in `locales`;
// anything else throws.
function nameTable(values: ReadonlyArray<string | undefined>, count: number): NameTable {
  const names = new Map<string, Resolution>();
  const shipped = new Set<string>();
  for (const locale of values.slice(0, count)) {
    // A hole in an untyped caller's list names nothing.
    if (locale === undefined) {
      continue;
    }
    const key = locale.toLowerCase();
    const existing = names.get(key);
    if (existing !== undefined && existing.locale !== locale) {
      throw new RangeError(
        `negotiateLocale: the locales "${existing.locale}" and "${locale}" differ only in case`
      );
    }
    names.set(key, { locale, via: "name" });
    shipped.add(locale);
  }
  const aliasKeys = new Set<string>();
  for (let i = count; i < values.length; i += 2) {
    const range = values[i] ?? "";
    const locale = values[i + 1];
    if (!CONCRETE_RANGE.test(range)) {
      throw new RangeError(`negotiateLocale: the alias "${range}" is not a concrete language range`);
    }
    if (locale === undefined || !shipped.has(locale)) {
      throw new RangeError(
        `negotiateLocale: the alias "${range}" names "${locale}", which is not in locales`
      );
    }
    const key = range.toLowerCase();
    if (aliasKeys.has(key)) {
      throw new RangeError(`negotiateLocale: the alias "${range}" is given twice, in different case`);
    }
    aliasKeys.add(key);
    if (!names.has(key)) {
      names.set(key, { locale, via: "alias" });
    }
  }
  const lengths = [...new Set(Array.from(names.keys(), (name) => name.length))].sort((a, b) => b - a);

  return { names, lengths };
}

// The weight of a well-formed entry, in thousandths, from its `;` on: after `q=` come only digits, a `.` and whitespace,
// so the digits, in order, are the weight's.
function weightAfter(entry: string, semi: number): number {
  let quality = 0;
  for (let i = entry.indexOf("=", semi) + 1, scale = 1000; i < entry.length; i += 1) {
    const code = entry.codePointAt(i) ?? 0;
    if (code >= CODE_ZERO) {
      quality += (code - CODE_ZERO) * scale;
      scale /= 10;
    }
  }

  return quality;
}

function resolveTable(
  locales: ReadonlyArray<string>,
  aliases: Readonly<Record<string, string>> | null | undefined
): NameTable {
  const values: Array<string | undefined> = [];
  for (const locale of locales) {
    values.push(locale);
  }
  const count = values.length;
  if (aliases !== undefined && aliases !== null) {
    for (const [range, locale] of Object.entries(aliases)) {
      values.push(range, locale);
    }
  }

  const cached = TABLES.get(locales);
  let same = cached?.count === count && cached.values.length === values.length;
  for (let i = 0; same && i < values.length; i += 1) {
    same = cached?.values[i] === values[i];
  }
  if (same && cached !== undefined) {
    return cached.table;
  }

  const table = nameTable(values, count);
  TABLES.set(locales, { count, values, table });

  return table;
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
  const { names, lengths } = resolveTable(locales, options?.aliases);
  const accepted: Array<{ readonly range: string; readonly quality: number }> = [];
  // The ranges the header rejects, lowercased, and the locales they exclude: the one a rejected range names, on every
  // path (`true`), and the target of a rejected alias, only through an alias (`false`). A rejected range resolves as an
  // accepted prefix does, exact-first and without lookup.
  let rejected: Set<string> | undefined;
  let excluded: Map<string, boolean> | undefined;
  let sorted = true;

  // Each entry is split out and matched on its own, so the header is read in time linear in its length.
  for (const entry of (acceptLanguage ?? "").split(",")) {
    if (ENTRY.test(entry)) {
      // Well formed, so the range is the text before any `;`, padded only by whitespace `trim` removes.
      const semi = entry.indexOf(";");
      const range = (semi === -1 ? entry : entry.slice(0, semi)).trim();
      const quality = semi === -1 ? 1000 : weightAfter(entry, semi);
      if (quality > 0) {
        sorted &&= quality <= (accepted.at(-1)?.quality ?? 1000);
        accepted.push({ range, quality });
      } else {
        const key = range.toLowerCase();
        const resolution = names.get(key);
        (rejected ??= new Set()).add(key);
        if (resolution !== undefined) {
          excluded ??= new Map();
          excluded.set(
            resolution.locale,
            resolution.via === "name" || excluded.get(resolution.locale) === true
          );
        }
      }
    }
  }

  if (!sorted) {
    // `sort` is stable (ES2019), so equal weights keep the header's order.
    accepted.sort((left, right) => right.quality - left.quality);
  }

  for (const { range } of accepted) {
    if (rejected?.has(range.toLowerCase()) === true) {
      continue;
    }
    // A lookup (RFC 4647 §3.4): the range itself, then each shorter prefix whose last subtag is not a single
    // character, longest first, so `en-GB-x-a-b` → `en-GB-x-a` and `en-GB-x` are skipped for `en-GB`, and `x-team` has
    // no prefix at all. Only a prefix as long as some name can match, so lookup tries those lengths alone, however
    // many subtags the range has, and copies out no other prefix.
    for (const length of lengths) {
      if (
        length === range.length ||
        (length > 1 &&
          length < range.length &&
          range.charAt(length) === "-" &&
          range.charAt(length - 2) !== "-")
      ) {
        const resolution = names.get(range.slice(0, length).toLowerCase());
        const byName = resolution === undefined ? undefined : excluded?.get(resolution.locale);
        if (resolution !== undefined && (byName === undefined || (!byName && resolution.via === "name"))) {
          // SAFETY: the table resolves only to `locales`, each an `L`.
          return resolution.locale as L;
        }
      }
    }
  }

  return undefined;
}
