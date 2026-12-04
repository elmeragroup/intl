import { describe, expect, it } from "vitest";

import { chooseLocale, chooseTimeZone } from "../src/intl/locale.ts";

// Unit under test: chooseLocale, the app's policy around negotiateLocale, which the adapter runs on every request (the
// Playwright specs prove the adapter wires it in, with a browser per locale and a cookie that wins over one).
// Accept-Language itself is negotiateLocale's, tested against RFC 9110 and RFC 4647 in packages/intl. Oracle: the
// app's policy, written in locale.ts: a stored choice the app ships wins, Norwegian and Nynorsk mean Bokmål, and English
// is the default. The header-only rows guard the app's own list: each shipped locale is one a header alone can pick.
describe("chooseLocale", () => {
  it.each([
    { stored: "nb", acceptLanguage: "en", locale: "nb", why: "a stored locale wins" },
    { stored: "de", acceptLanguage: "sv", locale: "sv", why: "an unknown stored locale falls to the header" },
    { stored: "fi", acceptLanguage: null, locale: "fi", why: "a stored locale needs no header" },
    { stored: undefined, acceptLanguage: null, locale: "en", why: "no choice and no header: the default" },
    {
      stored: undefined,
      acceptLanguage: "de, fr;q=0.8",
      locale: "en",
      why: "no shipped language: the default",
    },
    {
      stored: undefined,
      acceptLanguage: "en-GB, fi;q=0.5",
      locale: "en",
      why: "the header alone picks English over another shipped locale",
    },
    { stored: undefined, acceptLanguage: "nb-NO", locale: "nb", why: "the header alone picks Bokmål" },
    { stored: undefined, acceptLanguage: "sv-SE", locale: "sv", why: "the header alone picks Swedish" },
    {
      stored: undefined,
      acceptLanguage: "fi-FI, en;q=0.5",
      locale: "fi",
      why: "the header alone picks Finnish",
    },
    { stored: undefined, acceptLanguage: "no", locale: "nb", why: "Norwegian falls back to Bokmål" },
    { stored: undefined, acceptLanguage: "nn-NO", locale: "nb", why: "Nynorsk falls back to Bokmål" },
  ] as const)("$why: $stored, $acceptLanguage → $locale", ({ stored, acceptLanguage, locale }) => {
    expect(chooseLocale(stored, acceptLanguage)).toBe(locale);
  });
});

// Unit under test: chooseTimeZone, which the adapter runs on the zone cookie. Oracle: the IANA time zone database,
// whose names (links such as `Etc/UTC` among them) compare without case and resolve to a canonical spelling (ECMA-402),
// and the app's policy written in locale.ts: no zone, a name no zone has, or a numeric offset is Oslo.
describe("chooseTimeZone", () => {
  it.each([
    { stored: "Asia/Tokyo", zone: "Asia/Tokyo", why: "a stored IANA zone wins" },
    { stored: "Pacific/Honolulu", zone: "Pacific/Honolulu", why: "a stored IANA zone wins" },
    { stored: undefined, zone: "Europe/Oslo", why: "no stored zone: Oslo" },
    { stored: "", zone: "Europe/Oslo", why: "an empty cookie: Oslo" },
    { stored: "Mars/Olympus_Mons", zone: "Europe/Oslo", why: "a name no zone has: Oslo" },
    { stored: "UTC", zone: "UTC", why: "UTC is a zone" },
    { stored: "Etc/UTC", zone: "UTC", why: "a link resolves to its zone" },
    {
      stored: "asia/tokyo",
      zone: "Asia/Tokyo",
      why: "a name in another case resolves to its canonical spelling",
    },
    { stored: "+01:00", zone: "Europe/Oslo", why: "a numeric offset: Oslo" },
    { stored: "-05:30", zone: "Europe/Oslo", why: "a negative offset: Oslo" },
  ] as const)("$why: $stored → $zone", ({ stored, zone }) => {
    expect(chooseTimeZone(stored)).toBe(zone);
  });
});
