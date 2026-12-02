import { IntlMessageFormat } from "intl-messageformat";
import { describe, expect, it } from "vitest";

import type { Catalog, Descriptor, Formats, MessageValue } from "@elmeragroup/intl/core";
import { createIntl, msg } from "@elmeragroup/intl/core";
import { readCatalogEntry } from "@elmeragroup/intl/internal/catalog";
import { formatEntry, resolveFormats } from "@elmeragroup/intl/internal/icu";
import { hashKey } from "@elmeragroup/intl/internal/message";

import { compileCatalog } from "../src/compile";

function compileOne(locale: string, message: string, formats?: Formats): Catalog {
  const po = `msgid ""\nmsgstr ""\n\nmsgid ${JSON.stringify(message)}\nmsgstr ${JSON.stringify(message)}\n`;
  const result = compileCatalog(po, locale, { formats });

  if (result._tag !== "Compiled") {
    throw result;
  }

  return result.catalog;
}

function oracleFormat(
  message: string,
  locale: string,
  values: Readonly<Record<string, MessageValue | null>>,
  timeZone: string,
  formats?: Formats
): string {
  const imf = new IntlMessageFormat(
    message,
    locale,
    {
      date: formats?.dateTime,
      time: formats?.dateTime,
      number: formats?.number,
    },
    {
      formatters: {
        getNumberFormat: (locales, options) => new Intl.NumberFormat(locales, options),
        getDateTimeFormat: (locales, options) =>
          new Intl.DateTimeFormat(locales, { ...options, timeZone: options?.timeZone ?? timeZone }),
        getPluralRules: (locales, options) => new Intl.PluralRules(locales, options),
      },
    }
  );

  return String(imf.format(values));
}

