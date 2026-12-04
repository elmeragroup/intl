// The browser entry: decode the request's choice from the SSR state, attach the locale's compiled catalog (a `*.po`
// import the Vite plugin compiles) and the app's `formats`, which never cross the wire, and hydrate the server's HTML.
// The app's buttons stay disabled until the instance that owns them adopts them (app.ts).
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HtmlHydrate from "effect/ui/html/HtmlHydrate";

import type { Catalog } from "@elmeragroup/intl/core";

import { App } from "./app.ts";
import { formats } from "./intl/formats.ts";
import type { Locale } from "./intl/locale.ts";
import { parseLocale } from "./intl/locale.ts";

// The app's catalogs by locale, each its own chunk: `en` is the source catalog, the PO's msgids.
const catalogs = {
  en: () => import("./intl/nb.po?source"),
  nb: () => import("./intl/nb.po"),
  sv: () => import("./intl/sv.po"),
  fi: () => import("./intl/fi.po"),
} satisfies Record<Locale, () => Promise<{ default: Catalog }>>;

/** The served document lacks an element the client hydrates from. */
class PageIncomplete extends Schema.TaggedError<PageIncomplete>()("PageIncomplete", {
  /** The id of the missing element. */
  id: Schema.String,
}) {}

/** The SSR state names a locale the client has no catalog for. */
class CatalogUnavailable extends Schema.TaggedError<CatalogUnavailable>()("CatalogUnavailable", {
  /** The decoded locale. */
  locale: Schema.String,
}) {}

// The SSR state's JSON, an object keyed by instance path.
const decodeState = Schema.decodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

const element = (id: string) =>
  Effect.fromNullishOr(document.querySelector(`#${id}`)).pipe(
    Effect.mapError(() => new PageIncomplete({ id }))
  );

const Main = Layer.unwrap(
  Effect.gen(function* () {
    const stateElement = yield* element("state");
    const rootElement = yield* element("app");
    // The JSON `HtmlServer.document` wrote into the page (server.ts); effect/ui reads it as its own state, and
    // `decodeProps` parses the root's props from it: the request's locale and zone.
    const state = yield* decodeState(stateElement.textContent);
    const { intl } = yield* HtmlHydrate.decodeProps(App, state);
    const locale = parseLocale(intl.locale);

    if (locale === undefined) {
      return yield* new CatalogUnavailable({ locale: intl.locale });
    }

    const { default: catalog } = yield* Effect.promise(catalogs[locale]);

    return HtmlHydrate.hydrate(App, { intl: { ...intl, catalog, formats } }, rootElement, state);
  })
);

Layer.launch(Main).pipe(Effect.tapCause(Effect.logError), Effect.runFork);
