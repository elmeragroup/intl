// The app's locales and zone, and how a request picks them: pure policy over what the adapter read from the request
// (adapter.ts), and the names the switcher stores the choice under (locale-switch.ts). Accept-Language is
// `negotiateLocale`'s, from `@elmeragroup/intl/core`; the stored choice, the aliases and the defaults are the app's.
import type { SupportedLocale } from "@elmeragroup/fuse-effect/locale-provider";
import { negotiateLocale } from "@elmeragroup/intl/core";

/**
 * Every locale the app ships, each under its own name so a visitor finds theirs whatever the page's language: English,
 * the source language, Norwegian Bokmål, Swedish and Finnish (`src/intl/nb.po`, `src/intl/sv.po`, `src/intl/fi.po`).
 * `fuse` is the locale Fuse's own component strings and charts take for it (Fuse's `LocaleProvider`). The type, the
 * parser and the switcher's buttons derive from it; `elmera-intl.json` lists the same locales for the CLI.
 */
export const LANGUAGES = [
  { locale: "en", name: "English", fuse: "en-US" },
  { locale: "nb", name: "Norsk bokmål", fuse: "nb-NO" },
  { locale: "sv", name: "Svenska", fuse: "sv-SE" },
  { locale: "fi", name: "Suomi", fuse: "fi-FI" },
] as const satisfies ReadonlyArray<{
  readonly locale: string;
  readonly name: string;
  readonly fuse: SupportedLocale;
}>;

/** A locale the app has a catalog for. */
export type Locale = (typeof LANGUAGES)[number]["locale"];

/** The locale when neither a stored choice nor the browser names one the app ships. */
export const DEFAULT_LOCALE: Locale = "en";

/** The zone dates render in when the visitor stored none: the retailer's. */
export const DEFAULT_TIME_ZONE = "Europe/Oslo";

/**
 * The cookie that stores the visitor's locale. Named for the app: browsers share cookies across ports on one host, so
 * on localhost a plain `locale` would carry this app's choice into another example.
 */
export const LOCALE_COOKIE = "effect-ui-example-locale";

/** The cookie that stores the visitor's time zone, an IANA name such as `Asia/Tokyo`. */
export const TIME_ZONE_COOKIE = "effect-ui-example-zone";

/**
 * The cookie that remembers whether the desktop sidebar is open, named for the app as the locale cookie is. Fuse's
 * Sidebar also writes its own `sidebar:state` cookie, which every app on the host shares; the server reads only this
 * one.
 */
export const SIDEBAR_COOKIE = "effect-ui-example-sidebar";

/**
 * Parse a locale the app ships from untrusted text, such as a cookie.
 *
 * @param value - The text to parse.
 * @returns The locale, or `undefined` when the app has no catalog for it.
 */
export function parseLocale(value: string | undefined): Locale | undefined {
  return LANGUAGES.find(({ locale }) => locale === value)?.locale;
}

/**
 * The locale Fuse's components take for a locale the app ships.
 *
 * @param locale - The request's locale, as the config names it.
 * @returns Fuse's locale for it: English as `en-US`, the others with their country.
 */
export function fuseLocale(locale: string): SupportedLocale {
  return (LANGUAGES.find((language) => language.locale === locale) ?? LANGUAGES[0]).fuse;
}

// The locales Accept-Language negotiates among, in the order `LANGUAGES` lists them.
const LOCALES: ReadonlyArray<Locale> = LANGUAGES.map(({ locale }) => locale);

// Norwegian (`no`) and Nynorsk stand for Bokmål, the one the app ships: `negotiateLocale` checks them along the lookup
// chain, after the locales themselves, so `nn-NO` is Bokmål too.
const ALIASES = { no: "nb", nn: "nb" } as const;

/**
 * The locale a request renders in: the stored choice, else the browser's preference, else English.
 *
 * @param stored - The locale cookie's value, if any.
 * @param acceptLanguage - The request's Accept-Language header, if any.
 * @returns The request's locale.
 */
export function chooseLocale(stored: string | undefined, acceptLanguage: string | null): Locale {
  return (
    parseLocale(stored) ?? negotiateLocale(acceptLanguage, LOCALES, { aliases: ALIASES }) ?? DEFAULT_LOCALE
  );
}

// An offset zone, as `Intl.DateTimeFormat` resolves one (`+01:00`, `-05:30`).
const OFFSET_ZONE = /^[+-]/u;

/**
 * The zone a request's dates render in: the stored zone when the runtime formats with it as an IANA name (`UTC`,
 * `Etc/UTC` and links included), in its canonical spelling, else Oslo's. A numeric offset (`+01:00`) is refused:
 * the zone crosses the wire, and the browser formats with it again when it hydrates, where offset zones are newer
 * than IANA names and an engine without them would fail the page.
 *
 * @param stored - The zone cookie's value, if any.
 * @returns The request's zone.
 */
export function chooseTimeZone(stored: string | undefined): string {
  if (stored === undefined || stored === "") {
    return DEFAULT_TIME_ZONE;
  }

  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en", { timeZone: stored }).resolvedOptions().timeZone;
  } catch {
    // A RangeError: no zone has that name.
    return DEFAULT_TIME_ZONE;
  }

  return OFFSET_ZONE.test(resolved) ? DEFAULT_TIME_ZONE : resolved;
}
