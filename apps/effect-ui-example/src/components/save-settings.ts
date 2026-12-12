// The settings form's save: the outbound adapter that posts a draft to `POST /api/settings` (server.ts,
// src/settings-api.ts) on effect's `HttpClient` and reads the reply, status and body together, against the API's own
// contract, `SettingsReplySchema`, which it imports from the protocol (src/settings-protocol.ts), never from the
// server's handler. The form provides `SaveSettings.layer` itself (settings-form.ts), so the entries give it only an
// `HttpClient`, as `FetchHttpClient`; the server renders the form and runs no Command.
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";

import { SettingsDraftSchema } from "../data/settings.ts";
import { SettingsAnswerSchema, SettingsReplySchema } from "../settings-protocol.ts";

/** The settings API gave no answer the form can take: no response came, or the response is no reply the API gives. */
export class SettingsUnanswered extends Schema.TaggedError<SettingsUnanswered>()("SettingsUnanswered", {
  /**
   * Where it stopped: `NoResponse` when the request got no response; `NoAnswer` when the response's status and body are
   * not a pair the API answers with (a body that is no answer, or an answer on another status, such as `Saved` on a
   * 400 or a 500).
   */
  reason: Schema.Literals(["NoResponse", "NoAnswer"]),
  /** The response's HTTP status, when one came. */
  status: Schema.optional(Schema.Int),
}) {}

// The response as the contract reads it: its status beside its body, parsed as JSON.
const decodeReply = Schema.decodeUnknownEffect(SettingsReplySchema);

/**
 * Post a draft to the settings API and read its reply. Succeeds with the answer when the status and the body are a
 * pair the API answers with (`Saved` with 200; `Invalid` with 400 or 413), the saved settings parsed (`SettingsSchema`);
 * fails with `SettingsUnanswered` otherwise, which the form shows as a save that did not go through.
 */
export class SaveSettings extends Command.Service<SaveSettings>()("effect-ui-example/SaveSettings", {
  args: { draft: SettingsDraftSchema },
  success: SettingsAnswerSchema,
  error: SettingsUnanswered,
}) {
  /** The live wiring: posts with the `HttpClient` it is given. */
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;

      return ({ draft }) =>
        Effect.gen(function* () {
          const request = yield* HttpClientRequest.post("/api/settings").pipe(
            HttpClientRequest.schemaBodyJson(SettingsDraftSchema)(draft),
            Effect.orDie
          );
          const response = yield* client
            .execute(request)
            .pipe(Effect.mapError(() => new SettingsUnanswered({ reason: "NoResponse" })));
          const unanswered = () => new SettingsUnanswered({ reason: "NoAnswer", status: response.status });
          const body = yield* response.json.pipe(Effect.mapError(unanswered));
          const reply = yield* decodeReply({ status: response.status, answer: body }).pipe(
            Effect.mapError(unanswered)
          );

          return reply.answer;
        });
    })
  );
}
