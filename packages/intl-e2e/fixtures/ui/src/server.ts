// The server, run as written by Node (`node src/server.ts`, PORT from the environment): an `HttpRouter` whose page
// handler resolves the request's config through the app's `ServerAdapter` and renders the app with it in the root's
// props (`includeProps`), the README's recommended setup; srvx's static middleware serves the client bundle `vite build`
// wrote to dist. Served on srvx's Node listener through `HttpRouter.toWebHandler`, on loopback only. srvx owns the
// listener's lifetime: the process ends when Playwright stops it, so nothing here waits on a scope to close.
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";
import * as HtmlServer from "effect/ui/html/HtmlServer";
import { fileURLToPath } from "node:url";
import type { ServerMiddleware } from "srvx";
import { serve } from "srvx/node";
import { staticMiddleware } from "srvx/static";

import type { ServerAdapter } from "@elmeragroup/intl/core";
import { resolveIntlConfig } from "@elmeragroup/intl/core";

import { App } from "./app.ts";
import { makeAdapter } from "./intl/adapter.ts";

// What `vite build` wrote to dist: the entry at a fixed name, its chunks (the catalogs) under assets/. Only these are
// served, ahead of the routes; one the build did not write answers 404, and every other path goes on to the routes.
const ASSET = /^\/(?:client|assets\/[\w-]+)\.js$/u;
const serveAsset = staticMiddleware({ dir: fileURLToPath(new URL("../dist/", import.meta.url)), maxAge: 0 });
const clientAssets: ServerMiddleware = (request, next) =>
  ASSET.test(new URL(request.url).pathname)
    ? serveAsset(request, () => new Response(null, { status: 404 }))
    : next();

// How long a request naming a `pair` waits for its partner: a hang guard, past which it answers 504.
const PAIR_TIMEOUT = "10 seconds";

/** No second request named the same `pair` within PAIR_TIMEOUT. */
class PairUnmatched extends Schema.TaggedError<PairUnmatched>()("PairUnmatched", {
  /** The pair's name. */
  pair: Schema.String,
}) {}

// The test-only seam of the concurrency gate: requests that name the same `pair` wait for each other between resolving
// their config and rendering, so both configs are resolved before either render starts, however the event loop orders
// them. Without it, two requests sent together may still run one after the other, and a config leaked between requests
// (one held outside the request) would go unseen. The lookup, the registration and the release are one synchronous
// step, so no two requests register for one pair. A waiter that times out or is interrupted (its client went away)
// removes its own entry.
const makeRendezvous = Effect.sync(() => {
  const waiting = new Map<string, Deferred.Deferred<void>>();

  return (pair: string): Effect.Effect<void, PairUnmatched> =>
    Effect.suspend(() => {
      const first = waiting.get(pair);

      if (first !== undefined) {
        waiting.delete(pair);
        Deferred.doneUnsafe(first, Exit.void);
        return Effect.void;
      }

      const arrived = Deferred.makeUnsafe<void>();
      waiting.set(pair, arrived);

      return Deferred.await(arrived).pipe(
        Effect.timeoutOrElse({
          duration: PAIR_TIMEOUT,
          orElse: () => Effect.fail(new PairUnmatched({ pair })),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (waiting.get(pair) === arrived) {
              waiting.delete(pair);
            }
          })
        )
      );
    });
});

// The page's static markup, which `HtmlServer.document` fills: the root's `lang` and the head's title from the app's
// `head`, its markup at the marker, and the SSR state before </body>. No attribute the head sets is written here.
const TEMPLATE = [
  "<!doctype html>",
  "<html>",
  '<head><meta charset="utf-8"></head>',
  "<body>",
  '<div id="app"><!--app-html--></div>',
  '<script type="module" src="/client.js"></script>',
  "</body>",
  "</html>",
].join("\n");

const routes = (adapter: ServerAdapter, rendezvous: (pair: string) => Effect.Effect<void, PairUnmatched>) =>
  HttpRouter.add(
    "GET",
    "/",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const webRequest = yield* HttpServerRequest.toWeb(request);
      const intl = yield* Effect.promise(() => resolveIntlConfig(adapter, webRequest));
      const pair = new URL(webRequest.url).searchParams.get("pair");

      if (pair !== null) {
        yield* rendezvous(pair);
      }

      const page = yield* HtmlServer.renderToHtml(App, { intl }, { includeProps: true });

      return HttpServerResponse.html(HtmlServer.document(TEMPLATE, page));
    }).pipe(
      Effect.catchTag("PairUnmatched", ({ pair }) =>
        Effect.succeed(HttpServerResponse.text(`no partner for pair ${pair}`, { status: 504 }))
      )
    )
  );

// The port, the catalogs (a PO that does not compile fails the start before it listens) and the routes as a Fetch
// handler.
const startup = Effect.gen(function* () {
  const port = yield* Config.Port("PORT");
  const adapter = yield* makeAdapter();
  const rendezvous = yield* makeRendezvous;
  const { handler } = HttpRouter.toWebHandler(routes(adapter, rendezvous), { disableLogger: true });

  return { port, handler };
});

const started = await Effect.runPromiseExit(startup);

if (Exit.isFailure(started)) {
  process.stderr.write(`${Cause.pretty(started.cause)}\n`);
  process.exitCode = 1;
} else {
  const { port, handler } = started.value;
  const server = serve({
    fetch: handler,
    middleware: [clientAssets],
    port,
    hostname: "127.0.0.1",
    silent: true,
  });
  await server.ready();
  process.stdout.write(`Listening on ${server.url ?? String(port)}\n`);
}
