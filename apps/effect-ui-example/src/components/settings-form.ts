// The settings form, ported from Fuse's app-shell block (settings-page.tsx at Fuse af6cd60a), as Start's settings form
// renders it: one form in three sections, each field wired to its label, description and error by Fuse's fields, with
// the save beside it. Every field lives in one draft, and each control reports only its own field's edit, which
// `update` applies to the draft as it stands, so two edits in one task both land. Save parses the whole draft, and
// `SaveSettings` (save-settings.ts) posts it to `POST /api/settings` (server.ts, src/settings-api.ts), which saves it
// and says what it set, in the visitor's language. Discard returns the draft to what was last saved. A field that does
// not parse shows why and takes focus, and shows it only while it is wrong: a field fixed since is no longer marked.
//
// The form provides its save's layer (`Component.provide`), so the entries give it only an `HttpClient`.
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import type * as Renderer from "effect/ui/Renderer";
import * as UiSchema from "effect/ui/UiSchema";
import * as UiStruct from "effect/ui/UiStruct";
import type * as View from "effect/ui/View";

import { Button } from "@elmeragroup/fuse-effect/button";
import { Field } from "@elmeragroup/fuse-effect/field";
import { Frame } from "@elmeragroup/fuse-effect/frame";
import { RadioGroup } from "@elmeragroup/fuse-effect/radio-group";
import { SelectField } from "@elmeragroup/fuse-effect/select-field";
import { Switch } from "@elmeragroup/fuse-effect/switch";
import { TextField } from "@elmeragroup/fuse-effect/text-field";
import type { Descriptor } from "@elmeragroup/intl/core";
import { msg } from "@elmeragroup/intl/core";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { CONTRACT_TYPES } from "../data/market.ts";
import {
  DraftEditSchema,
  INITIAL_SETTINGS,
  PAYMENT_TERMS,
  SettingsDraftSchema,
  SettingsSchema,
  draftOf,
  editDraft,
  isSameDraft,
  parseSettings,
  settingsErrors,
} from "../data/settings.ts";
import type { DraftEdit, SettingsField } from "../data/settings.ts";
import { CONTRACT_LABELS } from "../intl/messages.ts";
import { SaveSettings } from "./save-settings.ts";

// What is wrong with each field that does not parse.
const FIELD_ERRORS = {
  name: msg("Enter your name."),
  email: msg("Enter an email address such as name@example.com."),
  threshold: msg("Enter a whole number of øre from 1 to 999."),
} as const satisfies Readonly<Record<SettingsField, Descriptor>>;

// The inputs a failed Save focuses: the first field that does not parse, in the form's order.
const FIELD_REFS = {
  name: Html.ref("SettingsName", "input"),
  email: Html.ref("SettingsEmail", "input"),
  threshold: Html.ref("SettingsThreshold", "input"),
} as const satisfies Readonly<Record<SettingsField, Renderer.Ref<HTMLInputElement>>>;

// What the latest submission came to: none this visit; a draft with a field to fix, which the form marks; a save in
// flight; the server's answer to it, in the request's language; or no answer. Each submission replaces the last, so
// the marked fields and the server's answer never show together, and an answer belongs to the save that produced it.
const Submission = Schema.Union([
  Schema.TaggedStruct("Idle", {}),
  Schema.TaggedStruct("Invalid", {}),
  Schema.TaggedStruct("Saving", {}),
  Schema.TaggedStruct("Answered", { message: Schema.String }),
  Schema.TaggedStruct("Failed", {}),
]);

const SettingsFormMessageSchema = UiSchema.TaggedEnum({
  Edited: { edit: DraftEditSchema },
  RequestedContractList: { open: Schema.Boolean },
  ClickedSave: {},
  Saved: { sent: SettingsDraftSchema, saved: SettingsSchema, message: Schema.String },
  Refused: { message: Schema.String },
  SaveFailed: {},
  ClickedDiscard: {},
  Focused: {},
});

