// The composition root: the catalogs compiled, the routes over them, the port opened. A page request resolves its URL
// with the app's routes (a path no page owns is the catch-all's 404), resolves the request's config through the app's
// `ServerAdapter`, and renders the app under effect/ui's static Router at that URL, the config and route in the root's
// props (`includeProps`), the package's recommended setup, beside the sidebar's state and the platform the
// User-Agent names (the shortcut hint's). `POST /api/settings` answers the settings form in the request's language
// (src/settings-api.ts), its body read up to `SETTINGS_BODY_LIMIT`. srvx's static middleware serves the client bundle
// and the stylesheet `vite build` wrote. Served on srvx's Node listener through `HttpRouter.toWebHandler` (effect's own
// Node server lives in `@effect/platform-node`, which the workspace does not install), its lifetime tied to the layer's
// scope.
// `HtmlServerHttp.layerHttp` would serve the pages too, but its props are `Router.props(routes)`, the route alone, and
// it captures the component's services when its layer is built, shared by every request; this root's props are the
// request's own (its config, the sidebar's state, the platform), so the page route renders each request itself.
import * as ByteSize from "effect/ByteSize";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Cookies from "effect/http/Cookies";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HtmlServer from "effect/ui/html/HtmlServer";
import * as Router from "effect/ui/Router";
import { fileURLToPath } from "node:url";
import type { ServerMiddleware } from "srvx";
import { serve } from "srvx/node";
import { staticMiddleware } from "srvx/static";

import { colorSchemeScriptSource, documentAttributes } from "@elmeragroup/fuse-effect/theme";
import type { ServerAdapter } from "@elmeragroup/intl/core";
import { resolveIntlConfig } from "@elmeragroup/intl/core";

import { App } from "./app.ts";
import { platformOf } from "./data/platform.ts";
import type { CatalogNotCompiled } from "./intl/adapter.ts";
import { makeAdapter } from "./intl/adapter.ts";
import { SIDEBAR_COOKIE } from "./intl/locale.ts";
import { AppRoutes } from "./routes.ts";
import { SETTINGS_BODY_LIMIT, answerSettings, answerTooLarge } from "./settings-api.ts";

// What `vite build` wrote: the entry and the stylesheet at fixed names, the entry's chunks (the catalogs, the pages'
// shared code) under assets/. Only these are served: the allowlist keeps anything else a build might leave in its
// directory private.
const ASSET = /^\/(?:client\.(?:js|css)|assets\/[\w-]+\.js)$/u;

// Fuse's theme on <html> for the first paint, as Start's root writes it: Elmera's neutral identity, the fkas brand,
// the private segment, the dense density.
const THEME_ATTRIBUTES = Object.entries(
  documentAttributes({ theme: { identity: "neutral", brand: "fkas", segment: "private" }, density: "dense" })
)
  .map(([name, value]) => `${name}="${value}"`)
  .join(" ");

// Fuse's color scheme bootstrap: the visitor's stored choice, else the system's, written to <html> as `data-theme`.
// No other script reads the key.
const COLOR_SCHEME_BOOTSTRAP = colorSchemeScriptSource({
  storageKey: "effect-ui-example-color-scheme",
  defaultColorScheme: "system",
  enableSystem: true,
});

// The bootstrap inline in the head, so it runs before the first paint and a dark system never flashes light, and again
// whenever the system's scheme changes while the page is open. React Fuse's provider follows the system after the
// first paint; Fuse for Effect ships only the bootstrap, with no runtime counterpart, so the page runs that same
// bootstrap on the media query's `change`: one resolution, Fuse's, before and after hydration alike.
const COLOR_SCHEME_SCRIPT = [
  "(function(){",
  `function apply(){${COLOR_SCHEME_BOOTSTRAP}}`,
  "apply();",
  'try{matchMedia("(prefers-color-scheme: dark)").addEventListener("change",apply)}catch(e){}',
  "})()",
].join("");

