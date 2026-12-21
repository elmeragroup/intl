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

  // Oracle: Intl.NumberFormat reads `maximumFractionDigits: null` as 0 and `true` as 1, and rejects `Infinity` and the
  // text "true" (a RangeError), so a formatter one made must never serve another, whichever the process built first.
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

    // @ts-expect-error a boolean is no digit count; an untyped caller passes it anyway
    expect(intl.format.number(1.25, { maximumFractionDigits: true })).toBe(
      // @ts-expect-error as above, for the oracle
      new Intl.NumberFormat("en", { maximumFractionDigits: true }).format(1.25)
    );
    // @ts-expect-error text is no digit count; an untyped caller passes it anyway
    expect(() => new Intl.NumberFormat("en", { maximumFractionDigits: "true" })).toThrow(RangeError);
    // @ts-expect-error as above
    expect(intl.format.number(1.25, { maximumFractionDigits: "true" })).toBe("1.25");
    expect(reports).toHaveLength(2);
  });

  // Oracle: Intl.NumberFormat on each options object as given. Intl converts a boxed string to its text and an array
  // through `toString` (`["min2"]` is `"min2"`), so a formatter one of them built must never serve another, in either
  // order.
  it("formats boxed and array option values as Intl converts them, never with another's formatter", () => {
    const { format } = createIntl({ locale: "en", catalog: english(), timeZone: "UTC" });
    // oxlint-disable-next-line unicorn/new-for-builtins -- the boxed string is the untyped input under test
    const sek: unknown = Object("SEK");
    // oxlint-disable-next-line unicorn/new-for-builtins -- the second boxed currency under test
    const nok: unknown = Object("NOK");
    const calls = [
      { style: "currency", currency: sek },
      { style: "currency", currency: nok },
      { useGrouping: ["min2"] },
      { useGrouping: true },
      { useGrouping: ["min2"] },
    ];

    for (const options of calls) {
      // @ts-expect-error a boxed string or an array is no option value; an untyped caller passes it anyway
      expect(format.number(1234, options)).toBe(new Intl.NumberFormat("en", options).format(1234));
    }
  });

  // Oracle: Intl.NumberFormat on the overrides' own options, which the previous release spread with or without a base
  // (`{ ...base, ...overrides }`): an inherited option is no override, no later call gets a formatter built with it, and
  // `null` overrides are none.
  it("reads only the overrides' own options when no base precedes them", () => {
    class Inherited {
      readonly minimumIntegerDigits = 3;

      get style(): "percent" {
        return "percent";
      }
    }
    const { format } = createIntl({ locale: "en", catalog: english(), timeZone: "UTC" });
    const own = new Intl.NumberFormat("en", { minimumIntegerDigits: 3 }).format(0.125);

    expect([
      format.number(0.125, undefined, new Inherited()),
      format.number(0.125, { minimumIntegerDigits: 3 }),
    ]).toEqual([own, own]);
    // An untyped caller's null overrides spread to none, so the default options format.
    // @ts-expect-error null is no overrides object; an untyped caller passes it anyway
    expect(format.number(1234, undefined, null)).toBe(new Intl.NumberFormat("en").format(1234));
  });

  // Oracle: Intl.NumberFormat on each instance's own style. Two formats objects whose styles differ only in a boxed
  // value must not share prepared styles.
  it("prepares each instance's styles from its own boxed option values", () => {
    const intlFor = (currency: string) => {
      // oxlint-disable-next-line unicorn/new-for-builtins -- the boxed string is the untyped input under test
      const boxed: unknown = Object(currency);

      return createIntl({
        locale: "en",
        catalog: english(),
        timeZone: "UTC",
        // @ts-expect-error a boxed string is no currency; an untyped caller passes it anyway
        formats: { number: { money: { style: "currency", currency: boxed } } },
      });
    };

    expect([intlFor("DKK").format.number(1, "money"), intlFor("ISK").format.number(1, "money")]).toEqual([
      new Intl.NumberFormat("en", { style: "currency", currency: "DKK" }).format(1),
      new Intl.NumberFormat("en", { style: "currency", currency: "ISK" }).format(1),
    ]);
  });

  // Oracle: Intl.NumberFormat on a plain EUR options object. A getter that flips a sibling option while the options are
  // read must not leave a USD formatter under the EUR options' key for the next caller.
  it("never stores a formatter under options a getter changed while they were read", () => {
    const { format } = createIntl({ locale: "en", catalog: english(), timeZone: "UTC" });
    const flipping = {
      get minimumIntegerDigits(): number {
        this.currency = this.currency === "USD" ? "EUR" : "USD";

        return 2;
      },
      style: "currency" as const,
      currency: "USD",
    };
    const plain = { minimumIntegerDigits: 2, style: "currency", currency: "EUR" } as const;

    format.number(10, flipping);
    expect(format.number(10, plain)).toBe(new Intl.NumberFormat("en", plain).format(10));
  });

  // Oracle: Intl.NumberFormat on the style's options as they are at each call. The previous release read a named style
  // anew on every call, so an untyped caller's array value that changes shows in the next call, by name and in a message.
  it("reads a named style with an array value anew on every call, by name and in a message", () => {
    const source = "{n, number, money}";
    const currency = ["CHF"];
    const { format, t } = createIntl({
      locale: "en",
      catalog: english(source),
      timeZone: "UTC",
      // @ts-expect-error an array is no currency; an untyped caller passes it anyway
      formats: { number: { money: { style: "currency", currency } } },
    });
    const outputs = () => [format.number(1, "money"), t(source, { n: 1 })];
    const before = outputs();
    currency[0] = "JPY";

    expect([...before, ...outputs()]).toEqual([
      ...Array.from({ length: 2 }, () =>
        new Intl.NumberFormat("en", { style: "currency", currency: "CHF" }).format(1)
      ),
      ...Array.from({ length: 2 }, () =>
        new Intl.NumberFormat("en", { style: "currency", currency: "JPY" }).format(1)
      ),
    ]);
  });

  // Oracle: Intl.ListFormat rejects `false` options (a TypeError), which the previous release reported before falling
  // back to String(values); enumerating `false` as no options would format the list instead.
  it("passes an untyped caller's primitive options to Intl, which rejects them", () => {
    const causes: Array<unknown> = [];
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: "UTC",
      onError: (error) => causes.push(error.cause),
    });

    // @ts-expect-error false is no options object; the oracle's own rejection
    expect(() => new Intl.ListFormat("en", false)).toThrow(TypeError);
    // @ts-expect-error false is no options object; an untyped caller passes it anyway
    expect(format.list(["a", "b"], false)).toBe("a,b");
    expect(causes).toEqual([expect.any(TypeError)]);
  });

  // Oracle: Intl.ListFormat checks the locale before the options, so `null` options under a locale that is no BCP 47 tag
  // reject with a RangeError, which the previous release reported before falling back to String(values).
  it("passes an untyped caller's null options to Intl, which checks the locale first", () => {
    const causes: Array<unknown> = [];
    const { format } = createIntl({
      locale: "en_US",
      catalog: english(),
      timeZone: "UTC",
      onError: (error) => causes.push(error.cause),
    });

    // @ts-expect-error null is no options object; the oracle's own rejection
    expect(() => new Intl.ListFormat("en_US", null)).toThrow(RangeError);
    // @ts-expect-error null is no options object; an untyped caller passes it anyway
    expect(format.list(["a", "b"], null)).toBe("a,b");
    expect(causes).toEqual([expect.any(RangeError)]);
  });

  // Oracle: Intl.NumberFormat on the class's own enumerable options, none: a class used as an options bag reads alike
  // inline and as a named style, never through its non-enumerable static getter.
  it("reads a class used as options by its own enumerable options, inline and by name", () => {
    // oxlint-disable-next-line typescript/no-extraneous-class, unicorn/no-static-only-class -- a class used as an options bag is the untyped input under test
    class Percent {
      static get style(): "percent" {
        return "percent";
      }
    }
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: "UTC",
      formats: { number: { share: Percent } },
    });
    const own = new Intl.NumberFormat("en", Object.fromEntries(Object.entries(Percent))).format(0.25);

    expect([format.number(0.25, Percent), format.number(0.25, "share")]).toEqual([own, own]);
  });

  // `toString` is a name on every object's prototype, so it is missing too.
  it("falls back to String(value) for a missing format", () => {
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: OSLO,
      onError: () => undefined,
    });

    expect([
      format.list("ab", "missing"),
      format.list(new Set(["apple", "banana"]), "missing"),
      format.number(1234.5, "toString"),
    ]).toEqual(["ab", "[object Set]", "1234.5"]);
  });

  // Oracle: format.list reports any formatting error (including non-iterable values from untyped callers and throwing
  // iterables) as FormatFailed and falls back to String(values) rather than throwing uncaught.
  it("reports FormatFailed and falls back to String(values) for non-iterable or throwing list inputs", () => {
    const reported: Array<{ readonly tag: string | undefined; readonly key: string }> = [];
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: OSLO,
      onError: (error, key) => {
        reported.push({ tag: "_tag" in error ? String(error._tag) : undefined, key });
      },
    });
    const badIterable: Iterable<string> = {
      [Symbol.iterator]() {
        throw new Error("iterator boom");
      },
    };

    // @ts-expect-error untyped non-iterable input reaches format.list at runtime
    expect(format.list(42)).toBe("42");
    expect(format.list(badIterable)).toBe("[object Object]");
    expect(reported).toEqual([
      { tag: "FormatFailed", key: "format.list" },
      { tag: "FormatFailed", key: "format.list" },
    ]);
  });

  // Oracle: the error boundary's contract, that format.list never throws past it: an array whose element getter
  // throws fails its read once (reported as FormatFailed), and its `String(values)` fallback, whose `join` reads the
  // element again, throws too, so the fallback is empty. A throwing onError still propagates, as for every input.
  it("falls back to empty text when String(values) throws too, and lets a throwing onError through", () => {
    const failing = (): Array<string> => {
      const values = ["a", "b"];
      Object.defineProperty(values, 1, {
        get() {
          throw new Error("element boom");
        },
      });

      return values;
    };
    const reported: Array<{ readonly tag: string | undefined; readonly key: string }> = [];
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: OSLO,
      onError: (error, key) => {
        reported.push({ tag: "_tag" in error ? String(error._tag) : undefined, key });
      },
    });
    const throwingIntl = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: OSLO,
      onError: (error) => {
        throw error;
      },
    });

    expect([format.list(failing()), reported]).toEqual(["", [{ tag: "FormatFailed", key: "format.list" }]]);
    expect(() => throwingIntl.format.list(failing())).toThrow(
      expect.objectContaining({ _tag: "FormatFailed" })
    );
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

  // Oracle: `@elmeragroup/intl`'s `FormatFailed` error-boundary contract (caught and reported via `onError` with
  // `String(values)` fallback for non-iterables, `undefined`, null-prototype throws, and errors whose `message`
  // getter throws), plus `next-intl` v4.14.9's evaluation order consuming the iterable before reading options.
  it("reports FormatFailed for invalid/throwing list inputs and consumes valid iterables before reading options", () => {
    const reported: Array<{ readonly tag: string | undefined; readonly key: string }> = [];
    const { format } = createIntl({
      locale: "en",
      catalog: english(),
      timeZone: OSLO,
      onError: (error, key) => {
        reported.push({ tag: "_tag" in error ? String(error._tag) : undefined, key });
      },
    });

    const untyped = { values: ["a"] };
    Reflect.set(untyped, "values", undefined);
    const undefinedResult = format.list(untyped.values);
    const nullProtoThrowing: Iterable<string> = {
      [Symbol.iterator]() {
        throw Object.create(null);
      },
    };
    const badMessageError = new Error("ignored");
    Object.defineProperty(badMessageError, "message", {
      get() {
        throw new Error("message getter exploded");
      },
    });
    const getterThrowing: Iterable<string> = {
      [Symbol.iterator]() {
        throw badMessageError;
      },
    };
    const symbolMessageError = new Error("ignored");
    Reflect.set(symbolMessageError, "message", Symbol("boom"));
    const symbolThrowing: Iterable<string> = {
      [Symbol.iterator]() {
        throw symbolMessageError;
      },
    };

    const options: Intl.ListFormatOptions = { type: "conjunction" };
    function* mutating() {
      options.type = "disjunction";
      yield "a";
      yield "b";
    }

    expect([
      undefinedResult,
      format.list(nullProtoThrowing),
      format.list(getterThrowing),
      format.list(symbolThrowing),
      format.list(mutating(), options),
      reported,
    ]).toEqual([
      "undefined",
      "[object Object]",
      "[object Object]",
      "[object Object]",
      "a or b",
      [
        { tag: "FormatFailed", key: "format.list" },
        { tag: "FormatFailed", key: "format.list" },
        { tag: "FormatFailed", key: "format.list" },
        { tag: "FormatFailed", key: "format.list" },
      ],
    ]);
  });
});