// Unit under test: the parser-free IR evaluator and bounded integer memoization in `@elmeragroup/intl/core`,
// compiled through `compileCatalog`. Oracle: `Intl.NumberFormat` and `IntlMessageFormat` directly on the same locale,
// timeZone, formats and values.
describe("evaluator differential parity against IntlMessageFormat", () => {
  const NUMBER_LOCALES = [
    "en",
    "nb",
    "de-CH",
    "en-IN",
    "es",
    "pl",
    "sv",
    "fr",
    "ar-EG",
    "en-u-nu-arab",
  ] as const;
  const NUMBER_VALUES: ReadonlyArray<number | bigint> = [
    0,
    -0,
    1,
    999,
    1000,
    1234,
    9999,
    10000,
    12345,
    999999,
    1000000,
    123456789,
    1000000000,
    -5,
    -1234,
    12.5,
    12345678901234567890n,
  ];

  it.each(NUMBER_LOCALES)(
    "matches Intl.NumberFormat and IntlMessageFormat across edge numbers in %s",
    (locale) => {
      const message = "{n, number}";
      const descriptor = msg(message);
      const catalog = compileOne(locale, message);
      const intl = createIntl({ locale, catalog, timeZone: "UTC" });
      const nf = new Intl.NumberFormat(locale);

      for (const n of NUMBER_VALUES) {
        expect(intl.format.number(n)).toBe(nf.format(n));
        expect(intl.t.from(descriptor, { n })).toBe(oracleFormat(message, locale, { n }, "UTC"));
      }
    }
  );

  it("preserves full precision for unscaled numeric strings in {n, number}", () => {
    const cases: ReadonlyArray<Descriptor> = [msg("{n, number}"), msg("{n, number, integer}")];

    for (const descriptor of cases) {
      const catalog = compileOne("en", descriptor.message);
      const intl = createIntl({ locale: "en", catalog, timeZone: "UTC" });
      const values = { n: "9007199254740993" } as const;

      expect(intl.t.from(descriptor, values)).toBe(oracleFormat(descriptor.message, "en", values, "UTC"));
    }
  });

  it("matches IntlMessageFormat on multi-category plurals, ordinals, offsets, large BigInts, and # inside interpolated values", () => {
    const cases: ReadonlyArray<{
      readonly locale: string;
      readonly descriptor: Descriptor;
      readonly values: Readonly<Record<string, MessageValue>>;
    }> = [
      // pt-PT: 0 is `other` (unlike fr where 0 is `one`)
      ...[0, 1, 2].map((count) => ({
        locale: "pt-PT",
        descriptor: msg("{count, plural, one {# item} other {# itens}}"),
        values: { count },
      })),
      // ar: all 6 CLDR plural categories
      ...[0, 1, 2, 3, 11, 100].map((count) => ({
        locale: "ar",
        descriptor: msg("{count, plural, zero {z:#} one {o:#} two {t:#} few {f:#} many {m:#} other {x:#}}"),
        values: { count },
      })),
      // pl & ru: few / many / other across boundaries including > 100 (outside small-int memo)
      ...[0, 1, 2, 5, 22, 101, 102].map((count) => ({
        locale: "pl",
        descriptor: msg("{count, plural, one {# plik} few {# pliki} many {# plikow} other {# pliku}}"),
        values: { count },
      })),
      ...[1, 2, 5, 21, 102].map((count) => ({
        locale: "ru",
        descriptor: msg("{count, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}"),
        values: { count },
      })),
      // en ordinal across teens and > 100
      ...[1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101].map((n) => ({
        locale: "en",
        descriptor: msg("{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}"),
        values: { n },
      })),
      // offset: exact matches use raw value; category and `#` use raw - offset
      ...[0, 1, 2, 3, 5].map((count) => ({
        locale: "en",
        descriptor: msg(
          "{count, plural, offset:1 =0 {Nobody} =1 {Only {host}} one {{host} and # other} other {{host} and # others}}"
        ),
        values: { count, host: "Ada" },
      })),
      // Large BigInt plural/ordinal offset parity: exact =12 matches before offset; > MAX_SAFE_INTEGER uses Number(raw) - offset
      {
        locale: "en",
        descriptor: msg("{n, plural, =12 {exact twelve} other {#}}"),
        values: { n: 12n },
      },
      {
        locale: "en",
        descriptor: msg("{n, plural, offset:1 one {one #} other {#}}"),
        values: { n: 9007199254740993n },
      },
      {
        locale: "en",
        descriptor: msg("{n, selectordinal, offset:1 one {#st} two {#nd} few {#rd} other {#th}}"),
        values: { n: 9007199254740993n },
      },
      // Interpolated string containing literal `#` must never be substituted by plural `#`
      {
        locale: "en",
        descriptor: msg("{count, plural, one {{lang}: # item} other {{lang}: # items}}"),
        values: { count: 4, lang: "C#" },
      },
      // `#` inside a select arm nested in a plural is literal text: FormatJS's parser reads it as no pound
      {
        locale: "en",
        descriptor: msg("{count, plural, other {#: {kind, select, a {A #} other {B #}}}}"),
        values: { count: 5, kind: "a" },
      },
    ];

    for (const { locale, descriptor, values } of cases) {
      const catalog = compileOne(locale, descriptor.message);
      const intl = createIntl({ locale, catalog, timeZone: "UTC" });

      expect(intl.t.from(descriptor, values)).toBe(oracleFormat(descriptor.message, locale, values, "UTC"));
    }
  });

  it("matches IntlMessageFormat on number skeletons, ::scale, and date/time skeletons across time zones", () => {
    const sampleDate = new Date("2026-03-15T23:30:00Z");
    const cases: ReadonlyArray<{
      readonly locale: string;
      readonly timeZone: string;
      readonly descriptor: Descriptor;
      readonly values: Readonly<Record<string, MessageValue>>;
    }> = [
      {
        locale: "de",
        timeZone: "UTC",
        descriptor: msg("Price: {n, number, ::currency/EUR}"),
        values: { n: 1234.5 },
      },
      {
        locale: "en",
        timeZone: "UTC",
        descriptor: msg("Share: {n, number, ::percent}"),
        values: { n: 0.425 },
      },
      {
        locale: "en",
        timeZone: "UTC",
        descriptor: msg("Scaled: {n, number, ::scale/100}"),
        values: { n: 1.25 },
      },
      {
        locale: "en",
        timeZone: "UTC",
        descriptor: msg("Big scaled: {n, number, ::scale/100}"),
        values: { n: 42n },
      },
      {
        locale: "nb",
        timeZone: "Europe/Oslo",
        descriptor: msg("Oslo: {d, date, ::yyyyMMMd} {d, time, ::Hm}"),
        values: { d: sampleDate },
      },
      {
        locale: "ja",
        timeZone: "Asia/Tokyo",
        descriptor: msg("Tokyo: {d, date, short} {d, time, short}"),
        values: { d: sampleDate },
      },
    ];

    for (const { locale, timeZone, descriptor, values } of cases) {
      const catalog = compileOne(locale, descriptor.message);
      const intl = createIntl({ locale, catalog, timeZone });

      expect(intl.t.from(descriptor, values)).toBe(
        oracleFormat(descriptor.message, locale, values, timeZone)
      );
    }
  });

  it("isolates bound style caches when two translators share one catalog with different formats", () => {
    const message = "Total: {amount, number, money}";
    const nokFormats: Formats = { number: { money: { style: "currency", currency: "NOK" } } };
    const eurFormats: Formats = { number: { money: { style: "currency", currency: "EUR" } } };
    const catalog = compileOne("nb", message, nokFormats);

    const nokIntl = createIntl({ locale: "nb", catalog, timeZone: "UTC", formats: nokFormats });
    const eurIntl = createIntl({ locale: "nb", catalog, timeZone: "UTC", formats: eurFormats });

    expect(nokIntl.t(message, { amount: 250 })).toBe(
      oracleFormat(message, "nb", { amount: 250 }, "UTC", nokFormats)
    );
    expect(eurIntl.t(message, { amount: 250 })).toBe(
      oracleFormat(message, "nb", { amount: 250 }, "UTC", eurFormats)
    );
    // Re-calling the first verifies the second did not overwrite its cached Intl.NumberFormat slot.
    expect(nokIntl.t(message, { amount: 250 })).toBe(
      oracleFormat(message, "nb", { amount: 250 }, "UTC", nokFormats)
    );
  });

  // Oracle: Intl.NumberFormat accepts `useGrouping: true` and rejects `useGrouping: ["typo"]` (a RangeError), which
  // IntlMessageFormat then throws formatting the style; the build's dry-format must reject it however the other formats.
  it("rejects a style whose array option Intl rejects, beside one with a boolean option", () => {
    const message = "{n, number, valid} and {n, number, invalid}";
    // @ts-expect-error an array is no grouping; an untyped formats file passes it anyway
    const formats: Formats = { number: { valid: { useGrouping: true }, invalid: { useGrouping: ["typo"] } } };
    const po = `msgid ""\nmsgstr ""\n\nmsgid ${JSON.stringify(message)}\nmsgstr ""\n`;

    expect(() => new Intl.NumberFormat("en", { useGrouping: true })).not.toThrow();
    // @ts-expect-error as above, for the oracle
    expect(() => new Intl.NumberFormat("en", { useGrouping: ["typo"] })).toThrow(RangeError);
    expect(compileCatalog(po, "en", { formats })._tag).toBe("CatalogCompileError");
  });

  it("keeps exact string tag names for x-prefixed integers above MAX_SAFE_INTEGER", () => {
    // Widened: `t` takes no values for a message of tags alone; the runtime's tag check is what this test reaches.
    const descriptor: Descriptor = msg("<x9007199254740993>text</x9007199254740993>");
    // compileOne runs dryFormat with tag renderer keyed by exact tag name "x9007199254740993"; unsafe Number
    // encoding would round to 9007199254740992 and fail dryFormat with MissingValueError("x9007199254740992").
    const catalog = compileOne("en", descriptor.message);
    const intl = createIntl({ locale: "en", catalog, timeZone: "UTC", onError: () => undefined });

    expect(() => intl.t.from(descriptor, {})).toThrow('Missing value for argument "x9007199254740993"');
  });

  it("rejects inherited Object.prototype keys as MissingValueError instead of reading prototype methods", () => {
    const descriptor: Descriptor = msg("Key: {toString}");
    const catalog = compileOne("en", descriptor.message);

    const reported: Array<Error> = [];
    const intl = createIntl({
      locale: "en",
      catalog,
      timeZone: "UTC",
      onError: (error) => {
        reported.push(error);
      },
    });
    // The prototype's `toString` is text, so a lookup that read inherited keys would format it rather than throw.
    // SAFETY: Object.create returns `any`; this record has no own key, and its prototype's one value is text.
    const values = Object.create({ toString: "inherited text" }) as Readonly<Record<string, MessageValue>>;

    expect(() => intl.t.from(descriptor, values)).toThrow('Missing value for argument "toString"');
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      _tag: "MissingValueError",
      code: "MISSING_VALUE",
      argument: "toString",
    });
  });
});

