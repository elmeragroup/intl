import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import * as HtmlServer from "effect/ui/html/HtmlServer";
import * as MessageLog from "effect/ui/MessageLog";
import * as Locator from "effect/ui/testing/Locator";
import * as Scene from "effect/ui/testing/Scene";
import * as Story from "effect/ui/testing/Story";
import * as TestHost from "effect/ui/testing/TestHost";
import * as UiSchema from "effect/ui/UiSchema";
import { IntlMessageFormat } from "intl-messageformat";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { Formats, IntlConfig } from "@elmeragroup/intl/core";
import { IntlConfigSchema, IntlKey, IntlProvider, intlOf } from "@elmeragroup/intl/ui";

import { compiled } from "./catalogs";

// The TanStack Start example's named styles (apps/start-example/src/intl/formats.ts), copied: this package must not
// depend on an app. Its `short` overrides a built-in style, and `price` is a style of its own.
const START_FORMATS = {
  dateTime: {
    short: { year: "numeric", month: "long", day: "numeric" },
    hourMinute: { hour: "numeric", minute: "numeric" },
  },
  number: {
    price: { style: "currency", currency: "NOK", currencyDisplay: "narrowSymbol" },
    change: { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" },
    spot: { maximumFractionDigits: 1 },
  },
} satisfies Formats;

function throwOnRead(): never {
  throw new Error("read an unread key");
}

const HELLO = "Hello";
const DUE = "Due {due, date, short}";
const CLICKS = "Clicked {count, plural, one {# time} other {# times}}";
const NB = {
  [HELLO]: "Hei",
  [DUE]: "Forfaller {due, date, short}",
  [CLICKS]: "Klikket {count, plural, one {# gang} other {# ganger}}",
};
const CATALOG = compiled("nb", NB, START_FORMATS);
// A date near midnight: 23:30 UTC on 20 March is 00:30 on the 21st in Oslo (UTC+1 until 29 March) and 16:30 on the
// 20th on this host (America/Los_Angeles, vitest.config.ts), so the configured zone decides the day.
const DUE_AT = new Date(Date.UTC(2026, 2, 20, 23, 30));

const WITH_FORMATS: IntlConfig = {
  locale: "nb",
  timeZone: "Europe/Oslo",
  catalog: CATALOG,
  formats: START_FORMATS,
};
const WITHOUT_FORMATS: IntlConfig = { locale: "nb", timeZone: "Europe/Oslo", catalog: CATALOG };
// A config whose `formats` and catalog each hold a getter that throws when read, under a key the runtime never reads.
const GETTER_CONFIG: IntlConfig = {
  ...WITH_FORMATS,
  // On the catalog and inside its message table, as on `formats`: a guard that walks either one runs it.
  catalog: Object.defineProperty(
    {
      ...CATALOG,
      m: Object.defineProperty({ ...CATALOG.m }, "unread", { enumerable: true, get: throwOnRead }),
    },
    "unread",
    { enumerable: true, get: throwOnRead }
  ),
  formats: Object.defineProperty({ ...START_FORMATS }, "unread", { enumerable: true, get: throwOnRead }),
};
const CASES = [
  ["with the start example's formats", WITH_FORMATS],
  ["without formats", WITHOUT_FORMATS],
] as const;

// The decoded side's guard, as `Schema.is` runs it: a value of unknown shape becomes a config only through it, so the
// tests reach configs `IntlConfig` does not type (a `null` or `undefined` formats, an `onError`) without a cast.
const isConfig = Schema.is(IntlConfigSchema);
const asConfig = Schema.decodeUnknownSync(Schema.toType(IntlConfigSchema));
const json = Schema.toCodecJson(IntlConfigSchema);

// A translation the catalog was compiled with, formatted by IntlMessageFormat in the configured zone, with the
// config's styles, if any, merged over its built-in ones.
const oracle = (
  message: string,
  values: Readonly<Record<string, Date | number>>,
  formats: Formats | undefined
): string =>
  String(
    new IntlMessageFormat(
      message,
      "nb",
      { date: formats?.dateTime, time: formats?.dateTime, number: formats?.number },
      {
        formatters: {
          getNumberFormat: (locales, options) => new Intl.NumberFormat(locales, options),
          getDateTimeFormat: (locales, options) =>
            new Intl.DateTimeFormat(locales, { ...options, timeZone: options?.timeZone ?? "Europe/Oslo" }),
          getPluralRules: (locales, options) => new Intl.PluralRules(locales, options),
        },
      }
    ).format(values)
  );

// Unit under test: IntlConfigSchema, the config's codec across the wire. Oracle: the plan's wire, `{ locale, timeZone }`
// only, stated per case: the catalog and formats are app code each side loads, so neither may reach the wire, and a
// decoded config holds the compiler's empty catalog and no formats until the client attaches its own.
describe("IntlConfigSchema", () => {
  it.each(CASES)("encodes a config %s to its locale and zone only", (_label, config) => {
    expect(Schema.encodeUnknownSync(json)(config)).toStrictEqual({ locale: "nb", timeZone: "Europe/Oslo" });
  });

  it("decodes the wire to the empty catalog and no formats", () => {
    const decoded = Schema.decodeSync(json)({ locale: "sv", timeZone: "UTC" });

    expect(decoded).toStrictEqual({ locale: "sv", timeZone: "UTC", catalog: compiled("sv", {}) });
    expect(Object.hasOwn(decoded, "formats")).toBe(false);
  });

  // The empty catalog is one object every decoded config shares: a write to one config's would reach the next.
  it("decodes to a frozen empty catalog, so a write to one decoded config's reaches no other", () => {
    const decoded = Schema.decodeSync(json)({ locale: "sv", timeZone: "UTC" });

    expect(() => Object.assign(decoded.catalog, { v: 0 })).toThrow(TypeError);
    expect(() => Object.assign(decoded.catalog.m, { written: {} })).toThrow(TypeError);

    const next = Schema.decodeSync(json)({ locale: "fi", timeZone: "UTC" });

    expect(next.catalog).toStrictEqual(compiled("fi", {}));
    expect(intlOf(next).t(HELLO)).toBe("Hello");
  });

  // Values from outside, as a client's SSR state reaches it.
  const badWires: ReadonlyArray<readonly [string, unknown]> = [
    ["no time zone", { locale: "sv" }],
    ["no locale", { timeZone: "UTC" }],
    ["a numeric locale", { locale: 1, timeZone: "UTC" }],
  ];

  it.each(badWires)("rejects a wire with %s", (_label, wire) => {
    expect(Exit.isFailure(Schema.decodeUnknownExit(json)(wire))).toBe(true);
  });

  it.each([
    ["a numeric formats", { ...WITHOUT_FORMATS, formats: 123 }],
    ["a null formats", { ...WITHOUT_FORMATS, formats: null }],
    ["an array formats", { ...WITHOUT_FORMATS, formats: [] }],
    ["a numeric catalog", { ...WITHOUT_FORMATS, catalog: 1 }],
    ["a null catalog", { ...WITHOUT_FORMATS, catalog: null }],
    ["an array catalog", { ...WITHOUT_FORMATS, catalog: [] }],
    ["a catalog whose message table is null", { ...WITHOUT_FORMATS, catalog: { ...CATALOG, m: null } }],
    ["a catalog whose message table is an array", { ...WITHOUT_FORMATS, catalog: { ...CATALOG, m: [] } }],
    ["a catalog without a version", { ...WITHOUT_FORMATS, catalog: { m: {} } }],
    ["a catalog with a text version", { ...WITHOUT_FORMATS, catalog: { ...CATALOG, v: "2" } }],
    ["no catalog", { locale: "nb", timeZone: "Europe/Oslo" }],
    ["a numeric locale", { ...WITHOUT_FORMATS, locale: 1 }],
    ["a numeric time zone", { ...WITHOUT_FORMATS, timeZone: 1 }],
  ])("is false for a config with %s", (_label, value) => {
    expect(isConfig(value)).toBe(false);
  });

  it.each([
    ["formats", WITH_FORMATS],
    ["no formats", WITHOUT_FORMATS],
    ["undefined formats", { ...WITHOUT_FORMATS, formats: undefined }],
  ])("is true for a config with %s", (_label, value) => {
    expect(isConfig(value)).toBe(true);
  });

  // The guard reads only the fields it checks: a key of `formats` or the catalog the runtime never reads stays unread.
  it("is true for a config whose formats and catalog hold a throwing getter it does not read", () => {
    expect(isConfig(GETTER_CONFIG)).toBe(true);
  });

  it.each(CASES)("refuses to encode a null catalog %s", (_label, config) => {
    expect(Exit.isFailure(Schema.encodeUnknownExit(json)({ ...config, catalog: null }))).toBe(true);
  });
});

// The app root as the README's recommended setup writes it: the config in its props, the provider around its view.
const Root = Html.component({
  name: "Root",
  props: Schema.Struct({ intl: IntlConfigSchema }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.p(intlOf(h.props.intl).t(HELLO)),
});

// Unit under test: IntlConfigSchema as an app root's props schema in server rendering with `includeProps`. Oracle: the
// wire stated above, which the SSR state's `~props` must hold as is, and the translation the catalog was compiled with.
describe("server rendering", () => {
  it.each(CASES)("keeps only the locale and zone in ~props for a config %s", async (_label, config) => {
    const page = await Effect.runPromise(
      HtmlServer.renderToHtml(Root, { intl: config }, { includeProps: true })
    );
    const state: unknown = JSON.parse(HtmlServer.serializeState(page.state));

    expect(page.html).toContain("Hei");
    expect(state).toMatchObject({ "~props": { intl: { locale: "nb", timeZone: "Europe/Oslo" } } });
    expect(JSON.stringify(state)).not.toMatch(/catalog|formats|NOK/u);
  });
});

// The SSR state keeps `~props` for a config whose objects hold a getter the guard must not read.
describe("server rendering of a config with unread getters", () => {
  it("keeps ~props", async () => {
    const page = await Effect.runPromise(
      HtmlServer.renderToHtml(Root, { intl: GETTER_CONFIG }, { includeProps: true })
    );
    const state: unknown = JSON.parse(HtmlServer.serializeState(page.state));

    expect(state).toMatchObject({ "~props": { intl: { locale: "nb", timeZone: "Europe/Oslo" } } });
  });
});

// Unit under test: intlOf's cache. Oracle: the identity contract the plan states: one instance per config object, one
// per catalog, formats object, locale and zone for a config rebuilt from the same parts, absent, undefined and null
// formats alike, and an instance built from the config's four fields only.
describe("intlOf", () => {
  it("returns one instance for one config and for one rebuilt from the same parts", () => {
    const firstIntl = intlOf(WITH_FORMATS);

    expect(intlOf(WITH_FORMATS)).toBe(firstIntl);
    expect(intlOf({ ...WITH_FORMATS })).toBe(firstIntl);
    expect(intlOf({ locale: "nb", timeZone: "Europe/Oslo", catalog: CATALOG, formats: START_FORMATS })).toBe(
      firstIntl
    );
  });

  // Oracle: intlOf's TSDoc bound, 16 locale and zone pairs per catalog and `formats` object, the oldest dropped first.
  // A catalog of its own, so no other test's pairs count toward it.
  it("keeps 16 locale and zone pairs per catalog, then drops the oldest but not a config object's own", () => {
    const parts = { ...WITHOUT_FORMATS, catalog: compiled("nb", NB, START_FORMATS) };
    const oldest: IntlConfig = { ...parts, timeZone: "Asia/Tokyo" };
    const oldestIntl = intlOf(oldest);
    const other = (index: number): IntlConfig => ({ ...parts, locale: `nb-x-${String(index)}` });

    for (let index = 1; index <= 15; index += 1) {
      intlOf(other(index));
    }

    expect(intlOf({ ...oldest })).toBe(oldestIntl);

    intlOf(other(16));

    expect(intlOf({ ...oldest })).not.toBe(oldestIntl);
    expect(intlOf(oldest)).toBe(oldestIntl);
  });

  // A JavaScript caller may pass `formats: null`, which no type allows: the intersection's `never` field is its stand-in.
  it("shares one instance across null, absent and undefined formats, from a cold null, and another for empty ones", () => {
    const parts = { ...WITHOUT_FORMATS, timeZone: "Asia/Dubai" };
    const nullIntl = intlOf(Object.assign({ ...parts }, { formats: null }));
    const emptyIntl = intlOf({ ...parts, formats: {} });

    expect(nullIntl.formats).toBeUndefined();
    expect(intlOf({ ...parts })).toBe(nullIntl);
    expect(intlOf(Object.assign({ ...parts }, { formats: undefined }))).toBe(nullIntl);
    expect(emptyIntl).not.toBe(nullIntl);
    expect(emptyIntl.formats).toEqual({});
  });

  // Oracle: Intl.NumberFormat in nb, and the catalog's translation, for the second config sharing the instance.
  it("freezes a shared instance, its t and its format, so no config changes another's", () => {
    const parts = { ...WITHOUT_FORMATS, timeZone: "Europe/Helsinki" };
    const sharedIntl = intlOf({ ...parts });

    expect(() => Object.assign(sharedIntl.format, { number: () => "changed" })).toThrow(TypeError);
    expect(() => Object.assign(sharedIntl.t, { from: () => "changed" })).toThrow(TypeError);
    expect(() => Object.assign(sharedIntl, { locale: "en" })).toThrow(TypeError);

    const otherIntl = intlOf({ ...parts });
    expect(otherIntl.format.number(1234.5)).toBe(new Intl.NumberFormat("nb").format(1234.5));
    expect(otherIntl.t(HELLO)).toBe("Hei");
    expect(otherIntl.locale).toBe("nb");
  });

  it("builds another instance for another catalog, locale or zone", () => {
    const firstIntl = intlOf(WITHOUT_FORMATS);

    expect(intlOf({ ...WITHOUT_FORMATS, catalog: compiled("nb", NB, START_FORMATS) })).not.toBe(firstIntl);
    expect(intlOf({ ...WITHOUT_FORMATS, locale: "nn" })).not.toBe(firstIntl);
    expect(intlOf({ ...WITHOUT_FORMATS, timeZone: "UTC" })).not.toBe(firstIntl);
  });

  it("never reports to an onError the config it was first built from carried", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => {
      consoleError.mockRestore();
    });
    const handled: Array<string> = [];
    const base = { locale: "nb", timeZone: "America/New_York", catalog: CATALOG };
    const withHandler = asConfig({ ...base, onError: (_error: Error, key: string) => handled.push(key) });

    intlOf(withHandler);
    intlOf({ ...base }).format.number(1, "no-such-style");

    expect(handled).toEqual([]);
    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  it("formats with the config's styles and zone", () => {
    const expected = oracle(NB[DUE], { due: DUE_AT }, START_FORMATS);

    expect(intlOf(WITH_FORMATS).t(DUE, { due: DUE_AT })).toBe(expected);
    expect(expected).toContain("21.");
  });
});

// A reader as the README writes it: `IntlKey` in its reads, `intlOf` where it renders. Its message makes an `update`
// that reads the shared config, so the log holds a reader's Update frame with the shared values it read.
const Click = UiSchema.TaggedEnum({ Click: {} });
const Reader = Component.define({
  name: "Reader",
  model: Schema.Finite,
  message: Click,
  reads: { intl: IntlKey },
}).make({
  init: () => 0,
  // Locale-aware logic, as D5 allows: a step that depends on the shared config's locale, so a replay that did not get
  // the recorded config back would end elsewhere.
  update: ($) => $.model + ($.reads.intl.locale === "nb" ? 1 : 10),
  view: (h, count) => {
    const { t } = intlOf(h.reads.intl);

    return h.el("div", [
      h.el("p", t(DUE, { due: DUE_AT })),
      h.el("button").on("click", Click.Click()).children(t(CLICKS, { count })),
    ]);
  },
});
const App = Component.define({
  name: "App",
  props: Schema.Struct({ intl: IntlConfigSchema }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => IntlProvider(h, { props: h.props.intl, view: () => Reader(h, { key: "r" }) }),
});

const provideHost = <A, E>(effect: Effect.Effect<A, E, TestHost.TestHost | Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestHost.layer())));

// Unit under test: IntlKey, IntlProvider and intlOf in effect/ui's test hosts. Oracle: the catalog's translations,
// formatted by IntlMessageFormat in the configured zone (a scene's `.shared` value and a provider's props reach the
// reader as the config), and the wire stated above, which the encoded log must hold in place of the config.
describe("in effect/ui", () => {
  it.each(CASES)(
    "renders a scene's reader translated from .shared(IntlKey, config) %s",
    async (_label, config) => {
      const text = await provideHost(
        Effect.gen(function* () {
          const scene = yield* Scene.make(Reader, {});

          return Locator.textOf(scene.shared(IntlKey, config).root);
        })
      );

      expect(text).toBe(
        `${oracle(NB[DUE], { due: DUE_AT }, config.formats)}${oracle(NB[CLICKS], { count: 0 }, config.formats)}`
      );
    }
  );

  it.each(CASES)(
    "renders a provider's reader translated %s, and logs and replays it without the catalog or formats",
    async (_label, config) => {
      const { text, log } = await provideHost(
        Effect.gen(function* () {
          const root = yield* TestHost.mount(App, { intl: config });
          yield* TestHost.settle;
          Locator.fire(root.get(Locator.tag("button")), "click");
          yield* TestHost.settle;

          return { text: root.text(), log: root.log() };
        })
      );
      const encoder = MessageLog.makeEncoder();
      const wire = log.map((entry) => encoder.encode(entry));
      const frame = (tag: string, component: string) =>
        wire.find((entry) => entry._tag === tag && "component" in entry && entry.component === component);

      expect(text).toBe(
        `${oracle(NB[DUE], { due: DUE_AT }, config.formats)}${oracle(NB[CLICKS], { count: 1 }, config.formats)}`
      );
      expect(frame("Mounted", "elmera-intl/Intl")).toMatchObject({
        props: { locale: "nb", timeZone: "Europe/Oslo" },
      });
      expect(frame("Update", "Reader")).toMatchObject({
        shared: { intl: { locale: "nb", timeZone: "Europe/Oslo" } },
      });
      expect(JSON.stringify(wire)).not.toMatch(/catalog|formats|NOK/u);
      expect(Story.fromLog(Reader, wire)).toMatchObject({ divergence: undefined, model: 1 });
      // Control: the replay reads the recorded config. The same log with another locale recorded diverges.
      const relocated = wire.map((entry) =>
        entry._tag === "Update"
          ? { ...entry, shared: { intl: { locale: "sv", timeZone: "Europe/Oslo" } } }
          : entry
      );
      expect(Story.fromLog(Reader, relocated).divergence).toBeDefined();
    }
  );
});
