// The browser entry: decode the root's props from the SSR state, attach the locale's compiled catalog (a `*.po` import
// the Vite plugin compiles) and the app's `formats`, which never cross the wire, and hydrate the server's HTML under
// effect/ui's browser Router, which takes over the app's links and the history from then on, never before the catalog
// is in hand. The page's controls stay
// disabled until the root has adopted the server's HTML: then the client sets the root's `ready` prop (app.ts).
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as BrowserRouter from "effect/ui/html/BrowserRouter";
import * as HtmlHydrate from "effect/ui/html/HtmlHydrate";

import * as FuseColorScheme from "@elmeragroup/fuse-effect/color-scheme";
import type { Catalog } from "@elmeragroup/intl/core";

import { App } from "./app.ts";
import { COLOR_SCHEME, COLOR_SCHEME_READY } from "./color-scheme.ts";
import { formats } from "./intl/formats.ts";
import type { Locale } from "./intl/locale.ts";
import { parseLocale } from "./intl/locale.ts";
import { AppRoutes } from "./routes.ts";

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
    // `decodeProps` parses the root's props from it: the route, the request's locale and zone, the sidebar's state.
    const state = yield* decodeState(stateElement.textContent);
    const props = yield* HtmlHydrate.decodeProps(App, state);
    const { intl } = props;
    const locale = parseLocale(intl.locale);

    if (locale === undefined) {
      return yield* new CatalogUnavailable({ locale: intl.locale });
    }

    const { default: catalog } = yield* Effect.promise(catalogs[locale]);

    const hydrated = { ...props, intl: { ...intl, catalog, formats } };

    // The browser Router installs here, with the catalog in hand: until then the links are the server's plain links,
    // which the browser follows as document navigations, so a click while the catalog loads, or after it failed to,
    // still reaches its page.
    return Layer.effectDiscard(
      Effect.gen(function* () {
        const root = yield* HtmlHydrate.hydrateEffect(App, hydrated, rootElement, state);
        // Once no instance still waits to adopt the server's nodes, the client runs the page: the root's `ready`
        // enables its controls, in one render.
        yield* root.adopted;
        // Keep the head script listening if the catalog or hydration fails and the layer closes.
        document.dispatchEvent(new Event(COLOR_SCHEME_READY));
        root.setProps({ ...hydrated, ready: true });
      })
    ).pipe(
      Layer.provide(BrowserRouter.layer({ routes: AppRoutes })),
      Layer.provide(FuseColorScheme.layer(COLOR_SCHEME))
    );
  })
).pipe(
  // The platform's HTTP client, on the browser's fetch: the settings form provides its own save over it.
  Layer.provide(FetchHttpClient.layer)
);

Layer.launch(Main).pipe(Effect.tapCause(Effect.logError), Effect.runFork);
