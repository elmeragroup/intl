// The settings form's domain, ported from Fuse's app-shell block (settings-page.tsx at Fuse af6cd60a): what the form
// holds while the visitor edits (a draft, each text field as typed and each choice one the form offers), how one edit
// changes it, and what a save commits (the settings, parsed). Pure: the form parses to show each field's problem, and
// the settings API (src/settings-api.ts) decodes its body with `SettingsDraftSchema` and parses again, since the body
// crossed the network; the form's save decodes the API's reply, whose saved settings are `SettingsSchema`'s, so what
// the form holds as saved is parsed too.
import * as Schema from "effect/Schema";

import { CONTRACT_TYPES } from "./market.ts";
import { SIGNED_IN } from "./signed-in.ts";

/** How many days a new customer has to pay an invoice: the three terms the form offers. */
export const PAYMENT_TERMS = [14, 21, 30] as const;

/** One of the payment terms. */
export type PaymentTerms = (typeof PAYMENT_TERMS)[number];

// The longest email address the form takes, in octets: RFC 5321's limit on a forward path, 256 less its angle
// brackets.
const MAX_EMAIL_LENGTH = 254;

// An address: a local part, then a domain of two or more labels. Each part stops at a character the next part starts
// with (the local part holds no `@`, a label no dot), so a failing match gives up at once at each boundary and the
// pattern runs in linear time over the input, whatever a client sends. The length is bounded before it runs.
const EMAIL = /^[^\s@]+@(?:[^\s@.]+\.)+[^\s@.]+$/u;

// Counts an address's octets: RFC 5321 limits octets, and a character outside ASCII takes two to four of them in UTF-8.
const UTF8 = new TextEncoder();

// The cheap check first: a string of more UTF-16 code units than the limit has at least as many octets, so it is too
// long without being encoded.
function isEmail(email: string): boolean {
  return (
    email.length <= MAX_EMAIL_LENGTH && UTF8.encode(email).byteLength <= MAX_EMAIL_LENGTH && EMAIL.test(email)
  );
}

// The alert threshold's range, in whole øre per kWh, as the field's message states it.
const MIN_ORE = 1;
const MAX_ORE = 999;

/** A price alert's threshold: a whole number of øre per kWh from 1 to 999. */
const OreSchema = Schema.Int.check(Schema.isBetween({ minimum: MIN_ORE, maximum: MAX_ORE }));

/**
 * The saved settings, parsed: a trimmed name, an address the form takes, a contract and payment terms the form offers,
 * alerts off or above a threshold, and the weekly report. The API's reply carries them, and the form decodes the reply
 * with this schema, so a contract or terms no form offers never reach its Model.
 */
export const SettingsSchema = Schema.Struct({
  name: Schema.Trimmed.check(Schema.isNonEmpty()),
  email: Schema.String.check(Schema.makeFilter((email: string) => isEmail(email))),
  defaultContract: Schema.Literals(CONTRACT_TYPES),
  paymentTerms: Schema.Literals(PAYMENT_TERMS),
  alerts: Schema.Union([Schema.TaggedStruct("Off", {}), Schema.TaggedStruct("Above", { ore: OreSchema })]),
  weeklyReport: Schema.Boolean,
});

/** The saved settings: what the app runs on until the next save. */
export type Settings = typeof SettingsSchema.Type;

/** When price alerts go out: never, or above a price in øre per kWh. */
export type PriceAlerts = Settings["alerts"];

/**
 * What the form holds while the visitor edits, and what a save posts: the text fields as typed, the contract and terms
 * as picked from the form's own choices, and the switches as `true` or `false`, never the string `"false"`. The API
 * decodes a request's body with it as unknown input: an array, a missing field, a field of another type or a choice
 * the form never offers is no draft, and a field it does not name is dropped.
 */
export const SettingsDraftSchema = Schema.Struct({
  name: Schema.String,
  email: Schema.String,
  defaultContract: Schema.Literals(CONTRACT_TYPES),
  paymentTerms: Schema.Literals(PAYMENT_TERMS),
  alertsOn: Schema.Boolean,
  threshold: Schema.String,
  weeklyReport: Schema.Boolean,
});

/** What the form holds while the visitor edits. */
export type SettingsDraft = typeof SettingsDraftSchema.Type;

/**
 * One edit to one field of the draft, as the form's controls report it: each carries only its own field, so edits that
 * arrive before the view renders again each land on the draft as it stands, and none overwrites another.
 */
export const DraftEditSchema = Schema.Union([
  Schema.TaggedStruct("Name", { value: Schema.String }),
  Schema.TaggedStruct("Email", { value: Schema.String }),
  Schema.TaggedStruct("Contract", { contract: Schema.Literals(CONTRACT_TYPES) }),
  Schema.TaggedStruct("Terms", { days: Schema.Literals(PAYMENT_TERMS) }),
  Schema.TaggedStruct("Alerts", { on: Schema.Boolean }),
  Schema.TaggedStruct("Threshold", { value: Schema.String }),
  Schema.TaggedStruct("WeeklyReport", { on: Schema.Boolean }),
]);

/** One edit to one field of the draft. */
export type DraftEdit = typeof DraftEditSchema.Type;

/** A field of the draft that can fail to parse, in the form's order. */
export const SETTINGS_FIELDS = ["name", "email", "threshold"] as const;

