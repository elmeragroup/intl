// `@elmeragroup/intl/ui`: the package on Effect's UI framework, `effect/ui` (experimental while `effect/ui` is
// `@stability unstable`). The provider shares the plain config, never a translator: a reader translates with
// `intlOf(h.reads.intl).t(…)` where it renders, so the extractor sees every call, and the translator stays out of any
// value a reader can pass along. Only the request's choice (`locale`, `timeZone`) crosses the wire; the catalog and
// `formats` are app code each side loads or imports. With src/effect.ts the only runtime modules that import the
// optional peer `effect`, and the only one that imports `effect/ui` (elmera-workspace/import-boundaries).
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Component from "effect/ui/Component";

// The public types this entry's declarations name come through `/core`, never a relative path. tsdown emits a type
// imported relatively into a hashed declaration chunk that no export reaches, and a consumer whose declarations infer
// one, such as an exported app root whose props hold the config schema, then cannot name it: TS2883.
import type { Catalog, Format, IntlConfig, IntlInstance, Translate } from "@elmeragroup/intl/core";

import { makeCatalog } from "./catalog";
import { setBounded } from "./icu-cache";
import type { TranslateCall } from "./intl";
import { createIntl } from "./intl";

// A catalog frozen with its message table, the one object it holds: shared by every decoded config, so a write to it
// (its version, an entry) would reach them all.
function frozenCatalog(catalog: Catalog): Catalog {
  Object.freeze(catalog.m);

  return Object.freeze(catalog);
}

// What a decoded config holds until the app attaches its own catalog: no messages, so every source renders as written.
// Frozen, as every decoded config shares it.
const EMPTY: Catalog = /* @__PURE__ */ frozenCatalog(/* @__PURE__ */ makeCatalog([], [], {}));

// The wire: the request's choice, two strings.
const Wire = /* @__PURE__ */ Schema.Struct({ locale: Schema.String, timeZone: Schema.String });

// The decoded side's guard, which `Schema.is` and a hot reload's props check run. Shallow: a struct checks only its own
// fields, never walking an object's other keys (a `formats` getter the app never reads must not run), so it costs the
// same for any catalog or `formats`. A struct with fields rejects `null`, arrays and functions, as `IntlConfig` does;
// one without fields types `{}`, so it takes any value but `null` and `undefined` (a number, an array).
// An object that is no array or function: what a catalog's message table and a `formats` object are at runtime.
const PlainObject = /* @__PURE__ */ Schema.declare(Predicate.isObject);
// The catalog's fields a translation reads first: its version and its message table (src/catalog.ts, `Catalog`).
const CatalogFields = /* @__PURE__ */ Schema.Struct({ v: Schema.Finite, m: PlainObject });
const ConfigFields = /* @__PURE__ */ Schema.Struct({
  ...Wire.fields,
  catalog: CatalogFields,
  // Absent or an object, never `null`: `IntlConfig` types none, and a guard that let one through would narrow a value
  // to a type it breaks.
  formats: /* @__PURE__ */ Schema.optional(PlainObject),
});

// SAFETY: `Catalog`'s brand is declared-only (src/catalog.ts), so no runtime value carries it and no guard can check it;
// the guard checks the fields of a config the runtime reads, as `IntlConfig` types them.
const isIntlConfig = /* @__PURE__ */ Schema.is(ConfigFields) as Parameters<
  typeof Schema.declare<IntlConfig>
>[0];

/**
 * The codec of an `IntlConfig` across the wire: it encodes only `{ locale, timeZone }`, what the request chose, and
 * decodes to `{ locale, timeZone, catalog }` with an empty catalog and no `formats`, which the client replaces with its
 * own (`{ ...decoded, catalog, formats }`). Use it wherever a config crosses the wire: the app root's props (SSR state
 * with `includeProps`), `IntlKey` and `IntlProvider` use it already.
 */
export const IntlConfigSchema: Schema.Codec<IntlConfig, typeof Wire.Encoded> = /* @__PURE__ */ Wire.pipe(
  /* @__PURE__ */ Schema.decodeTo(/* @__PURE__ */ Schema.declare(isIntlConfig), {
    decode: /* @__PURE__ */ SchemaGetter.transform((wire: typeof Wire.Type): IntlConfig => ({
      locale: wire.locale,
      timeZone: wire.timeZone,
      catalog: EMPTY,
    })),
    encode: /* @__PURE__ */ SchemaGetter.transform((config: IntlConfig): typeof Wire.Type => ({
      locale: config.locale,
      timeZone: config.timeZone,
    })),
  })
);

/**
 * The shared key a reader lists to read the nearest `IntlProvider`'s config: `reads: { intl: IntlKey }`, then
 * `intlOf(h.reads.intl).t(…)`. The value is the config, not a translator. A Scene supplies one with
 * `.shared(IntlKey, config)`.
 */
