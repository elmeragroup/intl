// What a number, plural, selectordinal, date or time argument takes from a caller the types did not check (a cast or
// `any`), and what happens to a value of another kind (#121): it is reported, then `t` throws it and `<T>` renders its
// children, where Intl would render a number or date nobody gave.

import { runInNewContext } from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Descriptor } from "@elmeragroup/intl/core";
import { createIntl, msg } from "@elmeragroup/intl/core";
import { IntlProvider, Plural, T } from "@elmeragroup/intl/react";

import { compiled } from "./catalogs";

const OSLO = "Europe/Oslo";

const plural = "Got {n, plural, one {# x} other {# xs}}";
const ordinal = "Got {n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}";
const number = "Got {n, number}";
const scaled = "Got {n, number, ::scale/2}";
const date = "On {n, date}";
const time = "At {n, time}";
const branch = "{state, select, pending {Pending} other {Got {n, number}}}";
const tagged = "Read <b>this</b>";

// Each source with its nb translation, compiled as an app's catalog is.
const catalog = compiled("nb", {
  [plural]: "Fikk {n, plural, one {# x} other {# xer}}",
  [ordinal]: "Fikk {n, selectordinal, other {#.}}",
  [number]: "Fikk {n, number}",
  [scaled]: "Fikk {n, number, ::scale/2}",
  [date]: "Den {n, date}",
  [time]: "Kl {n, time}",
  [branch]: "{state, select, pending {Venter} other {Fikk {n, number}}}",
  [tagged]: "Les <b>dette</b>",
});

const takesNumber = 'Value for "n" must be of type number';
const takesDate = 'Value for "n" must be of type Date';
const takesRenderer = 'Value for "b" must be of type function';
const missing = 'Missing value for argument "n"';
// A tag renderer `t` never calls: in a value slot, as in a plain `{x}` and on origin/main, it is missing.
const renderer = () => "5";

// oxlint-disable-next-line unicorn/new-for-builtins -- the Number object is the untyped input under test
const boxedNumber: unknown = Object(5);
// oxlint-disable-next-line unicorn/new-for-builtins -- the BigInt object is the untyped input under test
const boxedBigint: unknown = Object(9_007_199_254_740_993n);
const foreignText: unknown = runInNewContext('new String("3")');
// A String object whose own conversions say other text than it holds: Intl's ToPrimitive would read "" (0) or "abc"
// (NaN), the slot reads "3".
// oxlint-disable-next-line unicorn/new-for-builtins -- the String object is the untyped input under test
const overriddenValueOf: unknown = Object.assign(Object("3"), { valueOf: () => "" });
// oxlint-disable-next-line unicorn/new-for-builtins -- the String object is the untyped input under test
const overriddenToPrimitive: unknown = Object.assign(Object("3"), { [Symbol.toPrimitive]: () => "abc" });

// A Date from another realm (node:vm's, a same-origin iframe's) fails `instanceof Date`, and a subclass may name itself
// through `Symbol.toStringTag`.
class Stamp extends Date {
  get [Symbol.toStringTag](): string {
    return "Stamp";
  }
}
const foreignDate: unknown = runInNewContext("new Date(0)");
// A Proxy around a Date passes `instanceof Date` but holds no Date slot, so it is no Date.
const proxiedDate = new Proxy(new Date(0), {});
// A 2026 Date whose own `valueOf` says "": Intl's ToNumber would read it as 0, the epoch.
const overriddenDate: unknown = Object.assign(new Date(Date.UTC(2026, 0, 15, 12)), { valueOf: () => "" });
// A Temporal date is neither a Date nor a timestamp (Node 26, which .node-version pins, has Temporal: an absent one fails
// the file's load, never skips it).
const plainDate: unknown = Temporal.PlainDate.from("2026-01-15");

// An instance that records each report with its key.
function recording() {
  const reports: Array<readonly [Error, string]> = [];
  const intl = createIntl({
    locale: "nb",
    catalog,
    timeZone: OSLO,
    onError: (reported, key) => reports.push([reported, key]),
  });

  return { intl, reports };
}

