// The browser entry, as the README's client snippet writes it: decode the request's choice from the SSR state, attach
// the locale's compiled catalog (a `*.po` import the Vite plugin compiles) and the app's `formats`, hydrate the server's
// HTML, and mark <html> with `data-hydrated` once every instance adopted its server nodes, which is what the gates wait
// on.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HtmlHydrate from "effect/ui/html/HtmlHydrate";

import type { Catalog } from "@elmeragroup/intl/core";

import { App } from "./app.ts";
import { formats } from "./intl/formats.ts";

// The app's catalogs by locale: `en` is the source catalog, the PO's msgids.
const catalogs = {
  en: () => import("./intl/nb.po?source"),
  nb: () => import("./intl/nb.po"),
} satisfies Record<string, () => Promise<{ default: Catalog }>>;

// The decoded locale is a `string`: narrowed to one the app has a catalog for before indexing.
const isLocale = (locale: string): locale is keyof typeof catalogs => Object.hasOwn(catalogs, locale);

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

const Main = Layer.effectDiscard(
  Effect.gen(function* () {
    const stateElement = yield* element("state");
    const rootElement = yield* element("app");
    // The JSON `HtmlServer.serializeState` wrote into the document (server.ts), parsed as an object; effect/ui reads it
    // as its own state, and `decodeProps` parses the part the client reads.
    const state = yield* decodeState(stateElement.textContent);
    const { intl } = yield* HtmlHydrate.decodeProps(App, state);

    if (!isLocale(intl.locale)) {
      return yield* new CatalogUnavailable({ locale: intl.locale });
    }

    const { default: catalog } = yield* Effect.promise(catalogs[intl.locale]);
    const root = yield* HtmlHydrate.hydrateEffect(
      App,
      { intl: { ...intl, catalog, formats } },
      rootElement,
      state
    );
    yield* root.adopted;
    document.documentElement.dataset.hydrated = "true";
  })
);

Layer.launch(Main).pipe(Effect.tapCause(Effect.logError), Effect.runFork);
