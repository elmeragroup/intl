import * as Predicate from "effect/Predicate";
import { describe, expect, it } from "vitest";

import type { Catalog, CreateIntlOptions } from "@elmeragroup/intl/core";
import { createIntl } from "@elmeragroup/intl/core";

import { compiled, english } from "./catalogs";

// What a caller without React lays out (a PDF, a mail, a terminal): runs of text and their style.
type Span = {
  readonly text: string;
  readonly strong: boolean;
  readonly strike: boolean;
  readonly link: string | null;
};
type Parts = ReadonlyArray<string | Span>;

const PLAIN: Omit<Span, "text"> = { strong: false, strike: false, link: null };
const spans = (parts: Parts): ReadonlyArray<Span> =>
  parts.map((part) => (Predicate.isString(part) ? { text: part, ...PLAIN } : part));
const strong = (chunks: Parts) => spans(chunks).map((span) => ({ ...span, strong: true }));
const strike = (chunks: Parts) => spans(chunks).map((span) => ({ ...span, strike: true }));
const linkTo = (link: string) => (chunks: Parts) => spans(chunks).map((span) => ({ ...span, link }));

function reporting(locale: string, catalog: Catalog) {
  const reports: Array<readonly [string, string]> = [];
  const onError: CreateIntlOptions["onError"] = (error, key) => reports.push([error.message, key]);

  return { t: createIntl({ locale, catalog, timeZone: "UTC", onError }).t, reports };
}

// Unit under test: `t.rich` on a compiled catalog, outside React. Oracle: the spans each translation reads as, written
// out by hand.
describe("t.rich", () => {
  it("returns a translation's text and the renderers' values in its order, where it moves and nests the tags", () => {
    const catalog = compiled("nb", {
      "Hi <b>{name}</b>, <link>pay</link> the <s>old</s> bill.":
        "<link>Betal <s>den gamle</s></link> regningen, <b>kjære {name}</b>.",
    });
    const { t } = createIntl({ locale: "nb", catalog, timeZone: "UTC" });

    expect(
      spans(
        t.rich("Hi <b>{name}</b>, <link>pay</link> the <s>old</s> bill.", {
          name: "Kari",
          b: strong,
          s: strike,
          link: linkTo("/pay"),
        })
      )
    ).toEqual([
      { text: "Betal ", ...PLAIN, link: "/pay" },
      { text: "den gamle", ...PLAIN, strike: true, link: "/pay" },
      { text: " regningen, ", ...PLAIN },
      { text: "kjære Kari", ...PLAIN, strong: true },
      { text: ".", ...PLAIN },
    ]);
  });

  it("returns a list for a message without tags too, and none for a branch without text", () => {
    const catalog = compiled("nb", {
      Hello: "Hei",
      "{n, plural, =0 {} other {<b>#</b>}}": "{n, plural, =0 {} other {<b>#</b>}}",
    });
    const { t } = createIntl({ locale: "nb", catalog, timeZone: "UTC" });

    expect(t.rich("Hello")).toEqual(["Hei"]);
    expect(t.rich("{n, plural, =0 {} other {<b>#</b>}}", { n: 0, b: strong })).toEqual([]);
  });

  // As `t`: a caller bug is reported under the message's key, then thrown.
  it("reports a tag without a renderer, then throws", () => {
    const { t, reports } = reporting("en", english("Read <b>this</b>"));

    expect(() =>
      // @ts-expect-error a tag needs its renderer
      t.rich("Read <b>this</b>", {})
    ).toThrow('Missing value for argument "b"');
    expect(reports).toEqual([['Missing value for argument "b"', "Read <b>this</b>"]]);
  });

  it("returns the source, reported, for a message not extracted yet", () => {
    const { t, reports } = reporting("nb", compiled("nb", {}));

    expect(t.rich("Read <b>this</b>", { b: strong })).toEqual(["Read <b>this</b>"]);
    expect(reports).toEqual([
      ['not extracted yet: "Read <b>this</b>"; run `elmera-intl extract`', "Read <b>this</b>"],
    ]);
  });
});
