import type { ReactNode } from "react";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Format } from "@elmeragroup/intl/core";
import { createIntl } from "@elmeragroup/intl/core";
import { IntlProvider, useFormat } from "@elmeragroup/intl/react";
import { getFormat } from "@elmeragroup/intl/server";

import { APP_FORMATS } from "./app-formats";
import { english } from "./catalogs";
import { REQUEST_CONFIG } from "./request-config";

const OSLO = "Europe/Oslo";
// 00:30 on Mar 5 in Oslo, 01:30 in Helsinki, still Mar 4 on the host (America/Los_Angeles).
const instant = new Date("2026-03-04T23:30:00Z");

function formatIn(locale: string, timeZone: string): Format {
  return createIntl({
    locale,
    catalog: english(),
    timeZone,
    formats: APP_FORMATS,
    onError: (error) => {
      throw error;
    },
  }).format;
}

// The calls the adopting app makes, so the server/client check covers each method's path through the config.
function appCalls(format: Format): ReadonlyArray<string> {
  return [
    format.dateTime(instant, "long"),
    format.dateTime(instant, { hour: "numeric", minute: "numeric" }),
    format.number(1234.5678912, "currency"),
    format.list(["a", "b", "c"], { type: "conjunction" }),
    format.relativeTime(new Date("2026-03-04T21:30:00Z"), instant),
  ];
}