// Unit under test: t.from on a value of another kind in a number, date or tag slot. Oracle: the contract (a number
// slot takes a number, `NaN` included, a bigint or non-blank numeric text, a string or a String object; a date slot a
// Date of any realm or subclass or a timestamp; a tag slot a function), with each report's message, key and
// `received` (#121: the value's kind and never the value, `null`, `Date`, else its `typeof`) written out. On
// origin/main each value in a number or date slot rendered a number or date nobody gave, unreported (null as 0 or the
// epoch, undefined as NaN or the current date, a boolean as 1, blank text as 0 or the epoch, other text and objects as
// NaN, a Date as its milliseconds), or threw an unnamed TypeError (a bigint date, a boxed bigint in a plural). A
// Temporal date rendered through Intl.
describe("a value of another kind in a number, date or tag argument", () => {
  it.each([
    ["an undefined plural count", plural, { n: undefined }, takesNumber, "undefined"],
    ["a boxed bigint plural count", plural, { n: boxedBigint }, takesNumber, "object"],
    ["a null ordinal", ordinal, { n: null }, takesNumber, "null"],
    ["a null number", number, { n: null }, takesNumber, "null"],
    ["an undefined number", number, { n: undefined }, takesNumber, "undefined"],
    ["a boolean number", number, { n: true }, takesNumber, "boolean"],
    ["an empty number", number, { n: "" }, takesNumber, "string"],
    ["a blank number", number, { n: " " }, takesNumber, "string"],
    ["a number that is text", number, { n: "abc" }, takesNumber, "string"],
    ["another realm's Date as a number", number, { n: foreignDate }, takesNumber, "Date"],
    ["a Proxy around a Date as a number", number, { n: proxiedDate }, takesNumber, "object"],
    ["an array holding a number", number, { n: [5] }, takesNumber, "object"],
    ["an object whose text is a number", number, { n: { toString: () => "5" } }, takesNumber, "object"],
    ["a boxed number", number, { n: boxedNumber }, takesNumber, "object"],
    ["a null date", date, { n: null }, takesDate, "null"],
    ["a numeric text date", date, { n: "3" }, takesDate, "string"],
    ["a bigint date", date, { n: 12n }, takesDate, "bigint"],
    ["an undefined date", date, { n: undefined }, takesDate, "undefined"],
    ["a Temporal.PlainDate date", date, { n: plainDate }, takesDate, "object"],
    ["a null time", time, { n: null }, takesDate, "null"],
    ["an undefined time", time, { n: undefined }, takesDate, "undefined"],
    ["a null number in the branch shown", branch, { state: "done", n: null }, takesNumber, "null"],
    ["text for a tag", tagged, { b: "bold" }, takesRenderer, "string"],
  ] as const)("reports %s by its kind, then throws it", (_label, source, values, message, received) => {
    const { intl, reports } = recording();
    const untyped: Descriptor = msg(source);
    // @ts-expect-error none of these is a message value of its slot's kind; an untyped caller passes them anyway
    expect(() => intl.t.from(untyped, values)).toThrow(message);
    expect(reports).toMatchObject([[{ _tag: "InvalidValueTypeError", message, received }, source]]);
  });

  it.each([
    ["plural count", plural],
    ["number", number],
    ["date", date],
  ] as const)("reports a function %s as missing, then throws it", (_label, source) => {
    const { intl, reports } = recording();
    const untyped: Descriptor = msg(source);
    // @ts-expect-error a function is no message value; an untyped caller passes one anyway
    expect(() => intl.t.from(untyped, { n: renderer })).toThrow(missing);
    expect(reports).toMatchObject([[{ _tag: "MissingValueError", message: missing }, source]]);
  });

  // A revoked Proxy throws on every trap, `instanceof`'s prototype read included: the report names its kind all the
  // same, where a TypeError of the engine's own would replace it.
  it("throws the very error it reported, naming the argument, for a revoked Proxy", () => {
    const { intl, reports } = recording();
    const untyped: Descriptor = msg(number);
    const { proxy, revoke } = Proxy.revocable(new Date(0), {});
    revoke();
    let thrown: unknown;

    try {
      intl.t.from(untyped, { n: proxy });
    } catch (error) {
      thrown = error;
    }

    expect(reports).toHaveLength(1);
    expect(thrown).toBe(reports[0]?.[0]);
    expect(thrown).toMatchObject({
      _tag: "InvalidValueTypeError",
      code: "INVALID_VALUE",
      argument: "n",
      received: "object",
      message: takesNumber,
    });
  });

  // Text mode reads a tag's value once: a getter that answers otherwise on a second read cannot change the report.
  it("reads a tag's value once in text mode", () => {
    const { intl, reports } = recording();
    const untyped: Descriptor = msg(tagged);
    let reads = 0;
    const values = {
      get b() {
        reads += 1;

        return reads === 1 ? "bold" : renderer;
      },
    };

    // @ts-expect-error text is no tag renderer; an untyped caller passes it
    expect(() => intl.t.from(untyped, values)).toThrow(takesRenderer);
    expect([reads, reports]).toMatchObject([
      1,
      [[{ _tag: "InvalidValueTypeError", received: "string" }, tagged]],
    ]);
  });
});

