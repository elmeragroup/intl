import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import { formats } from "../src/intl/formats.ts";
import nb from "../src/intl/nb.po";
import en from "../src/intl/nb.po?source";
import { answerSettings } from "../src/settings-api.ts";
import { SettingsAnswerSchema } from "../src/settings-protocol.ts";
import { EXPECTED } from "../tests/expected-text.ts";

// The settings the page opens with, as the form posts them (draftOf(INITIAL_SETTINGS) in src/data/settings.ts),
// written out so the test states what a client sends.
const OPENING_DRAFT = {
  name: "Ingrid Haugen",
  email: "ingrid.haugen@example.com",
  defaultContract: "spot",
  paymentTerms: 14,
  alertsOn: true,
  threshold: "150",
  weeklyReport: false,
};

// The settings the opening draft saves as, parsed: the alerts above its threshold, in øre, written out so the test
// states what the API sends back.
const OPENING_SETTINGS = {
  name: "Ingrid Haugen",
  email: "ingrid.haugen@example.com",
  defaultContract: "spot",
  paymentTerms: 14,
  alerts: { _tag: "Above", ore: 150 },
  weeklyReport: false,
};

// A body's bytes, as a client sends text: UTF-8.
const utf8 = (text: string) => new TextEncoder().encode(text);

const config = (locale: "en" | "nb") => ({
  locale,
  catalog: locale === "en" ? en : nb,
  timeZone: "Europe/Oslo",
  formats,
});

// Unit under test: answerSettings, the API's handling of a request's body as untrusted text: Effect Schema decodes the
// JSON into a draft as unknown input, then parseSettings parses it as the form does, and the answer is translated with
// the request's config. Oracle: the confirmation and refusal in each locale, written out by hand in
// tests/expected-text.ts; the HTTP status for each, 200 for a save and 400 for a body the server will not process
// (RFC 9110 §15.5.1); and the draft's shape, stated per row: every field present with its type, a string, a finite
// number or a boolean, in a JSON object.
describe("answerSettings", () => {
  it.each(["en", "nb"] as const)("saves the opening draft and confirms it in %s", (locale) => {
    expect(answerSettings(utf8(JSON.stringify(OPENING_DRAFT)), config(locale))).toEqual({
      status: 200,
      answer: { _tag: "Saved", message: EXPECTED[locale].saved, saved: OPENING_SETTINGS },
    });
  });

  it("drops a field the draft does not name, and saves the rest", () => {
    expect(answerSettings(utf8(JSON.stringify({ ...OPENING_DRAFT, admin: true })), config("en"))).toEqual({
      status: 200,
      answer: { _tag: "Saved", message: EXPECTED.en.saved, saved: OPENING_SETTINGS },
    });
  });

  it.each([
    { body: "", why: "an empty body" },
    { body: "{name:", why: "text that is no JSON" },
    { body: "null", why: "null" },
    { body: '"draft"', why: "a string" },
    { body: JSON.stringify([OPENING_DRAFT]), why: "an array of the draft" },
    { body: JSON.stringify({ ...OPENING_DRAFT, name: undefined }), why: "a missing name" },
    { body: JSON.stringify({ ...OPENING_DRAFT, alertsOn: "false" }), why: 'the string "false" for a switch' },
    { body: JSON.stringify({ ...OPENING_DRAFT, weeklyReport: 0 }), why: "a number for a switch" },
    { body: JSON.stringify({ ...OPENING_DRAFT, threshold: 150 }), why: "a number for a text field" },
    {
      body: JSON.stringify({ ...OPENING_DRAFT, email: "ingrid" }),
      why: "a draft whose email does not parse",
    },
    {
      body: JSON.stringify({ ...OPENING_DRAFT, paymentTerms: 45 }),
      why: "payment terms the form never offers",
    },
    {
      body: JSON.stringify({ ...OPENING_DRAFT, defaultContract: "free" }),
      why: "a contract the form never offers",
    },
    {
      body: JSON.stringify({ ...OPENING_DRAFT, threshold: "12,5" }),
      why: "a threshold with a decimal comma",
    },
  ])("turns back $why with a 400, in the request's language", ({ body }) => {
    expect(answerSettings(utf8(body), config("nb"))).toEqual({
      status: 400,
      answer: { _tag: "Invalid", message: EXPECTED.nb.invalidSettings },
    });
  });

  // Oracle: the WHATWG Encoding Standard's UTF-8 decoder in fatal mode, which fails on a malformed sequence: here 0xFF,
  // a byte UTF-8 never uses, and 0xC3 cut off before its continuation byte, each inside an otherwise valid name, where
  // the default mode would write U+FFFD and save the draft.
  it.each([
    { bytes: [0xff], why: "a byte UTF-8 never uses" },
    { bytes: [0xc3], why: "a lead byte with no continuation" },
  ])("turns back a body with $why inside the name with a 400", ({ bytes }) => {
    const [before, after] = JSON.stringify({ ...OPENING_DRAFT, name: "Ingrid|Haugen" }).split("|");
    const body = new Uint8Array([...utf8(before ?? ""), ...bytes, ...utf8(after ?? "")]);

    expect(answerSettings(body, config("nb"))).toEqual({
      status: 400,
      answer: { _tag: "Invalid", message: EXPECTED.nb.invalidSettings },
    });
  });
});

// Unit under test: SettingsAnswerSchema, which the form's save decodes the API's reply with, so what reaches its Model
// as saved is parsed. Oracle: the choices the form offers (the contracts spot, fixed and variable; terms of 14, 21 or
// 30 days) and the threshold's range, stated per row: a reply that saved anything else is no answer, never saved
// settings.
describe("SettingsAnswerSchema", () => {
  const decode = Schema.decodeUnknownResult(SettingsAnswerSchema);
  it("decodes a reply that saved the opening settings", () => {
    expect(Result.isSuccess(decode({ _tag: "Saved", message: "Saved.", saved: OPENING_SETTINGS }))).toBe(
      true
    );
  });

  it.each([
    { settings: { ...OPENING_SETTINGS, defaultContract: "free" }, why: "a contract the form never offers" },
    { settings: { ...OPENING_SETTINGS, paymentTerms: 45 }, why: "payment terms the form never offers" },
    { settings: { ...OPENING_SETTINGS, alerts: { _tag: "Above", ore: 0 } }, why: "a threshold below 1 øre" },
    { settings: { ...OPENING_SETTINGS, alerts: { _tag: "Above", ore: 12.5 } }, why: "a fraction of an øre" },
    { settings: { ...OPENING_SETTINGS, name: " " }, why: "an empty name" },
    { settings: { ...OPENING_SETTINGS, email: "ingrid" }, why: "an email that does not parse" },
    {
      settings: { ...OPENING_SETTINGS, alertsOn: true, alerts: undefined },
      why: "a draft in place of settings",
    },
  ])("rejects a reply that saved $why", ({ settings }) => {
    expect(Result.isFailure(decode({ _tag: "Saved", message: "Saved.", saved: settings }))).toBe(true);
  });
});
