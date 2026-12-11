import { describe, expect, it } from "vitest";

import { createIntl } from "@elmeragroup/intl/core";

import fi from "../src/intl/fi.po";
import { formats } from "../src/intl/formats.ts";
import nb from "../src/intl/nb.po";
import en from "../src/intl/nb.po?source";
import sv from "../src/intl/sv.po";

// Unit under test: the metering points' count, a plural, in each locale's catalog as the client's bundle compiles it
// (intlCatalogs(), vitest.config.ts), read through createIntl with the app's formats. Oracle: each language's plural
// forms, written out by hand per count: CLDR's English, Norwegian and Swedish take `one` for 1 and `other` for the
// rest, Finnish its partitive after any number but 1, and each groups 1,500 its own way (U+00A0 in nb, sv and fi). The
// specs count only 480 and 1 on the page: every locale's arms, and the grouped count, are proven here.
describe.each([
  {
    locale: "en",
    catalog: en,
    counts: {
      0: "0 metering points",
      1: "1 metering point",
      2: "2 metering points",
      1500: "1,500 metering points",
    },
  },
  {
    locale: "nb",
    catalog: nb,
    counts: { 0: "0 målepunkter", 1: "1 målepunkt", 2: "2 målepunkter", 1500: "1 500 målepunkter" },
  },
  {
    locale: "sv",
    catalog: sv,
    counts: { 0: "0 mätpunkter", 1: "1 mätpunkt", 2: "2 mätpunkter", 1500: "1 500 mätpunkter" },
  },
  {
    locale: "fi",
    catalog: fi,
    counts: { 0: "0 käyttöpaikkaa", 1: "1 käyttöpaikka", 2: "2 käyttöpaikkaa", 1500: "1 500 käyttöpaikkaa" },
  },
] as const)("the compiled $locale catalog", ({ locale, catalog, counts }) => {
  const reports: Array<string> = [];
  const intl = createIntl({
    locale,
    catalog,
    timeZone: "Europe/Oslo",
    formats,
    onError: (_error, key) => {
      reports.push(key);
    },
  });

  it.each([0, 1, 2, 1500] as const)("counts %i metering points in the language's plural forms", (count) => {
    expect(intl.t("{count, plural, one {# metering point} other {# metering points}}", { count })).toBe(
      counts[count]
    );
    expect(reports).toEqual([]);
  });
});
