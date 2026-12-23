import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { Catalog } from "@elmeragroup/intl/core";
import { createIntl } from "@elmeragroup/intl/core";
import { hashKey, SERIALIZER_VERSION } from "@elmeragroup/intl/internal/message";

import type { CompileProblem, UnreachableArm } from "../src/compile";
import { compileCatalog, loadCatalog } from "../src/compile";
import { formatPo } from "../src/po";

type Entry = { readonly source: string; readonly translation: string; readonly context?: string };

function po(locale: string, entries: ReadonlyArray<Entry>): string {
  return formatPo(
    locale,
    entries.map(({ source, translation, context }) => ({
      source,
      translation,
      context,
      references: [],
      comments: [],
      flags: [],
    }))
  );
}

function problems(locale: string, entries: ReadonlyArray<Entry>): ReadonlyArray<CompileProblem> {
  const compiled = compileCatalog(po(locale, entries), locale);

  return compiled._tag === "Compiled" ? [] : compiled.problems;
}

// The unreachable arms, as `arm reason`, or the compile error's message when it fails.
function unreachable(locale: string, entries: ReadonlyArray<Entry>): ReadonlyArray<string> {
  const compiled = compileCatalog(po(locale, entries), locale);

  return compiled._tag === "Compiled"
    ? compiled.unreachable.map(({ arm, reason }: UnreachableArm) => `${arm} ${reason}`)
    : [compiled.message];
}

// The catalog as it reaches a browser: through JSON.
function shipped(locale: string, entries: ReadonlyArray<Entry>): Catalog {
  const compiled = compileCatalog(po(locale, entries), locale);

  if (compiled._tag !== "Compiled") {
    throw compiled;
  }

  const value: unknown = JSON.parse(JSON.stringify(compiled.catalog));

  // SAFETY: the JSON round trip of a compiled catalog, which is what this test hands the runtime on purpose.
  return value as Catalog;
}