/** A field of the draft that can fail to parse. */
export type SettingsField = (typeof SETTINGS_FIELDS)[number];

/** The draft's fields that do not parse, in the form's order. */
export type SettingsErrors = ReadonlyArray<SettingsField>;

/** A parsed draft: the settings, or the fields to fix. */
export type ParsedSettings =
  | { readonly _tag: "ok"; readonly value: Settings }
  | { readonly _tag: "err"; readonly errors: SettingsErrors };

/** The settings the page opens with. An app loads them from its API. */
export const INITIAL_SETTINGS: Settings = {
  name: SIGNED_IN.name,
  email: SIGNED_IN.email,
  defaultContract: "spot",
  paymentTerms: 14,
  alerts: { _tag: "Above", ore: 150 },
  weeklyReport: false,
};

// The threshold an alert that is off offers when it is turned back on.
const DEFAULT_THRESHOLD = "150";

// A threshold as the visitor may type it: one to three ASCII digits and nothing else, so `12,5` and `12.5` (a decimal
// in any of the app's languages), `1e2`, `0x10`, `+150` and `1 000` are each not a threshold, as typed.
const WHOLE_ORE = /^[0-9]{1,3}$/u;

/**
 * Parse the alert threshold as the visitor typed it, around spaces: a whole number of øre from 1 to 999, written in
 * digits alone. A decimal separator of any of the app's languages, an exponent or a sign is no threshold: the form
 * shows the field's error rather than posting a number the visitor did not type.
 *
 * @param text - The field's text, as typed.
 * @returns The threshold in øre, or `undefined` when the text is not one.
 */
function parseThreshold(text: string): number | undefined {
  const trimmed = text.trim();

  if (!WHOLE_ORE.test(trimmed)) {
    return undefined;
  }

  const ore = Number(trimmed);

  return ore >= MIN_ORE && ore <= MAX_ORE ? ore : undefined;
}

/**
 * A draft that shows `settings`, for opening the form and for Discard.
 *
 * @param settings - The saved settings.
 * @returns The draft the form starts from.
 */
export function draftOf(settings: Settings): SettingsDraft {
  return {
    name: settings.name,
    email: settings.email,
    defaultContract: settings.defaultContract,
    paymentTerms: settings.paymentTerms,
    alertsOn: settings.alerts._tag === "Above",
    threshold: settings.alerts._tag === "Above" ? String(settings.alerts.ore) : DEFAULT_THRESHOLD,
    weeklyReport: settings.weeklyReport,
  };
}

/**
 * Apply one field's edit to the draft as it stands.
 *
 * @param draft - The draft as it stands now, with every edit before this one.
 * @param edit - The edit: one field and its new value.
 * @returns The draft with that field changed and every other field as it was.
 */
export function editDraft(draft: SettingsDraft, edit: DraftEdit): SettingsDraft {
  switch (edit._tag) {
    case "Name":
      return { ...draft, name: edit.value };
    case "Email":
      return { ...draft, email: edit.value };
    case "Contract":
      return { ...draft, defaultContract: edit.contract };
    case "Terms":
      return { ...draft, paymentTerms: edit.days };
    case "Alerts":
      return { ...draft, alertsOn: edit.on };
    case "Threshold":
      return { ...draft, threshold: edit.value };
    case "WeeklyReport":
      return { ...draft, weeklyReport: edit.on };
  }
}

/**
 * Parse the whole draft into settings, or name every field that does not parse.
 *
 * @param draft - The form's fields as typed.
 * @returns The settings, or the fields to fix.
 */
export function parseSettings(draft: SettingsDraft): ParsedSettings {
  const name = draft.name.trim();
  const email = draft.email.trim();
  const threshold = parseThreshold(draft.threshold);
  const checks = [
    ["name", name !== ""],
    ["email", isEmail(email)],
    ["threshold", !draft.alertsOn || threshold !== undefined],
  ] as const satisfies ReadonlyArray<readonly [SettingsField, boolean]>;
  const errors = checks.filter(([, valid]) => !valid).map(([field]) => field);

  if (errors.length > 0) {
    return { _tag: "err", errors };
  }

  return {
    _tag: "ok",
    value: {
      name,
      email,
      defaultContract: draft.defaultContract,
      paymentTerms: draft.paymentTerms,
      alerts: draft.alertsOn && threshold !== undefined ? { _tag: "Above", ore: threshold } : { _tag: "Off" },
      weeklyReport: draft.weeklyReport,
    },
  };
}

/**
 * The fields of the draft that do not parse, as the draft stands: a field the visitor has fixed since is not among them.
 *
 * @param draft - The form's fields as typed.
 * @returns The fields to fix, in the form's order; none when the draft parses.
 */
export function settingsErrors(draft: SettingsDraft): SettingsErrors {
  const parsed = parseSettings(draft);

  return parsed._tag === "err" ? parsed.errors : [];
}

/**
 * Whether two drafts hold the same fields, as typed: the equivalence `SettingsDraftSchema` derives, so a field added to
 * the draft is compared without a second list to keep in step. The form reads it for its dirty check (Discard and the
 * "unsaved" note) and to tell whether the draft is still the one a save sent.
 */
export const isSameDraft = Schema.toEquivalence(SettingsDraftSchema);
