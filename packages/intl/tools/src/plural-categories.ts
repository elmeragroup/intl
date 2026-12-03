// The plural categories a locale selects, and the arms of a message keyed by a category its locale never selects. A
// structural rule over every `plural`/`selectordinal` node, apart from the dry-format's sampler (compile-message.ts),
// which stops at an argument's first unsatisfied arm. `check` and the judge use it; `compileCatalog` does not, so the
// build loaders keep compiling such an arm as the dead text it is.
import type { MessageFormatElement } from "./icu-parse";

/** The plural rules an ICU `plural` (cardinal) or `selectordinal` (ordinal) node selects its arm by. */
export type PluralType = "cardinal" | "ordinal";

/** An arm of a plural node keyed by a category its locale never selects: dead text no count renders. */
export type UnselectedArm = {
  /** The node's argument. */
  readonly argument: string;
  readonly type: PluralType;
  /** The arm's key, a CLDR category name. */
  readonly key: string;
  /** The categories the locale selects for this type, in CLDR order. */
  readonly categories: ReadonlyArray<string>;
};

/**
 * What the rule found in one message: the arms no count selects, or that it stood down for a locale Node has no plural
 * rules for, which `Intl.PluralRules` answers with another language's (`oc` resolves to the host's default locale).
 */
export type UnselectedArms =
  | { readonly _tag: "Judged"; readonly arms: ReadonlyArray<UnselectedArm> }
  | { readonly _tag: "StoodDown" };

// One lookup per locale and type: every entry of a catalog asks for the same few.
const CATEGORIES = new Map<string, ReadonlyArray<string> | undefined>();

/**
 * Whether the plural rules `Intl.PluralRules` resolved for a locale are that locale's own: Node lists the locale as
 * supported, and the language it resolved is the canonical locale's. The language alone is fooled when the host's
 * default locale is in that language: under `LC_ALL=oc_FR.UTF-8`, `oc` resolves to the host's `oc-FR`, which Node has no
 * rules for either. `supportedLocalesOf` answers without the host.
 *
 * @param canonical - The locale, canonicalized (`iw` is `he`).
 * @param resolved - The locale `Intl.PluralRules` resolved it to.
 * @param supported - `Intl.PluralRules.supportedLocalesOf` for the locale: empty when Node has no rules for it.
 * @returns Whether the rules apply to the locale.
 */
export function ownsPluralRules(
  canonical: string,
  resolved: string,
  supported: ReadonlyArray<string>
): boolean {
  return supported.length > 0 && new Intl.Locale(resolved).language === new Intl.Locale(canonical).language;
}

/**
 * The categories `locale`'s plural rules of `type` select, or `undefined` when Node's rules for it are not its own (see
 * `ownsPluralRules`): `iw` is `he` both ways and applies; `oc` resolves to the host's default and does not.
 *
 * @param locale - A locale `Intl.getCanonicalLocales` accepts, as the project config requires.
 * @param type - Cardinal (`plural`) or ordinal (`selectordinal`).
 * @returns The category names, or `undefined` when the rules are not the locale's.
 */
export function pluralCategories(locale: string, type: PluralType): ReadonlyArray<string> | undefined {
  const id = `${locale}\u0000${type}`;

  if (CATEGORIES.has(id)) {
    return CATEGORIES.get(id);
  }

  const resolved = new Intl.PluralRules(locale, { type }).resolvedOptions();
  const canonical = Intl.getCanonicalLocales(locale)[0] ?? locale;
  const categories = ownsPluralRules(
    canonical,
    resolved.locale,
    Intl.PluralRules.supportedLocalesOf([locale])
  )
    ? resolved.pluralCategories
    : undefined;
  CATEGORIES.set(id, categories);

  return categories;
}

/**
 * Every arm of a plural or selectordinal node, at any depth, keyed by a category the message's locale never selects
 * for that node's type. Exact keys (`=0`) and `other` always apply. One arm repeated in several branches is one.
 *
 * @param ast - The message, parsed for `locale`.
 * @param locale - The locale the message renders in.
 * @returns The arms, or `StoodDown` when Node's plural rules for the locale are another language's.
 */
export function unselectedArms(ast: ReadonlyArray<MessageFormatElement>, locale: string): UnselectedArms {
  // Every type resolves one locale, so the cardinal answer stands for the ordinal one too.
  if (pluralCategories(locale, "cardinal") === undefined) {
    return { _tag: "StoodDown" };
  }

  const arms = new Map<string, UnselectedArm>();
  const walk = (elements: ReadonlyArray<MessageFormatElement>): void => {
    for (const element of elements) {
      // Read by shape, as message-slots.ts reads it: the parser's TYPE enum is not re-exported by intl-messageformat.
      if ("children" in element) {
        walk(element.children);
        continue;
      }

      if (!("options" in element)) {
        continue;
      }

      if ("pluralType" in element) {
        const type = element.pluralType ?? "cardinal";
        const categories = pluralCategories(locale, type) ?? [];
        for (const key of Object.keys(element.options)) {
          if (key !== "other" && !key.startsWith("=") && !categories.includes(key)) {
            arms.set(`${element.value}\u0000${type}\u0000${key}`, {
              argument: element.value,
              type,
              key,
              categories,
            });
          }
        }
      }

      Object.values(element.options).forEach((option) => walk(option.value));
    }
  };
  walk(ast);

  return { _tag: "Judged", arms: [...arms.values()] };
}
