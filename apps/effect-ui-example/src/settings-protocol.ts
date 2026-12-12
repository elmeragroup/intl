// The settings API's protocol: what `POST /api/settings` says back, as schemas both sides read. The server's handler
// (src/settings-api.ts) answers with them; the form's save in the browser (src/components/save-settings.ts) decodes
// the status and the body together with `SettingsReplySchema`. Schemas only, so the browser imports this without the
// handler's request decoding.
import * as Schema from "effect/Schema";

import { SettingsSchema } from "./data/settings.ts";

// The API's two answers. `Saved` carries the settings it saved, parsed, which the form takes as its saved state, and
// its confirmation; `Invalid` says why nothing was saved. Both messages are translated by the server.
const SavedAnswerSchema = Schema.TaggedStruct("Saved", { message: Schema.String, saved: SettingsSchema });
const InvalidAnswerSchema = Schema.TaggedStruct("Invalid", { message: Schema.String });

/**
 * What the API says back: the settings it saved and its confirmation, or why nothing was saved. A reply whose settings
 * no form could have saved (a contract or terms it never offers) does not decode.
 */
export const SettingsAnswerSchema = Schema.Union([SavedAnswerSchema, InvalidAnswerSchema]);

/**
 * The API's contract, status and body together, which the route answers with and the form's save decodes: `Saved`
 * only with 200, `Invalid` only with 400 (a body that is no draft) or 413 (a body past `SETTINGS_BODY_LIMIT` in
 * src/settings-api.ts). Any other pair, such as a `Saved` body on a 400 or a 500, is no reply this API gives, so the
 * form never takes it as saved.
 */
export const SettingsReplySchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal(200), answer: SavedAnswerSchema }),
  Schema.Struct({ status: Schema.Literals([400, 413]), answer: InvalidAnswerSchema }),
]);

/** The answer and the HTTP status it goes with. */
export type SettingsReply = typeof SettingsReplySchema.Type;