// Unit under test: t.from on each value a number or date slot takes. Oracle: the hand-written nb rendering (nb groups
// with U+00A0 and writes dates d.M.yyyy; Oslo is UTC+1 in January), unreported. A NaN (typed: `0 / 0`) is the caller's
// own number, numeric text the caller's number, a timestamp or a Date the caller's instant (whatever its own `valueOf`
// says), and a value only an unshown branch reads is never read. A bigint is evaluator-differential.test.ts's, against
// IntlMessageFormat.
describe("a value of its kind in a number or date argument", () => {
  it.each([
    ["a NaN plural count", plural, { n: Number.NaN }, "Fikk NaN xer"],
    ["a NaN ordinal", ordinal, { n: Number.NaN }, "Fikk NaN."],
    ["a NaN number", number, { n: Number.NaN }, "Fikk NaN"],
    ["a numeric text plural count", plural, { n: "3" }, "Fikk 3 xer"],
    ["a numeric text number", number, { n: " 1234.5 " }, "Fikk 1\u00A0234,5"],
    ["a numeric text under a scale", scaled, { n: " 3 " }, "Fikk 6"],
    ["another realm's String object number", number, { n: foreignText }, "Fikk 3"],
    ["a String object whose valueOf says other text", number, { n: overriddenValueOf }, "Fikk 3"],
    ["a String object whose toPrimitive says other text", number, { n: overriddenToPrimitive }, "Fikk 3"],
    ["a timestamp date", date, { n: 0 }, "Den 1.1.1970"],
    ["another realm's Date in a date", date, { n: foreignDate }, "Den 1.1.1970"],
    ["another realm's Date in a time", time, { n: foreignDate }, "Kl 01:00:00"],
    ["a Date subclass naming itself in a date", date, { n: new Stamp(0) }, "Den 1.1.1970"],
    ["a Date whose valueOf says other text", date, { n: overriddenDate }, "Den 15.1.2026"],
    ["a null number only the unshown branch reads", branch, { state: "pending", n: null }, "Venter"],
  ] as const)("renders %s as given, unreported", (_label, source, values, expected) => {
    const { intl, reports } = recording();
    const untyped: Descriptor = msg(source);
    // @ts-expect-error numeric text, a String object, another realm's Date and a null are no message values of their kind
    expect([intl.t.from(untyped, values), reports]).toEqual([expected, []]);
  });
});

// Unit under test: <T> on a <Plural> whose count is no number. Oracle: #124's ending, written out: one report under the
// message's key, then the children as written, where a <Plural> whose count is no number renders nothing. On
// origin/main it rendered `Fikk NaN xer`, unreported.
describe("<T> with a <Plural> count of another kind", () => {
  it("reports it, then renders its children", () => {
    const reports: Array<readonly [string, string]> = [];
    const html = renderToStaticMarkup(
      <IntlProvider
        locale="nb"
        catalog={catalog}
        timeZone={OSLO}
        onError={(reported, key) => reports.push([reported.message, key])}>
        <T>
          Got <Plural n="abc" one="# x" other="# xs" />
        </T>
      </IntlProvider>
    );

    expect([html, reports]).toEqual(["Got ", [[takesNumber, plural]]]);
  });
});
