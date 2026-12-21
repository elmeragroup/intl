import { describe, expect, it } from "vitest";

import type { Formats, NumberStyle } from "@elmeragroup/intl/core";
import { createIntl } from "@elmeragroup/intl/core";

import { APP_FORMATS } from "./app-formats";
import { compiled } from "./catalogs";

const OSLO = "Europe/Oslo";
// 00:30 on Mar 5 in Oslo, still Mar 4 in UTC and on the host (America/Los_Angeles).
const minimum = new Date("2026-03-04T23:30:00Z");
const SOURCE = "Date must be exactly {minimum, date, short}";
// The adopting app's Zod `too_small.date.exact` translations.
const TRANSLATIONS = {
  en: "",
  no: "Dato må være nøyaktig {minimum, date, short}",
  sv: "Datum måste vara exakt {minimum, date, short}",
  fi: "Päivämäärän on oltava tarkalleen {minimum, date, short}",
} as const;
// The English-only messages the cases below format.
const OTHERS = [
  "On {minimum, date, full}",
  "In {minimum, date, reviewYear}",
  "At {minimum, time, long}",
  "On {minimum, date, nope}",
];

// The locale's catalog is compiled with the same formats the translator gets, as an app's loader compiles it.
function translator(locale: keyof typeof TRANSLATIONS, formats: Formats | undefined) {
  const messages = {
    [SOURCE]: TRANSLATIONS[locale],
    ...Object.fromEntries(OTHERS.map((other) => [other, ""])),
  };

  return createIntl({
    locale,
    catalog: compiled(locale, messages, formats),
    timeZone: OSLO,
    formats,
    onError: (error) => {
      throw error;
    },
  });
}

