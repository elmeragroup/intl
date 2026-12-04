// The composition root: the catalogs compiled, the routes over them, the port opened. The page route resolves the
// request's config through the app's `ServerAdapter` and renders the app with it in the root's props (`includeProps`),
// the package's recommended setup; srvx's static middleware serves the client bundle `vite build` wrote. Served
// on srvx's Node listener through `HttpRouter.toWebHandler` (effect's own Node server lives in `@effect/platform-node`,
// which the workspace does not install), its lifetime tied to the layer's scope.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HtmlServer from "effect/ui/html/HtmlServer";
import { fileURLToPath } from "node:url";
import type { ServerMiddleware } from "srvx";
import { serve } from "srvx/node";
import { staticMiddleware } from "srvx/static";

import type { ServerAdapter } from "@elmeragroup/intl/core";
import { resolveIntlConfig } from "@elmeragroup/intl/core";

import { App } from "./app.ts";
import type { CatalogNotCompiled } from "./intl/adapter.ts";
import { makeAdapter } from "./intl/adapter.ts";

// What `vite build` wrote: the entry at a fixed name, its chunks (the catalogs) under assets/. Only these are served:
// the allowlist keeps anything else a build might leave in its directory private.
const ASSET = /^\/(?:client|assets\/[\w-]+)\.js$/u;

// The page's static markup, which `HtmlServer.document` fills: the root's `lang` and the head's title from the app's
// `head`, its markup at the marker, and the SSR state before </body>. No attribute the head sets is written here. The
// stylesheet is the browser's own and a few lines: the page shows the setup, not a design (README).
const TEMPLATE = [
  "<!doctype html>",
  "<html>",
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<style>body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 40rem; padding: 0 1rem; }</style>",
  "</head>",
  "<body>",
  '<div id="app"><!--app-html--></div>',
  '<script type="module" src="/client.js"></script>',
  "</body>",
  "</html>",
].join("\n");

// The page's text depends on the request's cookies and Accept-Language, so no shared cache stores it, and the browser
// asks again after a switch.
const LOCALIZED_CACHE_CONTROL = "private, no-store";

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

const page = (adapter: ServerAdapter) =>
  HttpRouter.add(
    "GET",
    "/",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const webRequest = yield* HttpServerRequest.toWeb(request);
      const intl = yield* Effect.promise(() => resolveIntlConfig(adapter, webRequest));
      const rendered = yield* HtmlServer.renderToHtml(App, { intl }, { includeProps: true });

      return HttpServerResponse.html(HtmlServer.document(TEMPLATE, rendered)).pipe(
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
      const { handler, dispose } = HttpRouter.toWebHandler(page(adapter), {
        disableLogger: true,
      });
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