// The page's static markup, which `HtmlServer.document` fills: the root's `lang` and the head's title from the app's
// `head`, its markup at the marker, and the SSR state before </body>. The stylesheet is linked in the head, so the
// page is styled before any script runs and without one.
const TEMPLATE = [
  "<!doctype html>",
  `<html ${THEME_ATTRIBUTES}>`,
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  `<script>${COLOR_SCHEME_SCRIPT}</script>`,
  '<link rel="stylesheet" href="/client.css">',
  "</head>",
  '<body class="m-0 min-w-80 bg-background font-sans text-foreground antialiased">',
  '<div id="app"><!--app-html--></div>',
  '<script type="module" src="/client.js"></script>',
  "</body>",
  "</html>",
].join("\n");

// The page's text depends on the request's cookies and Accept-Language, so no shared cache stores it, and the browser
// asks again after a switch. The settings API's answer is translated too, and says what one visitor saved.
const LOCALIZED_CACHE_CONTROL = "private, no-store";

// The platform's HTTP client, which the settings form's save requires: a server render runs no Command, but the root's
// services are the same on both sides, and the form provides its own save over this.
const PLATFORM = FetchHttpClient.layer;

/** The server could not listen: the port is taken, or the host cannot be bound. */
export class ServerListenFailed extends Schema.TaggedError<ServerListenFailed>()("ServerListenFailed", {
  /** The port it tried. */
  port: Schema.Int,
  /** Node's error, as emitted. */
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `could not listen on port ${String(this.port)}`;
  }
}

// A cookie's value, percent-decoded, if the request sends it.
const cookie = (request: HttpServerRequest.HttpServerRequest, name: string): string | undefined =>
  Cookies.parseHeader(request.headers.cookie ?? "")[name];

// Every GET no asset answered: a page, a 404, or a redirect to a page's normal form (a trailing slash).
const pages = (adapter: ServerAdapter) =>
  HttpRouter.add(
    "GET",
    "/*",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // The request's path and query as it came, origin-relative: the path the browser's Router reads from `location`
      // (its pathname and search), so both resolve the same route. It is never parsed again as a URL, where a path
      // such as `//evil.example/x` would read as another host.
      const path = request.url;
      // The union has a catch-all, so every path resolves: to a page, or to the catch-all's 404.
      const resolved = Option.getOrThrowWith(
        AppRoutes.resolve(path),
        () => new Error(`no route for ${path}`)
      );

      // Only a page is put in its normal form. A path no page owns is the 404 where it was asked, never a redirect to
      // a path the catch-all printed.
      if (resolved.redirected && !resolved.notFound) {
        return HttpServerResponse.redirect(AppRoutes.print(resolved.route), { status: 301 });
      }

      const webRequest = yield* HttpServerRequest.toWeb(request);
      const intl = yield* Effect.promise(() => resolveIntlConfig(adapter, webRequest));
      // Open unless the visitor closed it: the shell writes `false` when they do.
      const sidebarOpen = cookie(request, SIDEBAR_COOKIE) !== "false";
      // The shortcut hint's platform, which the client hydrates with as the server rendered it.
      const platform = platformOf(request.headers["user-agent"]);
      const rendered = yield* HtmlServer.renderToHtml(
        App,
        { route: resolved.route, intl, sidebarOpen, platform, ready: false },
        { includeProps: true }
      ).pipe(Effect.provide([Router.static({ routes: AppRoutes, url: path }), PLATFORM]));

      return HttpServerResponse.html(HtmlServer.document(TEMPLATE, rendered)).pipe(
        HttpServerResponse.setStatus(resolved.notFound ? 404 : 200),
        HttpServerResponse.setHeader("cache-control", LOCALIZED_CACHE_CONTROL)
      );
    })
  );

// How the body of a save was read: its bytes, whole, or refused at the limit.
type SettingsBody = { readonly _tag: "Read"; readonly bytes: Uint8Array } | { readonly _tag: "TooLarge" };