// Unit under test: `formats` overriding what a named style means. Oracle: next-intl 4.14.9's createTranslator output
// for the same messages, locale, zone and formats, copied by hand.
describe("formats", () => {
  it.each([
    ["en", "Date must be exactly Mar 5, 2026"],
    ["no", "Dato må være nøyaktig 5. mars 2026"],
    ["sv", "Datum måste vara exakt 5 mars 2026"],
    ["fi", "Päivämäärän on oltava tarkalleen 5.3.2026"],
  ] as const)("the adopting app's short date in %s renders as next-intl renders it", (locale, expected) => {
    expect(translator(locale, APP_FORMATS).t(SOURCE, { minimum })).toBe(expected);
  });

  // Same message, locale and zone, so only the formats tell the two translators' cached formatters apart.
  it("keeps instances with different formats apart in one process", () => {
    const configured = translator("no", APP_FORMATS);
    const builtIn = translator("no", undefined);

    expect([
      configured.t(SOURCE, { minimum }),
      builtIn.t(SOURCE, { minimum }),
      configured.t(SOURCE, { minimum }),
    ]).toEqual([
      "Dato må være nøyaktig 5. mars 2026",
      "Dato må være nøyaktig 5.3.26",
      "Dato må være nøyaktig 5. mars 2026",
    ]);
  });

  // An undefined option removes the built-in one it merges over (next-intl's "can modify existing global formats").
  it("keeps a style with an undefined option apart from one without it", () => {
    const full = "On {minimum, date, full}";
    const withoutWeekday = translator("en", { dateTime: { full: { weekday: undefined } } });
    const unchanged = translator("en", { dateTime: { full: {} } });

    expect([withoutWeekday.t(full, { minimum }), unchanged.t(full, { minimum })]).toEqual([
      "On March 5, 2026",
      "On Thursday, March 5, 2026",
    ]);
  });

  // The formats key describes options as passed; a caller changing its own options object afterwards must not
  // change what another instance with equal options renders, and reusing the mutated formats object for a new
  // `createIntl` must read its updated values instead of returning stale styles by reference identity.
  it("keeps an instance's styles when another caller mutates its own options, and picks up mutations on a new instance", () => {
    const mutated: Intl.DateTimeFormatOptions = { year: "numeric" };
    const sharedFormats: Formats = { dateTime: { reviewYear: mutated } };
    const message = "In {minimum, date, reviewYear}";
    const catalog = compiled("en", { [message]: "" }, sharedFormats);
    const firstIntl = createIntl({ locale: "en", catalog, timeZone: OSLO, formats: sharedFormats });

    expect(firstIntl.t(message, { minimum })).toBe("In 2026");
    mutated.year = "2-digit";
    const secondIntl = createIntl({ locale: "en", catalog, timeZone: OSLO, formats: sharedFormats });
    const thirdIntl = translator("en", { dateTime: { reviewYear: { year: "numeric" } } });

    expect([
      firstIntl.t(message, { minimum }),
      secondIntl.t(message, { minimum }),
      thirdIntl.t(message, { minimum }),
    ]).toEqual(["In 2026", "In 26", "In 2026"]);
  });

  it("feeds a dateTime style to {d, time, x} too", () => {
    expect(translator("en", APP_FORMATS).t("At {minimum, time, long}", { minimum })).toBe(
      "At March 5, 2026 at 12:30:00 AM GMT+1"
    );
  });

  it("renders the default format for a style no one configured, as next-intl does", () => {
    expect(translator("en", APP_FORMATS).t("On {minimum, date, nope}", { minimum })).toBe("On 3/5/2026");
  });

  // Oracle: next-intl resolves `formats` fresh on each translator creation without assuming key-count equality means
  // key-name equality, and reads each property once even when a caller installs an accessor.
  it("detects same-length key replacement in a style and reads a newly installed getter once", () => {
    const fullStyle: Intl.DateTimeFormatOptions = { weekday: undefined };
    const mutableFormats: Formats = {
      dateTime: { full: fullStyle },
    };
    const message = "On {minimum, date, full}";
    const catalog = compiled("en", { [message]: "" });
    const firstIntl = createIntl({ locale: "en", catalog, timeZone: OSLO, formats: mutableFormats });
    expect(firstIntl.t(message, { minimum })).toBe("On March 5, 2026");

    delete fullStyle.weekday;
    fullStyle.year = "2-digit";
    const secondIntl = createIntl({ locale: "en", catalog, timeZone: OSLO, formats: mutableFormats });
    expect(secondIntl.t(message, { minimum })).toBe("On Thursday, March 5, 26");

    let reads = 0;
    Object.defineProperty(mutableFormats, "dateTime", {
      configurable: true,
      enumerable: true,
      get() {
        reads += 1;

        return { full: { year: "numeric" } };
      },
    });
    const thirdIntl = createIntl({ locale: "en", catalog, timeZone: OSLO, formats: mutableFormats });
    expect([reads, thirdIntl.t(message, { minimum })]).toEqual([1, "On Thursday, March 5, 2026"]);

    // Style getter deleting a sibling style must not crash, and an option getter deleting a sibling option must not
    // leak inherited prototype options (ES262 Object.entries semantics).
    const deletingStyles = {
      get a() {
        Reflect.deleteProperty(this, "b");

        return { maximumFractionDigits: 0 };
      },
      b: { maximumFractionDigits: 2 },
    };
    const proto = { style: "currency", currency: "USD" };
    // SAFETY: `Object.create(proto)` returns an object populated with `NumberStyle` properties below.
    const deletingOpts = Object.create(proto) as NumberStyle;
    Object.defineProperties(deletingOpts, {
      maximumFractionDigits: {
        enumerable: true,
        configurable: true,
        get() {
          Reflect.deleteProperty(deletingOpts, "style");
          Reflect.deleteProperty(deletingOpts, "currency");

          return 2;
        },
      },
      style: { value: "decimal", enumerable: true, configurable: true },
      currency: { value: "NOK", enumerable: true, configurable: true },
    });
    const deletingIntl = createIntl({
      locale: "en",
      catalog,
      timeZone: OSLO,
      formats: { number: deletingStyles },
    });
    expect([deletingIntl.format.number(1.25, "a"), deletingIntl.format.number(42, deletingOpts)]).toEqual([
      "1",
      "42",
    ]);
  });

  // Oracle: `IntlMessageFormat` only constructs formatters for branches actually taken during evaluation, and
  // unkeyed styles (whose option values can mutate between calls, e.g. arrays) rebuild on every `{t, time}` call.
  it("does not construct formatters in untaken plural branches and rebuilds unkeyed default time styles", () => {
    const pluralMessage = "{n, plural, =0 {none} other {{d, date, broken}}}";
    const pluralCatalog = compiled("en", { [pluralMessage]: "" });
    const brokenFormats: Formats = { dateTime: { broken: { timeZone: "Invalid/Zone" } } };
    const intl = createIntl({
      locale: "en",
      catalog: pluralCatalog,
      timeZone: OSLO,
      formats: brokenFormats,
      onError: (error) => {
        throw error;
      },
    });
    expect(intl.t(pluralMessage, { n: 0, d: minimum })).toBe("none");

    const timeMessage = "At {d, time}";
    const timeCatalog = compiled("en", { [timeMessage]: "" });
    const hourCycle = ["h23"];
    const cycleOpts: Intl.DateTimeFormatOptions = {};
    Reflect.set(cycleOpts, "hourCycle", hourCycle);
    const cycleIntl = createIntl({
      locale: "en",
      catalog: timeCatalog,
      timeZone: OSLO,
      formats: { dateTime: { medium: cycleOpts } },
      onError: (error) => {
        throw error;
      },
    });
    const before = cycleIntl.t(timeMessage, { d: minimum });
    hourCycle[0] = "h12";
    const after = cycleIntl.t(timeMessage, { d: minimum });
    expect([before, after]).toEqual(["At 00:30:00", "At 12:30:00 AM"]);
  });
});
