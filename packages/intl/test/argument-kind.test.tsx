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
// A 2026 Date whose own `valueOf` says "": Intl's ToNumber would read it as 0, the epoch.
const overriddenDate: unknown = Object.assign(new Date(Date.UTC(2026, 0, 15, 12)), { valueOf: () => "" });
// A Temporal date is neither a Date nor a timestamp (Node 26, which .node-version pins, has Temporal: an absent one fails
// the file's load, never skips it).
const plainDate: unknown = Temporal.PlainDate.from("2026-01-15");

// An instance that records each report as its message and key.
function recording() {
  const reports: Array<readonly [string, string]> = [];
  const intl = createIntl({
    locale: "nb",
    catalog,
    timeZone: OSLO,
    onError: (reported, key) => reports.push([reported.message, key]),
  });

  return { intl, reports };
}

// Unit under test: t.from on a value of another kind in a number or date slot. Oracle: the contract (a number slot
// takes a number, `NaN` included, a bigint or non-blank numeric text, a string or a String object; a date slot a Date
// of any realm or subclass or a timestamp), with each report's message and key written out. On origin/main each of
// these rendered a number or date nobody gave, unreported (null as 0 or the epoch, undefined as NaN or the current
// date, a boolean as 1, blank text as 0 or the epoch, other text and objects as NaN, a Date as its milliseconds), or
// threw an unnamed TypeError (a bigint date, a boxed bigint in a plural). A Temporal date rendered through Intl, and
// a tag renderer counted as missing, as it still does.
describe("a value of another kind in a number or date argument", () => {
  it.each([
    ["an undefined plural count", plural, { n: undefined }, takesNumber],
    ["a boxed bigint plural count", plural, { n: boxedBigint }, takesNumber],
    ["a null ordinal", ordinal, { n: null }, takesNumber],
    ["a null number", number, { n: null }, takesNumber],
    ["an undefined number", number, { n: undefined }, takesNumber],
    ["a boolean number", number, { n: true }, takesNumber],
    ["an empty number", number, { n: "" }, takesNumber],
    ["a blank number", number, { n: " " }, takesNumber],
    ["a number that is text", number, { n: "abc" }, takesNumber],
    ["a Date as a number", number, { n: new Date(0) }, takesNumber],
    ["an array holding a number", number, { n: [5] }, takesNumber],
    ["an object whose text is a number", number, { n: { toString: () => "5" } }, takesNumber],
    ["a boxed number", number, { n: boxedNumber }, takesNumber],
    ["a null date", date, { n: null }, takesDate],
    ["a numeric text date", date, { n: "3" }, takesDate],
    ["a bigint date", date, { n: 12n }, takesDate],
    ["an undefined date", date, { n: undefined }, takesDate],
    ["a Temporal.PlainDate date", date, { n: plainDate }, takesDate],
    ["a null time", time, { n: null }, takesDate],
    ["an undefined time", time, { n: undefined }, takesDate],
    ["a null number in the branch shown", branch, { state: "done", n: null }, takesNumber],
    ["a function plural count", plural, { n: renderer }, missing],
    ["a function number", number, { n: renderer }, missing],
    ["a function date", date, { n: renderer }, missing],
  ] as const)("reports %s, then throws it", (_label, source, values, error) => {
    const { intl, reports } = recording();
    const untyped: Descriptor = msg(source);
    // @ts-expect-error none of these is a message value of its slot's kind; an untyped caller passes them anyway
    expect(() => intl.t.from(untyped, values)).toThrow(error);
    expect(reports).toEqual([[error, source]]);
  });

  it("throws the very error it reported, naming the argument", () => {
    const received: Array<Error> = [];
    const intl = createIntl({
      locale: "nb",
      catalog,
      timeZone: OSLO,
      onError: (reported) => received.push(reported),
    });
    const untyped: Descriptor = msg(plural);
    let thrown: unknown;

    try {
      // @ts-expect-error null is no message value; an untyped caller passes it
      intl.t.from(untyped, { n: null });
    } catch (error) {
      thrown = error;
    }

    expect(received).toHaveLength(1);
    expect(thrown).toBe(received[0]);
    expect(thrown).toMatchObject({
      _tag: "InvalidValueTypeError",
      code: "INVALID_VALUE",
      argument: "n",
      received: "null",
      message: takesNumber,
    });
  });

  // Unit under test: the reported error's `received`, for one rejected value per slot. Oracle: #121's decision, the
  // value's kind and never the value: `null`, `Date`, else its `typeof`, written out per row.
  it.each([
    ["number", number, { n: "abc" }, "string"],
    ["selectordinal", ordinal, { n: true }, "boolean"],
    ["date", date, { n: undefined }, "undefined"],
    ["time", time, { n: {} }, "object"],
    ["Temporal date", date, { n: plainDate }, "object"],
    ["tag", tagged, { b: "bold" }, "string"],
  ] as const)("names what a %s slot got by its kind", (_slot, source, values, received) => {
    const reported: Array<Error> = [];
    const intl = createIntl({
      locale: "nb",
      catalog,
      timeZone: OSLO,
      onError: (error) => reported.push(error),
    });
    const untyped: Descriptor = msg(source);
    // @ts-expect-error none of these is a message value of its slot's kind; an untyped caller passes them anyway
    expect(() => intl.t.from(untyped, values)).toThrow();
    expect(reported).toMatchObject([{ _tag: "InvalidValueTypeError", received }]);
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