// A save of the settings form. The body is read as bytes, at most `SETTINGS_BODY_LIMIT` of them: effect's
// `MaxBodySize` refuses a larger stated length before reading and counts the bytes of a body without one, chunked
// included, so a larger body is a 413 and never held whole. The bytes are decoded in `answerSettings`
// (src/settings-api.ts), as UTF-8 that refuses a malformed sequence, then as JSON, so a body that is not UTF-8, no
// JSON, or no draft is a 400 with a translated answer, never a crash. A body that cannot be read at all is one too: it
// reads as no bytes. The answer is in the request's language, from
// `createIntl` over the config `resolveIntlConfig` resolves from the same cookie and Accept-Language a page reads.
const settingsApi = (adapter: ServerAdapter) =>
  HttpRouter.add(
    "POST",
    "/api/settings",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.arrayBuffer.pipe(
        Effect.map((buffer): SettingsBody => ({ _tag: "Read", bytes: new Uint8Array(buffer) })),
        Effect.catch((error) =>
          Effect.succeed<SettingsBody>(
            error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
              ? { _tag: "TooLarge" }
              : { _tag: "Read", bytes: new Uint8Array() }
          )
        ),
        // @effect-diagnostics-next-line unstableApiUsage:off -- MaxBodySize takes a ByteSize, which only the ByteSize module constructs, so the body cap uses it
        Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(SETTINGS_BODY_LIMIT))
      );
      const intl = yield* Effect.promise(() =>
        resolveIntlConfig(adapter, { headers: new Headers(request.headers) })
      );
      const { status, answer } =
        body._tag === "TooLarge" ? answerTooLarge(intl) : answerSettings(body.bytes, intl);

      return HttpServerResponse.jsonUnsafe(answer, { status }).pipe(
        HttpServerResponse.setHeader("cache-control", LOCALIZED_CACHE_CONTROL)
      );
    })
  );

// The client bundle, ahead of the routes: an allowed asset path is srvx's static middleware's (content type, ETag,
// compression), and answers 404 when the build has not written it; every other path goes on to the routes.
// `maxAge: 0` sends `Cache-Control: max-age=0`, so the browser revalidates each file on every load (a 304 while it is
// unchanged). Without it, a response with only a Last-Modified is heuristically fresh, and a browser would run the
// previous build's `client.js`, whose name never changes, with catalog chunks a rebuild replaced. The hashed chunks
// could be cached for good, but one rule for the few files the page loads keeps the example plain.
const clientAssets = (clientDir: URL): ServerMiddleware => {
  const serveFile = staticMiddleware({ dir: fileURLToPath(clientDir), maxAge: 0 });

  return (request, next) =>
    ASSET.test(new URL(request.url).pathname)
      ? serveFile(request, () => new Response(null, { status: 404 }))
      : next();
};

// The port when PORT is unset: the other examples' dev servers hold 3030 to 3032, the docs' 3033. `PORT=0` takes a free
// one, which the log line names.
const DEFAULT_PORT = 3034;

// A TCP port, or 0 for a free one. `Config.Port` starts at 1, which leaves no way to ask for a free port.
const ListenPort = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 }));

/**
 * The server on PORT (0 to 65535, 0 a free port; 3034 when unset), on 127.0.0.1: what `src/main.ts` launches over
 * dist, and `src/dev.ts` over dist-dev after its client build. The catalogs are compiled, then the port opens, while the
 * layer is in scope: a catalog that does not compile fails the start before the server listens. Closing the scope stops
 * listening and closes the open connections.
 *
 * @param clientDir - The directory the client's `vite build` wrote.
 * @returns A layer that serves the app while it is in scope.
 */
export function appLayer(
  clientDir: URL
): Layer.Layer<never, CatalogNotCompiled | ServerListenFailed | Config.ConfigError> {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const port = yield* Config.schema(ListenPort, "PORT").pipe(Config.withDefault(DEFAULT_PORT));
      const adapter = yield* makeAdapter();
      const { handler, dispose } = HttpRouter.toWebHandler(
        Layer.mergeAll(pages(adapter), settingsApi(adapter)),
        {
          disableLogger: true,
        }
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));

      const server = yield* Effect.acquireRelease(
        Effect.tryPromise({
          // `manual`: listen here, where a failure is a typed error; srvx's own signal handlers and log line are off,
          // since the Effect runtime owns shutdown and logging.
          try: async () => {
            const created = serve({
              fetch: handler,
              middleware: [clientAssets(clientDir)],
              port,
              hostname: "127.0.0.1",
              manual: true,
              silent: true,
              gracefulShutdown: false,
            });
            await created.serve();

            return created;
          },
          catch: (cause) => new ServerListenFailed({ port, cause }),
        }),
        (listening) => Effect.promise(() => listening.close(true))
      );

      yield* Effect.logInfo(`Listening on ${server.url ?? "an unknown address"}`);
    })
  );
}
