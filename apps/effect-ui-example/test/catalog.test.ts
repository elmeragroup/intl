import { describe, expect, it } from "vitest";

import { createIntl } from "@elmeragroup/intl/core";

import fi from "../src/intl/fi.po";
import { formats } from "../src/intl/formats.ts";
import nb from "../src/intl/nb.po";
import en from "../src/intl/nb.po?source";
import sv from "../src/intl/sv.po";
import { EXPECTED_TEXT } from "../tests/expected-text.ts";

// Unit under test: the reminder count's plural in each locale's catalog as the client's bundle compiles it
// (intlCatalogs(), vitest.config.ts), read through createIntl with the app's formats. Oracle: each language's plural
// forms, written out by hand in tests/expected-text.ts. The specs render the page's text in all four languages, but
// count only in English and Finnish, and only to two: every locale's arms, and the grouped count (1,500), are proven
// here.
describe.each([
  { locale: "en", catalog: en },
  { locale: "nb", catalog: nb },
  { locale: "sv", catalog: sv },
  { locale: "fi", catalog: fi },
] as const)("the compiled $locale catalog", ({ locale, catalog }) => {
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

  it.each([0, 1, 2, 1500] as const)("counts %i reminders in the language's plural forms", (count) => {
    expect(intl.t("{count, plural, =0 {No reminders} one {# reminder} other {# reminders}}", { count })).toBe(
      EXPECTED_TEXT[locale].reminders[count]
    );
    expect(reports).toEqual([]);
  });
});
