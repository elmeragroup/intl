import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestHtmlHost from "effect/ui/html/testing/TestHtmlHost";
import * as Query from "effect/ui/Query";
import * as Renderer from "effect/ui/Renderer";
import { describe, expect, it } from "vitest";

import { SaveSettings } from "../src/components/save-settings.ts";
import { INITIAL_SETTINGS, draftOf } from "../src/data/settings.ts";

// The settings API's two bodies, as the route writes them.
const SAVED = { _tag: "Saved", message: "Saved.", saved: INITIAL_SETTINGS };
const INVALID = { _tag: "Invalid", message: "These settings were not saved: a field needs fixing." };

// Save the opening draft through the form's real command, `SaveSettings.layer`, over an `HttpClient` that answers every
// request with `status` and `body`, and report what the command made of it: the answer's tag, or the failure's reason.
const saveAgainst = (status: number, body: string) => {
  // The command posts to the page's own origin, `/api/settings`; outside a page the client resolves it against one.
  const client = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status })))
  ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://app.test")));
  const save = Effect.gen(function* () {
    const command = yield* SaveSettings;

    return yield* command({ draft: draftOf(INITIAL_SETTINGS) });
  });
  // The command's layer over the fake client, and effect/ui's framework services (a Scope, the Refs, the query cache,
  // the HTML host), which a Command's call lists as what any Command body may use and a page's runtime provides. This
  // body uses none of them; the test provides each as a page would: no node behind any ref, a fresh cache, and
  // effect/ui's test host.
  const layers = Layer.mergeAll(
    SaveSettings.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
    Layer.succeed(Renderer.Refs, { lookup: Effect.fn("Refs.lookup")(() => Effect.succeedNone) }),
    Query.layer(),
    TestHtmlHost.layer()
  );

  return Effect.runPromise(
    save.pipe(
      Effect.scoped,
      Effect.provide(layers),
      Effect.result,
      Effect.map((result) =>
        Result.isSuccess(result) ? `answer ${result.success._tag}` : `failure ${result.failure.reason}`
      )
    )
  );
};

// Unit under test: SaveSettings, which reads the API's status and body together against SettingsReplySchema. Oracle:
// the API's contract as the route keeps it (src/settings-api.ts, server.ts): `Saved` only with 200, `Invalid` only with
// 400 or 413. Any other pair is no reply the API gives, so the form must not take a `Saved` body as saved unless the
// status says so: a proxy's 500 or a 400 carrying a stale `Saved` body would otherwise move the form's saved baseline.
describe("SaveSettings", () => {
  it.each([
    { status: 200, body: SAVED, outcome: "answer Saved", why: "a save" },
    { status: 400, body: INVALID, outcome: "answer Invalid", why: "a refusal of a body that is no draft" },
    { status: 413, body: INVALID, outcome: "answer Invalid", why: "a refusal of a body past the limit" },
    { status: 400, body: SAVED, outcome: "failure NoAnswer", why: "a Saved body on a 400" },
    { status: 500, body: SAVED, outcome: "failure NoAnswer", why: "a Saved body on a 500" },
    { status: 200, body: INVALID, outcome: "failure NoAnswer", why: "an Invalid body on a 200" },
    { status: 500, body: INVALID, outcome: "failure NoAnswer", why: "an Invalid body on a 500" },
  ])("reads $why as $outcome", async ({ status, body, outcome }) => {
    expect(await saveAgainst(status, JSON.stringify(body))).toBe(outcome);
  });

  it("reads a 200 whose body is no JSON as no answer", async () => {
    expect(await saveAgainst(200, "<html>Saved</html>")).toBe("failure NoAnswer");
  });
});
