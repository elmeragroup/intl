// The settings API's handler: what `POST /api/settings` takes and what it says back, in the request's language. The
// replies' schemas are the protocol's (src/settings-protocol.ts), which the form's save in the browser imports without
// this module. The body is untrusted bytes: they are decoded as UTF-8, refusing any byte sequence UTF-8 does not allow
// rather than replacing it, then with Effect Schema as unknown JSON into a draft, then parsed as the form parses it,
// since it crossed the network whatever the form checked. The route in server.ts reads the body, at most
// `SETTINGS_BODY_LIMIT` bytes of it, and the request's config, and sends what `answerSettings` or `answerTooLarge`
// returns. The example keeps nothing: an app would store the settings here.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { createIntl } from "@elmeragroup/intl/core";
import type { IntlConfig } from "@elmeragroup/intl/core";

import { SettingsDraftSchema, parseSettings } from "./data/settings.ts";
import { CONTRACT_LABELS } from "./intl/messages.ts";
import type { SettingsReply } from "./settings-protocol.ts";

/**
 * The most bytes of a body the API reads: a draft is a few hundred, so 16 KiB is room to spare, and a larger body is
 * refused before it is read whole, whether it states its length or arrives in chunks.
 */
export const SETTINGS_BODY_LIMIT = 16 * 1024;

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