// Unit under test: compileCatalog's validation of the artifact it emits. Oracle: Intl's own verdict on each option
// (it rejects the currency "NOKK" and cannot scale a bigint by 0.5), and each locale's CLDR plural rules.
describe("dry-format", () => {
  it("fails a translation whose number skeleton names a currency Intl rejects (node pass)", () => {
    const source = "{n, number, ::currency/NOK}";

    const [problem, ...others] = problems("no", [{ source, translation: "{n, number, ::currency/NOKK}" }]);

    expect([problem?.key, problem?.pass, others]).toEqual([source, "node", []]);
    expect(problem?.reason).toMatch(/Invalid currency code : NOKK/u);
    expect(problems("no", [{ source, translation: source }])).toEqual([]);
  });

  it("fails a scale a bigint cannot take (node pass)", () => {
    const source = "{n, number, ::scale/0.5}";

    const [problem, ...others] = problems("no", [{ source, translation: source }]);

    expect([problem?.pass, others]).toEqual(["node", []]);
    expect(problem?.reason).toMatch(/fractional scale 0.5 to bigint/u);
  });

  // Oracle: Intl.DateTimeFormat rejects an empty timeZone string (`RangeError`), and ICU named styles forward
  // `options.timeZone ?? timeZone` without treating `""` as unset.
  it("rejects a configured dateTime style with an empty timeZone during compileCatalog validation", () => {
    const source = "On {d, date, short}";
    const compiled = compileCatalog(po("en", [{ source, translation: "" }]), "en", {
      formats: { dateTime: { short: { timeZone: "" } } },
    });

    expect(compiled._tag).toBe("CatalogCompileError");

    if (compiled._tag === "CatalogCompileError") {
      expect(compiled.problems).toHaveLength(1);
      expect(compiled.problems[0]?.pass).toBe("node");
      expect(compiled.problems[0]?.reason).toMatch(/Invalid time zone/u);
    }
  });

  // Every fixed sample selects `other` here; only a value whose offset difference is `one` in Finnish reaches the arm.
  // The node pass formats the arm's node whether or not a value reaches it; the branch pass reaches it too.
  it("fails a currency in an arm only an offset selects, and reaches that arm", () => {
    const source = "{n, plural, offset:100 one {one} other {# other}}";

    const [problem, ...others] = problems("fi", [
      { source, translation: "{n, plural, offset:100 one {{n, number, ::currency/NOKK}} other {# muuta}}" },
    ]);

    expect([problem?.pass, others]).toEqual(["node", []]);
    expect(problem?.reason).toMatch(/Invalid currency code : NOKK/u);
    expect(
      unreachable("fi", [
        { source, translation: "{n, plural, offset:100 one {{n, number}} other {# muuta}}" },
      ])
    ).toEqual([]);
  });

  // Finnish `one` is 1, so `one` takes n = 10001 here, far outside any fixed window around 0.
  it("reaches a category arm through a large offset", () => {
    const source = "{n, plural, offset:10000 one {one arm} other {# other}}";
    const entries = [{ source, translation: "{n, plural, offset:10000 one {one arm} other {# muuta}}" }];

    expect(unreachable("fi", entries)).toEqual([]);
    expect(
      createIntl({ locale: "fi", catalog: shipped("fi", entries), timeZone: "UTC" }).t(source, { n: 10001 })
    ).toBe("one arm");
  });

  // Finnish has no `few` (CLDR: one, other), so its plural rules prove the arm dead, and the compile passes.
  it("reports a category the locale never produces as unreachable", () => {
    const source = "{n, plural, one {# item} other {# items}}";

    expect(
      unreachable("fi", [
        { source, translation: "{n, plural, one {# kohde} few {# kohdetta} other {# kohdetta}}" },
      ])
    ).toEqual(["n:few category-absent"]);
  });

  // en `one` is 1 and -1 only, and the exact arms take both; the search cannot prove that, so it lists the arm as not
  // sampled, and the compile passes.
  it("compiles and lists a category arm no sample reaches", () => {
    const source = "{n, plural, =1 {exact one} =-1 {exact minus one} one {category one} other {other}}";

    expect(unreachable("en", [{ source, translation: "" }])).toEqual(["n:one not-sampled"]);
  });

  // The ICU parser requires the inner `other`, yet no value is `one` for the outer plural and not `one` for the inner:
  // one argument, one category. Every locale compiles it, with that arm shadowed.
  it.each(["en", "ar", "pl", "ru", "fr", "cy"])("compiles nested plurals on one argument in %s", (locale) => {
    const source = "{n, plural, one {{n, plural, one {I} other {J}}} other {O}}";

    expect(unreachable(locale, [{ source, translation: locale === "en" ? "" : source }])).toEqual([
      "n:one>n:other shadowed",
    ]);
  });

  // French `many` is 1e6 and its multiples; the exact arms take 1e6, 2e6 and 1e9, and n = 3000000 still reaches `many`.
  it("reaches French many past the exact magnitudes", () => {
    const source =
      "{n, plural, =1000000 {a million} =2000000 {two million} =1000000000 {a billion} many {many} other {other}}";
    const entries = [{ source, translation: source }];

    expect(unreachable("fr", entries)).toEqual([]);
    expect(
      createIntl({ locale: "fr", catalog: shipped("fr", entries), timeZone: "UTC" }).t(source, { n: 3000000 })
    ).toBe("many");
  });

  // s = "a" selects the outer `a`, then the inner `other`: one value, both selectors.
  it("samples nested selects on one argument with one value", () => {
    const source = "{s, select, a {{s, select, b {B} other {inner other}}} other {outer other}}";
    const entries = [{ source, translation: "" }];

    expect(unreachable("en", entries)).toEqual(["s:a>s:b shadowed"]);
    expect(
      createIntl({ locale: "en", catalog: shipped("en", entries), timeZone: "UTC" }).t(source, { s: "a" })
    ).toBe("inner other");
  });

  // Unit under test: `compileCatalog`'s dry run on `{x0, number}` beside an `<x0>` tag: one name for a value and a tag
  // renderer, which no value satisfies. Oracle: the stated contract, a failed branch pass naming x0 as missing (the
  // dry run's sample for x0 is a renderer, which a number slot reads as missing). The catalog compile is the layer that
  // catches it, at the top level and with both uses in one arm of a select on another name.
  it.each(["{x0, number} <x0>a</x0>", "{s, select, a {{x0, number} <x0>b</x0>} other {O}}"])(
    "fails %s, a number and a tag on one name (branch pass)",
    (source) => {
      const reason: unknown = expect.stringMatching(/^Missing value for argument "x0" /u);

      expect(problems("en", [{ source, translation: "" }])).toMatchObject([
        { key: source, pass: "branch", reason },
      ]);
    }
  );

  // Unit under test: `compileCatalog`'s dry run, out of the compiler's contract: n is a select's text and a number, an
  // `ArgumentKindConflict` that `check` rejects. Its dry run selects `other` with text, which `{n, number}` now rejects
  // (#121): a dry-run sample that fails the slot check now fails the compile, where origin/main compiled it and a caller
  // passing that text got `NaN`. Oracle: the stated contract, the number slot's report on n (the sample is the
  // compiler's own).
  it("fails a select on an argument a number also reads, where its sample is text (branch pass)", () => {
    const source = "{n, select, 1 {one} other {{n, number}}}";

    const reason: unknown = expect.stringMatching(/^Value for "n" must be of type number /u);

    expect(problems("en", [{ source, translation: "" }])).toMatchObject([
      { key: source, pass: "branch", reason },
    ]);
  });

  // n = 5 is `other` in en, so it selects the outer `other` and then the inner `=5`.
  it("samples nested plurals on one argument with one value", () => {
    const source = "{n, plural, one {one} other {{n, plural, =5 {five} other {many}}}}";
    const entries = [{ source, translation: "" }];

    expect(unreachable("en", entries)).toEqual([]);
    expect(
      createIntl({ locale: "en", catalog: shipped("en", entries), timeZone: "UTC" }).t(source, { n: 5 })
    ).toBe("five");
  });

  // Unit under test: the dry run's samples, each kind of them keyed by an argument name. Oracle: ICU, where `__proto__` is
  // a name like any other; a sample assigned to it would set an object's prototype and leave the argument missing.
  it("samples an argument named __proto__", () => {
    const source = "{__proto__, number} {__proto__, plural, =5 {five} other {many}}";
    const entries = [{ source, translation: "" }];

    expect(unreachable("en", entries)).toEqual([]);
    expect(
      createIntl({ locale: "en", catalog: shipped("en", entries), timeZone: "UTC" }).t(source, {
        ["__proto__"]: 5,
      })
    ).toBe("5 five");
  });
});