export const IntlKey = /* @__PURE__ */ Component.sharedKey({
  name: "elmera-intl/Intl",
  schema: IntlConfigSchema,
});

const IntlOwner = /* @__PURE__ */ Component.define({
  // Equal to the key's name: `effect/ui` pairs an owner with its key by name.
  name: "elmera-intl/Intl",
  props: IntlConfigSchema,
  model: Schema.Null,
  message: Schema.Never,
  shares: { key: IntlKey, value: ({ props }) => props, schema: IntlConfigSchema },
});

/**
 * The headless owner of `IntlKey`: it shares its props, the config, with every reader in its closure. Called in a view,
 * `IntlProvider(h, { props: h.props.intl, view: () => … })`, with the same config object on every render.
 */
export const IntlProvider = /* @__PURE__ */ IntlOwner.make({ init: () => null, update: ($) => $.model });

/**
 * `Translate` with its members read-only, as `intlOf`'s frozen `t` is: called as `t` is, typed from the literal, and
 * `t.from` translates a `msg()` descriptor, but assigning to `from` does not type-check.
 */
export type ReadonlyTranslate = TranslateCall & { readonly from: Translate["from"] };

/**
 * The instance `intlOf` returns: an `IntlInstance` whose `t` and `format` are frozen (other configs share them), typed
 * so that assigning to a formatter (`intl.format.number = …`) or to `t.from` does not type-check. It is assignable to
 * `IntlInstance`.
 */
export type ReadonlyIntlInstance = Omit<IntlInstance, "t" | "format"> & {
  /** The typed translate function. */
  readonly t: ReadonlyTranslate;
  /** Formats dates, numbers, relative times and lists in `locale` and `timeZone`. */
  readonly format: Readonly<Format>;
};

// Level 2's slot for a config without `formats`: absent or `undefined`, and `null` from an untyped caller, which build
// alike.
const ABSENT = {};
// Per catalog and `formats` object, the instances by locale and zone, bounded as `bindCatalog`'s variants are.
const MAX_BINDINGS = 16;
// Level 1: the config object, the hot path (a provider's props, the same object every render).
const byConfig = new WeakMap<IntlConfig, ReadonlyIntlInstance>();
// Level 2, for a config object not seen before: its catalog, then its `formats` object, then locale and zone.
const byCatalog = new WeakMap<Catalog, WeakMap<object, Map<string, ReadonlyIntlInstance>>>();

/**
 * The translator for a config: `const { t } = intlOf(h.reads.intl)`. Cached by the config object, then by its
 * catalog, `formats` object, locale and zone, so a rebuilt config with the same parts (`{ ...intl, catalog, formats }`,
 * a replayed frame) gets the same instance while that entry is cached (each catalog and `formats` object keeps 16 locale
 * and zone pairs, dropping the oldest); a miss builds it with `createIntl`. Configs are immutable, nested
 * `formats` included: the cache keys on identity, so a mutated config keeps its stale translator, and a `formats`
 * literal rebuilt per call misses every time (weakly held, it never leaks). Keep `formats` in one module-level object.
 * The instance is built from `locale`, `catalog`, `timeZone` and `formats` only: it reports through the default, never
 * an `onError` the argument carries, since other configs share it. For the same reason it is frozen, with its `t` and
 * `format`, and typed read-only (`ReadonlyIntlInstance`): assigning to one (`intl.format.number = …`) does not
 * type-check, and throws in strict code rather than changing every config's.
 *
 * @param config - The locale, compiled catalog, time zone and named styles.
 * @returns The cached instance for them.
 * @throws When `config.catalog` was compiled for another catalog version, as `createIntl` does.
 */
export function intlOf(config: IntlConfig): ReadonlyIntlInstance {
  const cached = byConfig.get(config);

  if (cached !== undefined) {
    return cached;
  }

  const { locale, catalog, timeZone, formats } = config;
  let byFormats = byCatalog.get(catalog);

  if (byFormats === undefined) {
    byFormats = new WeakMap();
    byCatalog.set(catalog, byFormats);
  }

  const slot: object = formats ?? ABSENT;
  let byZone = byFormats.get(slot);

  if (byZone === undefined) {
    byZone = new Map();
    byFormats.set(slot, byZone);
  }

  const key = JSON.stringify([locale, timeZone]);
  let intl = byZone.get(key);

  if (intl === undefined) {
    intl = createIntl(
      formats === undefined || slot === ABSENT
        ? { locale, catalog, timeZone }
        : { locale, catalog, timeZone, formats }
    );
    // `createIntl` builds `t` and `format` on first read and never writes to them after; the instance keeps its
    // execution state in private fields, which freezing leaves alone.
    Object.freeze(intl.t);
    Object.freeze(intl.format);
    Object.freeze(intl);
    setBounded(byZone, key, intl, MAX_BINDINGS);
  }

  byConfig.set(config, intl);

  return intl;
}