// Unit under test: the evaluator on what an untyped JavaScript caller passes (a present `null`, a bigint date) and on
// plural operands past the dense memo. Oracle: `IntlMessageFormat` on the same message, locale and values.
describe("evaluator parity on untyped values and memoized plural operands", () => {
  // A boxed decimal string reaches Intl as given, whose ToIntlMathematicalValue keeps every digit.
  it("keeps a boxed decimal string exact in {n, number}, as IntlMessageFormat does", () => {
    const descriptor: Descriptor = msg("{n, number}");
    const intl = createIntl({ locale: "en", catalog: compileOne("en", descriptor.message), timeZone: "UTC" });
    // oxlint-disable-next-line unicorn/new-for-builtins -- the boxed string is the untyped input under test
    const boxed: unknown = Object("9007199254740993");
    const oracle = new IntlMessageFormat(descriptor.message, "en").format({ n: String(boxed) });

    // @ts-expect-error a String object is no message value; an untyped JavaScript caller passes it anyway
    expect(intl.t.from(descriptor, { n: boxed })).toBe(oracle);
    expect(oracle).toBe("9,007,199,254,740,993");
  });

  it("lets Intl coerce a present null and reject a bigint date, as IntlMessageFormat does", () => {
    const cases: ReadonlyArray<Descriptor> = [
      msg("{n, number}"),
      msg("{n, number, integer}"),
      msg("{n, plural, =0 {none} one {# item} other {# items}}"),
    ];

    for (const descriptor of cases) {
      const intl = createIntl({
        locale: "en",
        catalog: compileOne("en", descriptor.message),
        timeZone: "UTC",
      });
      // @ts-expect-error null is no message value; an untyped JavaScript caller passes it anyway
      expect(intl.t.from(descriptor, { n: null })).toBe(
        oracleFormat(descriptor.message, "en", { n: null }, "UTC")
      );
    }

    // Widened: its values are any message values, so a bigint type-checks where `{d, date}` needs a date.
    const date: Descriptor = msg("{d, date, short}");
    const intl = createIntl({
      locale: "en",
      catalog: compileOne("en", date.message),
      timeZone: "UTC",
      onError: () => undefined,
    });
    expect(() => oracleFormat(date.message, "en", { d: 0n }, "UTC")).toThrow(TypeError);
    expect(() => intl.t.from(date, { d: 0n })).toThrow(TypeError);
  });

  // A boxed bigint unboxes to a bigint, which `*` and `-` refuse to mix with a number, where a `Number` conversion would
  // round away its last digit.
  it("rejects a boxed bigint under ::scale and as a plural operand, as IntlMessageFormat does", () => {
    const cases: ReadonlyArray<Descriptor> = [
      msg("{n, number, ::scale/2}"),
      msg("{n, plural, one {# item} other {# items}}"),
    ];
    // oxlint-disable-next-line unicorn/new-for-builtins -- the boxed bigint is the untyped input under test
    const boxed: unknown = Object(9_007_199_254_740_993n);

    for (const descriptor of cases) {
      const intl = createIntl({
        locale: "en",
        catalog: compileOne("en", descriptor.message),
        timeZone: "UTC",
        onError: () => undefined,
      });

      // @ts-expect-error a BigInt object is no message value; an untyped JavaScript caller passes it anyway
      expect(() => oracleFormat(descriptor.message, "en", { n: boxed }, "UTC")).toThrow(TypeError);
      // @ts-expect-error as above
      expect(() => intl.t.from(descriptor, { n: boxed })).toThrow(TypeError);
    }
  });

  // `t` renders no tag. A tag's value that is supplied but no function is the wrong type, one that is absent is missing.
  it("reports a tag's value in t by IntlMessageFormat's error code", () => {
    const descriptor: Descriptor = msg("<b>Pay</b>");
    const intl = createIntl({
      locale: "en",
      catalog: compileOne("en", descriptor.message),
      timeZone: "UTC",
      onError: () => undefined,
    });
    const oracle = new IntlMessageFormat(descriptor.message, "en");

    expect(() => oracle.format({ b: "bold" })).toThrow(expect.objectContaining({ code: "INVALID_VALUE" }));
    expect(() => intl.t.from(descriptor, { b: "bold" })).toThrow(
      expect.objectContaining({ code: "INVALID_VALUE" })
    );
    expect(() => oracle.format({})).toThrow(expect.objectContaining({ code: "MISSING_VALUE" }));
    expect(() => intl.t.from(descriptor, {})).toThrow(expect.objectContaining({ code: "MISSING_VALUE" }));
  });

  // The previous release passed `t`'s values to IntlMessageFormat as a copy of their own enumerable properties. Oracle:
  // IntlMessageFormat on that copy, which an `Error`'s `message` and a non-enumerable tag value are not in.
  it("reads t's values from their own enumerable properties, as the previous release copied them", () => {
    const error = new Error("details");
    const hidden = Object.defineProperty({}, "b", { value: "bold" });
    const tag: Descriptor = msg("<b>Pay</b>");
    const intl = createIntl({
      locale: "en",
      catalog: compileOne("en", "Error: {message}"),
      timeZone: "UTC",
      onError: () => undefined,
    });
    const tagIntl = createIntl({
      locale: "en",
      catalog: compileOne("en", tag.message),
      timeZone: "UTC",
      onError: () => undefined,
    });
    // The previous release's copy, `Object.fromEntries(Object.entries(values))`, of either is empty.
    expect([Object.entries(error), Object.entries(hidden)]).toEqual([[], []]);
    expect(() => new IntlMessageFormat("Error: {message}", "en").format({})).toThrow(
      expect.objectContaining({ code: "MISSING_VALUE" })
    );
    expect(() => intl.t("Error: {message}", error)).toThrow(
      expect.objectContaining({ code: "MISSING_VALUE" })
    );
    expect(() => new IntlMessageFormat(tag.message, "en").format({})).toThrow(
      expect.objectContaining({ code: "MISSING_VALUE" })
    );
    expect(() => tagIntl.t.from(tag, hidden)).toThrow(expect.objectContaining({ code: "MISSING_VALUE" }));
  });

  // The previous release's rich path passed IntlMessageFormat a spread of the values, but read a plain `{x}` from any
  // own property. Oracle: IntlMessageFormat on the values (`in` sees a non-enumerable own one) for the plain argument,
  // and on their spread for the number.
  it("reads a rich plain argument from any own property and a number from an own enumerable one", () => {
    const values = Object.defineProperties({}, { x: { value: "seen" }, n: { value: 5 } });
    const entryOf = (message: string) => {
      const catalog = compileOne("en", message);
      const entry = readCatalogEntry(catalog, hashKey(message));

      if (entry === undefined) {
        throw new Error(`no entry for ${message}`);
      }

      return () => formatEntry(entry, catalog, "en", "UTC", resolveFormats(undefined), values);
    };

    expect(entryOf("{x}")()).toBe(new IntlMessageFormat("{x}", "en").format(values));
    expect(() => new IntlMessageFormat("{n, number}", "en").format({ ...values })).toThrow(
      expect.objectContaining({ code: "MISSING_VALUE" })
    );
    expect(entryOf("{n, number}")).toThrow(expect.objectContaining({ code: "MISSING_VALUE" }));
  });

  // IntlMessageFormat scales only by a truthy `scale`, so a `null` or `NaN` one leaves the value, a bigint included, as
  // is. Oracle: IntlMessageFormat on the same style; the build's dry-format compiles it, as the previous release did.
  it.each([null, Number.NaN])(
    "leaves the value unscaled for a %s scale, as IntlMessageFormat does",
    (scale) => {
      const message = "{n, number, actual}";
      // @ts-expect-error null is no scale; an untyped formats file passes it anyway
      const formats: Formats = { number: { actual: { style: "decimal", scale } } };
      const po = `msgid ""\nmsgstr ""\n\nmsgid ${JSON.stringify(message)}\nmsgstr ""\n`;
      const result = compileCatalog(po, "en", { formats });

      if (result._tag !== "Compiled") {
        throw result;
      }

      const intl = createIntl({ locale: "en", catalog: result.catalog, timeZone: "UTC", formats });

      expect([intl.t.from(msg(message), { n: 7 }), intl.t.from(msg(message), { n: 7n })]).toEqual([
        oracleFormat(message, "en", { n: 7 }, "UTC", formats),
        oracleFormat(message, "en", { n: 7n }, "UTC", formats),
      ]);
    }
  );

  it("selects plural categories past the dense memo, twice each, as IntlMessageFormat does", () => {
    const cases: ReadonlyArray<{ readonly locale: string; readonly descriptor: Descriptor }> = [
      {
        locale: "pl",
        descriptor: msg("{n, plural, one {# plik} few {# pliki} many {# plikow} other {# pliku}}"),
      },
      {
        locale: "ru",
        descriptor: msg("{n, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}"),
      },
      {
        locale: "fr",
        descriptor: msg("{n, plural, one {# fichier} many {# de fichiers} other {# fichiers}}"),
      },
      { locale: "en", descriptor: msg("{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}") },
    ];
    const operands = [101, 102, 105, 111, 122, 1000, 1001, 1.5, 2.5, 1_000_000, 1_000_000.5, -3, -0];

    for (const { locale, descriptor } of cases) {
      const intl = createIntl({ locale, catalog: compileOne(locale, descriptor.message), timeZone: "UTC" });

      for (const n of [...operands, ...operands]) {
        expect(intl.t.from(descriptor, { n })).toBe(oracleFormat(descriptor.message, locale, { n }, "UTC"));
      }
    }
  });
});