// Unit under test: the codec through compileCatalog and the runtime. Oracle: next-intl's rendering of offset plurals
// and ordinals, which the IR must carry through JSON (icu-minify drops the offset).
describe("codec", () => {
  it("round-trips an offset plural, an ordinal, a date skeleton and a select", () => {
    const offset = "{n, plural, offset:1 =0 {nobody} one {you and # other} other {you and # others}}";
    const ordinal = "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}";
    const mixed = "{d, date, ::yyyyMMMd} {s, select, a {A} other {{s}}}";
    const catalog = shipped(
      "en",
      [offset, ordinal, mixed].map((source) => ({ source, translation: "" }))
    );
    const { t } = createIntl({ locale: "en", catalog, timeZone: "UTC" });

    expect([
      t(offset, { n: 3 }),
      t(ordinal, { n: 22 }),
      t(mixed, { d: new Date(Date.UTC(2026, 2, 5)), s: "x" }),
    ]).toEqual(["you and 2 others", "22nd", "Mar 5, 2026 x"]);
  });

  // Oracle: JSON writes `-0` as `0`, so a `::scale/-0` style cannot reach a browser as written, and the codec check
  // must fail its entry even when the `::scale/0` entry it shares a style key with was compiled first (the compiler
  // visits entries in key order, so "A" goes before "B" whatever order the file lists them in).
  it("fails a style JSON changes after an equal-keyed style already compiled", () => {
    const zero = "A {n, number, ::scale/0}";
    const negativeZero = "B {n, number, ::scale/-0}";
    const found = problems(
      "en",
      [negativeZero, zero].map((source) => ({ source, translation: "" }))
    );

    expect(found.map(({ key, pass }) => [key, pass])).toEqual([[negativeZero, "codec"]]);
  });
});

// Unit under test: the English-marker entries of a complete catalog (R2-2), after a JSON round trip. Oracle: Intl's
// en and fi number formats.
describe("a locale's complete catalog", () => {
  const source = "{n, number} orders";

  it("formats a missing Finnish translation in English", () => {
    const intl = createIntl({
      locale: "fi",
      catalog: shipped("fi", [{ source, translation: "" }]),
      timeZone: "UTC",
    });

    expect(intl.t(source, { n: 1234.5 })).toBe("1,234.5 orders");
  });

  it("formats a Finnish translation equal to the source in Finnish", () => {
    const intl = createIntl({
      locale: "fi",
      catalog: shipped("fi", [{ source, translation: source }]),
      timeZone: "UTC",
    });

    expect(intl.t(source, { n: 1234.5 })).toBe("1 234,5 orders");
  });
});