type SettingsFormMessage = typeof SettingsFormMessageSchema.Type;

/** The settings form: the draft, Discard and Save, without the page's header or its language switcher. */
const SettingsFormNoDeps = Html.component({
  name: "SettingsForm",
  // What the Model holds: the settings last saved, parsed; the draft as typed; the contract list's state; and what the
  // latest submission came to. Whether the browser runs the form is not here: the root's fieldset holds the page
  // disabled until the client is ready. Data, with one exception: an answer's message is the server's own text,
  // translated into the request's language, as Start's server answers through its server function. It is the one
  // translated text a Model here holds, and a language switch reloads the page, which discards it with the rest of the
  // Model, so it is never shown in another language.
  model: Schema.Struct({
    saved: SettingsSchema,
    draft: SettingsDraftSchema,
    contractListOpen: Schema.Boolean,
    // While it is `Invalid`, the form marks what in the draft, as it stands, does not parse.
    submission: Submission,
  }),
  message: SettingsFormMessageSchema,
  reads: { intl: IntlKey },
  // What Back and Forward bring back: the visitor's draft and what was saved, and nothing that depended on the page
  // being live. A save in flight was interrupted when the form unmounted, so it is not waiting; an answer is the last
  // visit's; the marked errors and the open list were what the DOM knew. The form restores as a form that has not yet
  // been submitted this visit.
  restore: (model) =>
    UiStruct.evolve(model, {
      contractListOpen: false,
      submission: { _tag: "Idle" as const },
    }),
}).make({
  init: () => ({
    saved: INITIAL_SETTINGS,
    draft: draftOf(INITIAL_SETTINGS),
    contractListOpen: false,
    submission: { _tag: "Idle" as const },
  }),
  update: {
    Edited: ($, { edit }) => $.evolve({ draft: (draft) => editDraft(draft, edit) }),
    RequestedContractList: ($, { open }) => $.evolve({ contractListOpen: () => open }),
    // A new submission. Parses the whole draft: a draft with a field to fix is an `Invalid` submission, whose first such
    // field takes focus, which reads its error as it lands; a draft that parses goes to the server. Either way the
    // last submission's answer goes with it.
    ClickedSave: ($) => {
      // A submit the disabled button did not stop, such as Enter in a field, waits for the save in flight.
      if ($.model.submission._tag === "Saving") {
        return $.model;
      }

      const parsed = parseSettings($.model.draft);

      if (parsed._tag === "err") {
        const shown = $.evolve({ submission: () => ({ _tag: "Invalid" as const }) });
        const first = parsed.errors[0];

        return first === undefined
          ? shown
          : shown.run(HtmlCommand.focus(FIELD_REFS[first], () => SettingsFormMessageSchema.Focused()));
      }

      const sent = $.model.draft;

      return $.evolve({ submission: () => ({ _tag: "Saving" as const }) }).run(
        SaveSettings.make({ draft: sent }).pipe(
          Command.match({
            onSuccess: (answer) =>
              answer._tag === "Saved"
                ? SettingsFormMessageSchema.Saved({ sent, saved: answer.saved, message: answer.message })
                : SettingsFormMessageSchema.Refused({ message: answer.message }),
            onFailure: () => SettingsFormMessageSchema.SaveFailed(),
          })
        )
      );
    },
    // What the server saved becomes the form's saved state. The visitor may edit while the save is in flight: the draft
    // then keeps their edits, and only a draft still as it was sent takes the saved values' form (a trimmed name, say).
    Saved: ($, { sent, saved, message }) =>
      $.evolve({
        submission: () => ({ _tag: "Answered" as const, message }),
        saved: () => saved,
        draft: (draft) => (isSameDraft(draft, sent) ? draftOf(saved) : draft),
      }),
    Refused: ($, { message }) => $.evolve({ submission: () => ({ _tag: "Answered" as const, message }) }),
    SaveFailed: ($) => $.evolve({ submission: () => ({ _tag: "Failed" as const }) }),
    // The saved settings again: nothing left to mark, so an `Invalid` submission ends; a save's answer stays.
    ClickedDiscard: ($) =>
      $.evolve({
        draft: () => draftOf($.model.saved),
        submission: (submission) => (submission._tag === "Invalid" ? { _tag: "Idle" as const } : submission),
      }),
    Focused: ($) => $.model,
  },
  view: (h, model) => {
    const { t } = intlOf(h.reads.intl);
    const { draft } = model;
    const errors = model.submission._tag === "Invalid" ? settingsErrors(draft) : [];
    const unchanged = isSameDraft(draft, draftOf(model.saved));
    const edit = (change: DraftEdit) => SettingsFormMessageSchema.Edited({ edit: change });
    const errorOf = (field: SettingsField) =>
      errors.includes(field) ? t.from(FIELD_ERRORS[field]) : undefined;

    // One of the form's sections: a Frame with its heading, its description and its fields.
    const section = (
      title: string,
      description: string,
      ...fields: ReadonlyArray<View.Input<SettingsFormMessage>>
    ) =>
      Frame.Root(h).children(
        Frame.Header(h).children(
          Frame.Title(h).children(h.h2.children(title)),
          Frame.Description(h).children(description)
        ),
        Frame.Panel(h).children(h.div.class("flex flex-col gap-5").children(...fields))
      );

    // A switch beside its label and description, the whole row its field.
    const switchRow = (
      key: string,
      label: string,
      description: string,
      checked: boolean,
      toggle: (checked: boolean) => SettingsFormMessage
    ) =>
      Field(h, {
        key,
        orientation: "horizontal",
        props: { described: true },
        view: (field) =>
          field
            .root(h.div)
            .class("justify-between")
            .children(
              h.div
                .class("flex flex-col gap-1")
                .children(field.label(h.label).children(label), field.description(h.p).children(description)),
              Switch(h, {
                props: { checked, name: key },
                onToggle: ({ checked: next }) => toggle(next),
                view: (parts) => parts.root(field.control(h.button)).children(parts.thumb(h.span)),
              })
            ),
      });

    // What the latest submission came to, as the server said it: nothing yet, its own text, or that it did not answer.
    const answer = (() => {
      switch (model.submission._tag) {
        case "Idle":
        case "Invalid":
        case "Saving":
          return "";
        case "Answered":
          return model.submission.message;
        case "Failed":
          return t("The server did not answer. Try again.");
      }
    })();

    // The form parses its own draft, so the browser's own validation stands aside; Save's click does the saving.
    return h.form
      .attr("novalidate", "")
      .attr("aria-label", t("Settings"))
      .on("submit", SettingsFormMessageSchema.ClickedSave(), { preventDefault: true })
      .class("md:gap-6 flex w-full flex-col gap-4")
      .children(
        section(
          t("Profile"),
          t("How you appear to your team, and where your mail goes."),
          TextField(h, {
            key: "name",
            label: t("Full name"),
            props: { value: draft.name, required: true },
            element: h.input.ref(FIELD_REFS.name).attr("name", "name"),
            onUpdate: ({ value }) => edit({ _tag: "Name", value }),
            invalid: errors.includes("name"),
            errorMessage: errorOf("name"),
          }),
          TextField(h, {
            key: "email",
            label: t("Email"),
            description: t("Reports and price alerts go here."),
            props: { value: draft.email, required: true },
            element: h.input.ref(FIELD_REFS.email).attr("name", "email").attr("type", "email"),
            onUpdate: ({ value }) => edit({ _tag: "Email", value }),
            invalid: errors.includes("email"),
            errorMessage: errorOf("email"),
          })
        ),
        section(
          t("Invoicing"),
          t("The defaults for customers who sign up from today."),
          SelectField(h, {
            key: "contract",
            label: t("Default contract"),
            description: t("Customers can change contract at any time."),
            props: {
              open: model.contractListOpen,
              value: draft.defaultContract,
              items: CONTRACT_TYPES.map((contract) => ({
                value: contract,
                label: t.from(CONTRACT_LABELS[contract]),
              })),
              name: "contract",
            },
            onEmit: {
              RequestedOpen: () => SettingsFormMessageSchema.RequestedContractList({ open: true }),
              RequestedClose: () => SettingsFormMessageSchema.RequestedContractList({ open: false }),
              Picked: ({ value }) => {
                const contract = CONTRACT_TYPES.find((candidate) => candidate === value);

                return contract === undefined ? undefined : edit({ _tag: "Contract", contract });
              },
              Settled: () => undefined,
            },
          }),
          RadioGroup(h, {
            key: "terms",
            label: t("Payment terms"),
            description: t("How long a new customer has to pay each invoice."),
            props: {
              value: String(draft.paymentTerms),
              items: PAYMENT_TERMS.map((days) => ({ value: String(days) })),
              name: "terms",
            },
            onEmit: {
              Picked: ({ value }) => {
                const days = PAYMENT_TERMS.find((terms) => String(terms) === value);

                return days === undefined ? undefined : edit({ _tag: "Terms", days });
              },
            },
            view: (group) =>
              group
                .root(h.div.class("flex flex-row flex-wrap gap-6"))
                .children(
                  PAYMENT_TERMS.map((days) =>
                    group.radioRow(
                      { element: h.div, value: String(days) },
                      t("{days, plural, one {# day} other {# days}}", { days })
                    )
                  )
                ),
          })
        ),
        section(
          t("Notifications"),
          t("What we tell you about, and when."),
          switchRow(
            "priceAlerts",
            t("Price alerts"),
            t("Mail me when NO1's spot price passes the threshold."),
            draft.alertsOn,
            (on) => edit({ _tag: "Alerts", on })
          ),
          // The threshold as typed: no input filter, so `12,5` reaches the parse as `12,5` and shows the field's error
          // rather than saving as 125. `inputmode` still offers a numeric keyboard.
          TextField(h, {
            key: "threshold",
            label: t("Alert threshold, øre/kWh"),
            props: { value: draft.threshold, disabled: !draft.alertsOn },
            element: h.input.ref(FIELD_REFS.threshold).attr("name", "threshold").attr("inputmode", "numeric"),
            onUpdate: ({ value }) => edit({ _tag: "Threshold", value }),
            invalid: errors.includes("threshold"),
            errorMessage: errorOf("threshold"),
          }),
          switchRow(
            "weeklyReport",
            t("Weekly report"),
            t("The portfolio's consumption and invoicing, every Monday."),
            draft.weeklyReport,
            (on) => edit({ _tag: "WeeklyReport", on })
          )
        ),
        h.div.class("flex flex-wrap items-center justify-end gap-2").children(
          h.p
            .attr("role", "status")
            .class("text-sm mr-auto text-muted-foreground")
            .children(unchanged ? t("All changes saved") : t("Unsaved changes")),
          Button(h, { variant: "outline", props: { disabled: unchanged } })
            .on("click", SettingsFormMessageSchema.ClickedDiscard())
            .children(t("Discard changes")),
          // Disabled while a save is in flight, so one answer is pending at a time and an older reply never overwrites
          // a newer one.
          Button(h, { props: { type: "submit", disabled: model.submission._tag === "Saving" } }).children(
            t("Save settings")
          )
        ),
        h.output.class("text-sm text-muted-foreground").children(answer)
      );
  },
});

/** The settings form, with its save's layer: whoever renders it provides only an `HttpClient`. */
export const SettingsForm = SettingsFormNoDeps.pipe(Component.provide(SaveSettings.layer));