// Unit under test: `format` with the adopting app's formats. Oracle: next-intl 4.14.9's createFormatter output for the same
// locale, zone and formats, run once by hand (use-intl/core, TZ=America/Los_Angeles).
describe("format", () => {
  it.each([
    ["en", "March 5, 2026 at 12:30:00 AM", "1,234.567891"],
    ["no", "5. mars 2026 kl. 00:30:00", "1\u00A0234,567891"],
    ["sv", "5 mars 2026 kl. 00:30:00", "1\u00A0234,567891"],
    ["fi", "5. maaliskuuta 2026 klo 0.30.00", "1\u00A0234,567891"],
  ])("renders the adopting app's named formats in %s as next-intl renders them", (locale, long, currency) => {
    const format = formatIn(locale, OSLO);

    expect([format.dateTime(instant, "long"), format.number(1234.5678912, "currency")]).toEqual([
      long,
      currency,
    ]);
  });

  it("formats dates in the configured zone, not the host's", () => {
    expect([
      formatIn("en", OSLO).dateTime(instant, "long"),
      formatIn("en", "Europe/Helsinki").dateTime(instant, "long"),
    ]).toEqual(["March 5, 2026 at 12:30:00 AM", "March 5, 2026 at 1:30:00 AM"]);
  });

  // next-intl's applyTimeZone treats an empty zone as unset.
  it("formats in the configured zone when the options pass an empty one", () => {
    const format = formatIn("en", OSLO);
    const options = { hour: "numeric", timeZone: "" } as const;

    expect([
      format.dateTime(1704812400000, options),
      format.dateTimeRange(1704812400000, 1704816000000, options),
    ]).toEqual(["4 PM", "4\u2009–\u20095 PM"]);
  });

  // Oracle: Intl.DateTimeFormat in the configured zone. The previous release spread the options and read the zone
  // through `?.`, so an untyped caller's `null` options or `null` zone formatted there, unreported.
  it("formats in the configured zone when an untyped caller passes null options or a null zone", () => {
    const reports: Array<string> = [];
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: OSLO,
      onError: (error) => reports.push(error.message),
    });
    const expected = new Intl.DateTimeFormat("en", { timeZone: OSLO }).format(1704812400000);

    // @ts-expect-error null is no options object; an untyped caller passes it anyway
    expect(format.dateTime(1704812400000, null)).toBe(expected);
    // @ts-expect-error null is no zone; an untyped caller passes it anyway
    expect(format.dateTime(1704812400000, { timeZone: null })).toBe(expected);
    expect(reports).toEqual([]);
  });

  // Oracle: Intl.NumberFormat reads `maximumFractionDigits: null` as 0 and rejects `Infinity` (a RangeError), so a
  // formatter one made must never serve the other, whichever the process built first.
  it("never serves a formatter built for options Intl tells apart", () => {
    const reports: Array<string> = [];
    const intl = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: "UTC",
      formats: { number: { unbounded: { maximumFractionDigits: Number.POSITIVE_INFINITY } } },
      onError: (error) => reports.push(error.message),
    });

    // @ts-expect-error null is no digit count; an untyped caller passes it anyway
    expect(intl.format.number(1.5, { maximumFractionDigits: null })).toBe(
      // @ts-expect-error as above, for the oracle
      new Intl.NumberFormat("en", { maximumFractionDigits: null }).format(1.5)
    );
    expect(() => new Intl.NumberFormat("en", { maximumFractionDigits: Number.POSITIVE_INFINITY })).toThrow(
      RangeError
    );
    expect(intl.format.number(1.5, "unbounded")).toBe("1.5");
    expect(reports).toHaveLength(1);
  });

  it("falls back to String(values) for a list with a missing format", () => {
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: OSLO,
      onError: () => undefined,
    });

    expect([format.list("ab", "missing"), format.list(new Set(["apple", "banana"]), "missing")]).toEqual([
      "ab",
      "[object Set]",
    ]);
  });

  // Oracle: a throwing onError on a missing named format propagates once as FormatNotFound, never caught and
  // re-reported as FormatFailed.
  it.each([
    ["number", (format: Format) => format.number(42, "missing"), "format.number"],
    ["dateTime", (format: Format) => format.dateTime(instant, "missing"), "format.dateTime"],
    [
      "dateTimeRange",
      (format: Format) => format.dateTimeRange(instant, instant, "missing"),
      "format.dateTimeRange",
    ],
    ["list", (format: Format) => format.list(["a", "b"], "missing"), "format.list"],
  ] as const)("calls a throwing onError once for a missing named format in format.%s", (_name, call, key) => {
    const seen: Array<{ readonly tag: string | undefined; readonly key: string }> = [];
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: OSLO,
      onError: (error, reportKey) => {
        seen.push({ tag: "_tag" in error ? String(error._tag) : undefined, key: reportKey });
        throw error;
      },
    });

    expect(() => call(format)).toThrow("Format `missing` is not available");
    expect(seen).toEqual([{ tag: "FormatNotFound", key }]);
  });

  // Oracle: next-intl normalizes relativeTime timestamps via `new Date(value).getTime()` (ECMA-262 TimeClip),
  // truncating fractional ms toward zero and clipping out-of-range values to NaN (RangeError -> FormatFailed).
  it("applies Date TimeClip normalization in relativeTime for fractional and out-of-range timestamps", () => {
    const reported: Array<{ readonly tag: string | undefined; readonly key: string }> = [];
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: OSLO,
      onError: (error, key) => {
        reported.push({ tag: "_tag" in error ? String(error._tag) : undefined, key });
      },
    });

    expect(format.relativeTime(499.9, -0.9)).toBe("now");
    expect(reported).toEqual([]);

    expect(format.relativeTime(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).toBe(
      String(Number.MAX_SAFE_INTEGER)
    );
    expect(reported).toEqual([{ tag: "FormatFailed", key: "format.relativeTime" }]);
  });

  // The server translator is rebuilt from the request config field by field, so a field it drops shows here. The
  // request config is test/request-config.ts, which vitest.config.ts aliases as withIntl aliases an app's.
  it("gives the same output from the provider's useFormat and the request's getFormat", async () => {
    let client: ReadonlyArray<string> = [];
    function Probe(): ReactNode {
      client = appCalls(useFormat());

      return null;
    }
    renderToStaticMarkup(
      <IntlProvider {...REQUEST_CONFIG}>
        <Probe />
      </IntlProvider>
    );
    const server = appCalls(await getFormat());

    expect({ client, server }).toEqual({
      client: ["5. mars 2026 kl. 00:30:00", "00:30", "1\u00A0234,567891", "a, b og c", "for 2 timer siden"],
      server: client,
    });
  });
});