// Unit under test: the evaluator's rich output through `formatEntry`, the function the build's dry-format runs. Oracle:
// `IntlMessageFormat.format` with the same tag renderers, which keeps a renderer's array as parts: a `[null]` or
// `[[1, 2]]` reaches the parent tag as one opaque part, and one part alone is returned as itself.
describe("rich parts against IntlMessageFormat", () => {
  type Rendered = string | number | null | { readonly wrapped: unknown } | ReadonlyArray<unknown>;
  const cases: ReadonlyArray<{
    readonly message: string;
    readonly values: Readonly<Record<string, (chunks: Array<unknown>) => Rendered | Array<Rendered>>>;
  }> = [
    { message: "<a><b>x</b></a>", values: { a: (chunks) => ({ wrapped: chunks }), b: () => [null] } },
    { message: "<a><b>x</b></a>", values: { a: (chunks) => ({ wrapped: chunks }), b: () => [[1, 2]] } },
    { message: "<a>x <b>y</b> z</a>", values: { a: (chunks) => ({ wrapped: chunks }), b: () => [1, "w"] } },
    { message: "<b>x</b>", values: { b: () => [null] } },
    { message: "a<b>x</b>c", values: { b: () => [] } },
    { message: "<b>x</b>", values: { b: (chunks) => chunks } },
  ];

  // Oracle: IntlMessageFormat rejects a tag without a renderer before it formats the tag's body, so the inner `b`
  // renderer is never called.
  it("rejects an outer tag without a renderer before running its children, as IntlMessageFormat does", () => {
    const message = "<a><b>x</b></a>";
    const compiled = compileCatalog(
      `msgid ""\nmsgstr ""\n\nmsgid ${JSON.stringify(message)}\nmsgstr ${JSON.stringify(message)}\n`,
      "en"
    );

    if (compiled._tag !== "Compiled") {
      throw compiled;
    }

    const entry = readCatalogEntry(compiled.catalog, hashKey(message));

    if (entry === undefined) {
      throw new Error(`no entry for ${message}`);
    }

    const oracleCalls: Array<unknown> = [];
    const runtimeCalls: Array<unknown> = [];

    expect(() =>
      new IntlMessageFormat(message, "en").format({
        b: (chunks) => {
          oracleCalls.push(chunks);

          return "";
        },
      })
    ).toThrow(/"a"/u);
    expect(() =>
      formatEntry(entry, compiled.catalog, "en", "UTC", resolveFormats(undefined), {
        b: (chunks) => {
          runtimeCalls.push(chunks);

          return "";
        },
      })
    ).toThrow('Missing value for argument "a"');
    expect([oracleCalls, runtimeCalls]).toEqual([[], []]);
  });

  it.each(cases)("formats $message as IntlMessageFormat does", ({ message, values }) => {
    const catalog = compileCatalog(
      `msgid ""\nmsgstr ""\n\nmsgid ${JSON.stringify(message)}\nmsgstr ${JSON.stringify(message)}\n`,
      "en"
    );

    if (catalog._tag !== "Compiled") {
      throw catalog;
    }

    const entry = readCatalogEntry(catalog.catalog, hashKey(message));

    if (entry === undefined) {
      throw new Error(`no entry for ${message}`);
    }

    expect(formatEntry(entry, catalog.catalog, "en", "UTC", resolveFormats(undefined), values)).toEqual(
      new IntlMessageFormat(message, "en").format(values)
    );
  });
});
