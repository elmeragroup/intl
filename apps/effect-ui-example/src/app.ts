// The app both sides render: the server to HTML (server.ts), the browser by hydrating that HTML (client.ts). The
// package's recommended setup: the root's props carry the request's config, its view wraps the page in `IntlProvider`,
// and each reader translates with `intlOf(h.reads.intl)` where it renders. Models hold data and tags, never translated
// text. Plain elements and ids, no design system: the page is the setup, not its looks (README).
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Head from "effect/ui/Head";
import * as Html from "effect/ui/html/Html";
import * as HtmlHead from "effect/ui/html/HtmlHead";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";

import { IntlConfigSchema, IntlKey, IntlProvider, intlOf } from "@elmeragroup/intl/ui";

import { LANGUAGES } from "./intl/locale.ts";
import { SwitchLocale } from "./locale-switch.ts";

// The customer and their February invoice. Constants, so both sides render the same values. The due date is 11:30 on
// 20 March in Oslo, 10:30 UTC: already 21 March in Kiritimati (UTC+14) and still 19 March in Pago Pago (UTC-11), so a
// date that renders in another zone than the configured one shows.
const CUSTOMER = "Ingrid";
const TOTAL = 1249.5;
const DUE_AT = new Date(Date.UTC(2026, 2, 20, 10, 30));

// The greeting and the invoice: a reader with no Model, a placeholder and two named styles (formats.ts).
const Invoice = Html.component({
  name: "Invoice",
  model: Schema.Null,
  message: Schema.Never,
  reads: { intl: IntlKey },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { t } = intlOf(h.reads.intl);

    return h.section.children(
      h.h1.attr("id", "greeting").children(t("Hello {name}, welcome back.", { name: CUSTOMER })),
      h.p.attr("id", "invoice").children(
        t("Your February invoice of {total, number, price} is due {due, date, short}.", {
          total: TOTAL,
          due: DUE_AT,
        })
      )
    );
  },
});

// Runs once its element is live in the browser: when hydration adopts the server's node, or a client render commits it.
// A server render runs no mount. A component whose buttons the server renders disabled (a click before the client runs
// would do nothing) enables them with it.
const Adopted = Mount.make("Adopted", {}, () => Effect.void);

const ReminderMessage = UiSchema.TaggedEnum({ ClickedAdd: {}, Adopted: {} });

// A reader whose Model a message changes after hydration: the Model holds the count, the view translates it. The count
// is a status region (polite), so a screen reader announces it as it changes.
const Reminders = Html.component({
  name: "Reminders",
  model: Schema.Struct({ count: Schema.Finite, adopted: Schema.Boolean }),
  message: ReminderMessage,
  reads: { intl: IntlKey },
}).make({
  init: () => ({ count: 0, adopted: false }),
  update: ($, message) =>
    message._tag === "Adopted" ? { ...$.model, adopted: true } : { ...$.model, count: $.model.count + 1 },
  view: (h, { count, adopted }) => {
    const { t } = intlOf(h.reads.intl);

    return h.section.children(
      h.button
        .attr("id", "add-reminder")
        .attr("type", "button")
        .disabled(!adopted)
        .on("click", ReminderMessage.ClickedAdd())
        .onMount(Adopted().pipe(Mount.map(() => ReminderMessage.Adopted())))
        .children(t("Add a reminder")),
      h.p.attr("id", "reminders").attr("role", "status").children(
        t("{count, plural, =0 {No reminders} one {# reminder} other {# reminders}}", {
          count,
        })
      )
    );
  },
});

const SwitcherMessage = UiSchema.TaggedEnum({ Chose: { locale: Schema.String }, Adopted: {} });

// The locale switch: one button per language, under its own name, so a visitor finds theirs whatever the page's
// language. A click issues `SwitchLocale`, which stores the choice and reloads; the current language's button is
// pressed. The Model is whether the client adopted the buttons.
const LocaleSwitcher = Html.component({
  name: "LocaleSwitcher",
  model: Schema.Boolean,
  message: SwitcherMessage,
  reads: { intl: IntlKey },
}).make({
  init: () => false,
  update: ($, message) =>
    message._tag === "Adopted" ? true : $.run(SwitchLocale.make({ locale: message.locale })),
  view: (h, adopted) => {
    const { t } = intlOf(h.reads.intl);
    const current = h.reads.intl.locale;

    return h.nav
      .attr("aria-label", t("Language"))
      .onMount(Adopted().pipe(Mount.map(() => SwitcherMessage.Adopted())))
      .children(
        ...LANGUAGES.map(({ locale, name }) =>
          h.button
            .attr("type", "button")
            .attr("lang", locale)
            .attr("aria-pressed", locale === current ? "true" : "false")
            .disabled(!adopted)
            .on("click", SwitcherMessage.Chose({ locale }))
            .children(name)
        )
      );
  },
});

/**
 * The app root: the request's config in its props (`IntlConfigSchema` keeps the catalog and `formats` out of the SSR
 * state), the provider around its view, and the document's title and `lang` from its `head`.
 */
export const App = Html.component({
  name: "App",
  props: Schema.Struct({ intl: IntlConfigSchema }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  head: ({ props }) => [
    Head.title(intlOf(props.intl).t("Customer portal")),
    HtmlHead.lang(props.intl.locale),
  ],
  view: (h) =>
    IntlProvider(h, {
      props: h.props.intl,
      view: () =>
        h.main.children(
          LocaleSwitcher(h, { key: "locale-switcher" }),
          Invoice(h, { key: "invoice" }),
          Reminders(h, { key: "reminders" })
        ),
    }),
});
