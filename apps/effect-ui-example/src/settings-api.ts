// The settings API's protocol and its answer: what `POST /api/settings` takes and what it says back, in the request's
// language. The body is untrusted bytes: they are decoded as UTF-8, refusing any byte sequence UTF-8 does not allow
// rather than replacing it, then with Effect Schema as unknown JSON into a draft, then parsed as the form parses it,
// since it crossed the network whatever the form checked. The route in server.ts reads the body,
// at most `SETTINGS_BODY_LIMIT` bytes of it, and the request's config, and sends what `answerSettings` or
// `answerTooLarge` returns; the form's save (src/components/save-settings.ts) decodes the status and the body together
// with `SettingsReplySchema`. The example keeps nothing: an app would store the settings here.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { createIntl } from "@elmeragroup/intl/core";
import type { IntlConfig } from "@elmeragroup/intl/core";

import { SettingsDraftSchema, SettingsSchema, parseSettings } from "./data/settings.ts";
import { CONTRACT_LABELS } from "./intl/messages.ts";

/**
 * The most bytes of a body the API reads: a draft is a few hundred, so 16 KiB is room to spare, and a larger body is
 * refused before it is read whole, whether it states its length or arrives in chunks.
 */
export const SETTINGS_BODY_LIMIT = 16 * 1024;

// The API's two answers. `Saved` carries the settings it saved, parsed, which the form takes as its saved state, and
// its confirmation; `Invalid` says why nothing was saved. Both messages are translated by the server.
const SavedAnswerSchema = Schema.TaggedStruct("Saved", { message: Schema.String, saved: SettingsSchema });
const InvalidAnswerSchema = Schema.TaggedStruct("Invalid", { message: Schema.String });

/**
 * What the API says back: the settings it saved and its confirmation, or why nothing was saved. A reply whose settings
 * no form could have saved (a contract or terms it never offers) does not decode.
 */
export const SettingsAnswerSchema = Schema.Union([SavedAnswerSchema, InvalidAnswerSchema]);

/** What the API says back. */
export type SettingsAnswer = typeof SettingsAnswerSchema.Type;

/**
 * The API's contract, status and body together, which the route answers with and the form's save decodes: `Saved`
 * only with 200, `Invalid` only with 400 (a body that is no draft) or 413 (a body past `SETTINGS_BODY_LIMIT`). Any
 * other pair, such as a `Saved` body on a 400 or a 500, is no reply this API gives, so the form never takes it as saved.
 */
export const SettingsReplySchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal(200), answer: SavedAnswerSchema }),
  Schema.Struct({ status: Schema.Literals([400, 413]), answer: InvalidAnswerSchema }),
]);

/** The answer and the HTTP status it goes with. */
export type SettingsReply = typeof SettingsReplySchema.Type;

// The body's bytes as text, in UTF-8's fatal mode: a byte sequence UTF-8 does not allow is no text, where the default
// mode would put U+FFFD in its place and save a name the visitor never typed.
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const decodeText = Option.liftThrowable((bytes: Uint8Array) => UTF8.decode(bytes));

// The body as JSON text, decoded into a draft: malformed JSON, an array, a missing field or a field of another type is
// no draft, and a field the draft does not name is dropped.
const decodeDraft = Schema.decodeUnknownOption(Schema.fromJsonString(SettingsDraftSchema));

/**
 * Answer a save: decode the body's bytes as UTF-8 text, the text into a draft, parse it as the form does, and say what
 * was saved, or that nothing was, in the request's language. A body that is not UTF-8 is no draft.
 *
 * @param body - The request's body, its bytes as sent.
 * @param config - The request's config, as the server resolved it from its cookie and Accept-Language.
 * @returns The status and the translated answer.
 */
export function answerSettings(body: Uint8Array, config: IntlConfig): SettingsReply {
  const intl = createIntl(config);
  const draft = Option.flatMap(decodeText(body), decodeDraft);
  const parsed = Option.isSome(draft) ? parseSettings(draft.value) : undefined;

  if (parsed === undefined || parsed._tag === "err") {
    return {
      status: 400,
      answer: { _tag: "Invalid", message: intl.t("These settings were not saved: a field needs fixing.") },
    };
  }

  const settings = parsed.value;

  return {
    status: 200,
    answer: {
      _tag: "Saved",
      saved: settings,
      message: intl.t(
        "Saved: {contract} by default, {days}-day terms, {alerts, select, on {price alerts above {ore, number} øre/kWh} other {no price alerts}} and {report, select, on {a weekly report} other {no weekly report}}.",
        {
          contract: intl.t.from(CONTRACT_LABELS[settings.defaultContract]),
          days: String(settings.paymentTerms),
          alerts: settings.alerts._tag === "Above" ? "on" : "off",
          ore: settings.alerts._tag === "Above" ? settings.alerts.ore : 0,
          report: settings.weeklyReport ? "on" : "off",
        }
      ),
    },
  };
}

/**
 * Answer a save whose body is past `SETTINGS_BODY_LIMIT`, in the request's language. A body that states a larger length
 * is refused before any of it is read; a chunked one, once its bytes pass the limit, after the part up to there was
 * read and dropped. Neither is parsed, so nothing was saved.
 *
 * @param config - The request's config, as the server resolved it from its cookie and Accept-Language.
 * @returns A 413 and the translated refusal.
 */
export function answerTooLarge(config: IntlConfig): SettingsReply {
  const intl = createIntl(config);

  return {
    status: 413,
    answer: { _tag: "Invalid", message: intl.t("These settings were not saved: the request is too large.") },
  };
}