// Unit under test: wire keys. Oracle: a colliding pair found by search, pinned here.
describe("keys", () => {
  it("fails two messages that share a wire key", () => {
    expect(hashKey("Order 577786")).toBe(hashKey("Order 634976"));
    expect(
      problems("en", [
        { source: "Order 577786", translation: "" },
        { source: "Order 634976", translation: "" },
      ])
    ).toEqual([expect.objectContaining({ key: "Order 634976", pass: "collision" })]);
  });

  // A change detector on purpose: every compiled catalog is keyed by hashKey, so changing it must bump
  // SERIALIZER_VERSION in the same change (message.ts), and this pins the two together.
  it("pins the hash to the serializer version", () => {
    expect([SERIALIZER_VERSION, hashKey("Hello"), hashKey("verb\u0004Open")]).toEqual([
      "1",
      "hegfcxe",
      "1kde5ci",
    ]);
  });
});

// Unit under test: loadCatalog, the floor for Node scripts and tests. Oracle: Intl's nb and en number formats, and the
// file's absence as a value (no throw).
describe("loadCatalog", () => {
  const source = "{n, number} items";

  it("compiles a PO file for its basename's locale, or for en when asked, and reports a missing one as a value", () => {
    const dir = mkdtempSync(join(tmpdir(), "elmera-intl-load-"));
    try {
      const path = join(dir, "nb.po");
      writeFileSync(path, po("nb", [{ source, translation: "{n, number} varer" }]));
      const render = (locale: string, result: ReturnType<typeof loadCatalog>) =>
        result._tag === "Compiled"
          ? createIntl({ locale, catalog: result.catalog, timeZone: "UTC" }).t(source, { n: 1234.5 })
          : result.message;

      expect([render("nb", loadCatalog(path)), render("en", loadCatalog(path, "en"))]).toEqual([
        "1\u00A0234,5 varer",
        "1,234.5 items",
      ]);
      expect(loadCatalog(join(dir, "missing.po"))).toMatchObject({
        _tag: "CatalogCompileError",
        locale: "missing",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Oracle: Intl's de-CH and en number formats: a phrase the locale takes from `de` is formatted as its own are, in
  // de-CH, and one neither translates in English. A failure in the inherited file is a value that says which it is.
  it("takes what a locale leaves untranslated from the PO it inherits, formatted in the locale", () => {
    const dir = mkdtempSync(join(tmpdir(), "elmera-intl-load-"));
    try {
      const inherits = join(dir, "de.po");
      const path = join(dir, "de-CH.po");
      const due = "{n, number} due";
      const paid = "{n, number} paid";
      const open = "{n, number} open";
      const write = (file: string, translations: readonly [string, string, string]) => {
        writeFileSync(
          file,
          po(
            "de",
            [due, paid, open].map((message, index) => ({
              source: message,
              translation: translations[index] ?? "",
            }))
          )
        );
      };
      write(inherits, ["{n, number} fällig", "{n, number} bezahlt", ""]);
      write(path, ["", "{n, number} beglichen", ""]);
      const compiled = loadCatalog(path, "de-CH", { inherits });
      const swiss = new Intl.NumberFormat("de-CH").format(1234.5);
      const render = (catalog: Catalog) => {
        const { t } = createIntl({ locale: "de-CH", catalog, timeZone: "UTC" });

        return [t(due, { n: 1234.5 }), t(paid, { n: 1234.5 }), t(open, { n: 1234.5 })];
      };

      expect(compiled._tag === "Compiled" ? render(compiled.catalog) : compiled.message).toEqual([
        `${swiss} fällig`,
        `${swiss} beglichen`,
        "1,234.5 open",
      ]);

      write(inherits, ["{n, number fällig", "", ""]);
      expect(loadCatalog(path, "de-CH", { inherits })).toMatchObject({
        _tag: "CatalogCompileError",
        problems: [
          {
            key: due,
            reason: "EXPECT_ARGUMENT_CLOSING_BRACE (in the translation it inherits)",
            english: false,
          },
        ],
      });
      rmSync(inherits);
      const missing = loadCatalog(path, "de-CH", { inherits });

      expect(missing._tag === "Compiled" ? missing._tag : missing.message).toMatch(
        /^elmera-intl: the de-CH catalog does not compile \(1 problem\):\n {2}\[po\] "": the PO it inherits from: ENOENT/u
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Oracle: the contract by hand (#146): bytes that are not UTF-8 (a Windows-1252 `é`, an isolated 0xE9) are refused,
  // naming the file, where a lenient decoding would compile U+FFFD in the byte's place; a correctly encoded U+FFFD
  // (EF BF BD) is UTF-8 like any other character, and renders as it is.
  it("refuses a PO file that is not UTF-8, and compiles a U+FFFD encoded as UTF-8", () => {
    const dir = mkdtempSync(join(tmpdir(), "elmera-intl-load-"));
    try {
      const path = join(dir, "nb.po");
      const write = (translation: string, encoding: "latin1" | "utf8") => {
        writeFileSync(path, Buffer.from(po("nb", [{ source: "Hello", translation }]), encoding));
      };
      write("Caf\u00E9", "latin1");
      const refused = loadCatalog(path);
      write("Caf\uFFFD", "utf8");
      const compiled = loadCatalog(path);

      expect(refused).toMatchObject({
        _tag: "CatalogCompileError",
        problems: [{ key: "", pass: "po", reason: `${path} cannot be read: not UTF-8 text` }],
      });
      expect(
        compiled._tag === "Compiled"
          ? createIntl({ locale: "nb", catalog: compiled.catalog, timeZone: "UTC" }).t("Hello")
          : compiled.message
      ).toBe("Caf\uFFFD");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Unit under test: compileCatalog on a catalog whose first entry after the header has a context holding U+0004 and an
// empty msgid and msgstr. Oracle: the catalog key, `keyOf`, which joins a context and its source with U+0004, so that
// context could name another message; a header has no context (GNU msgcat), so the entry is read, and refused.
it("refuses U+0004 in the context of a first entry with an empty msgid", () => {
  const text = `${po("nb", [])}\nmsgctxt "verb\u0004Open"\nmsgid ""\nmsgstr ""\n\nmsgctxt "verb"\nmsgid "Open"\nmsgstr "Åpne"\n`;
  const compiled = compileCatalog(text, "nb");

  expect(compiled._tag === "Compiled" ? compiled.catalog : compiled.problems).toEqual([
    {
      key: "",
      pass: "po",
      reason:
        'msgctxt "verb\\u0004Open" holds U+0004, which separates a context from its source in the catalog key, so it could name another message; remove the character',
      english: false,
    },
  ]);
});

// Unit under test: `compileCatalog` on locale validation, exact plural bounds, and large plural offsets. Oracle:
// `IntlMessageFormat.resolveLocale` rejects `en-x-true` for literals as well as structured messages, rejects exact
// plural keys beyond `Number.MAX_SAFE_INTEGER`, and for Arabic `offset: 2^53 - 1` with `=9007199254740989` shadowing
// `-2`, `candidate = offset + 2` rounds to `2^53` so `candidate - offset === 1` (leaving Arabic `n:two` unreached
// with reason `not-sampled` rather than failing `[probe]`), while English `one` is reached at `2^53`.
it("matches IntlMessageFormat on locale resolution, unsafe exact plurals, and large plural offsets", () => {
  const invalidLocale = compileCatalog(
    po("en-x-true", [{ source: "Hello", translation: "Hei" }]),
    "en-x-true"
  );
  expect(invalidLocale._tag).toBe("CatalogCompileError");

  const unsafe = compileCatalog(
    po("en", [{ source: "{n, plural, =9007199254740992 {big} other {#}}", translation: "" }]),
    "en"
  );
  expect(unsafe._tag).toBe("CatalogCompileError");

  const arabicMsg = "{n, plural, offset:9007199254740991 =9007199254740989 {exact} two {#} other {other #}}";
  const unsteppableTwo = compileCatalog(po("ar", [{ source: arabicMsg, translation: arabicMsg }]), "ar");
  expect(unsteppableTwo._tag).toBe("Compiled");
  if (unsteppableTwo._tag === "Compiled") {
    expect(unsteppableTwo.unreachable.map((item) => [item.arm, item.reason])).toEqual([
      ["n:two", "not-sampled"],
    ]);
  }

  const reachableSource = "{n, plural, offset:9007199254740991 one {#} other {other #}}";
  const reachable = compileCatalog(po("en", [{ source: reachableSource, translation: "" }]), "en");
  expect(reachable._tag).toBe("Compiled");
  if (reachable._tag === "Compiled") {
    expect(reachable.unreachable).toEqual([]);
    const intl = createIntl({ locale: "en", catalog: reachable.catalog, timeZone: "UTC" });
    expect(intl.t(reachableSource, { n: 9_007_199_254_740_992 })).toBe("1");
  }
});
