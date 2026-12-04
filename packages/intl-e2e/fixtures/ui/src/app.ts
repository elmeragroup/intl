// The app both sides render: the server to HTML (server.ts), the browser by hydrating that HTML (client.ts). The README's
// recommended setup: the root's props carry the request's config, its view wraps the page in `IntlProvider`, and each
// reader translates with `intlOf(h.reads.intl)` where it renders. Element ids are what the Playwright gates read.
import * as Schema from "effect/Schema";
import * as Head from "effect/ui/Head";
import * as Html from "effect/ui/html/Html";
import * as HtmlHead from "effect/ui/html/HtmlHead";
import * as UiSchema from "effect/ui/UiSchema";

import { IntlConfigSchema, IntlKey, IntlProvider, intlOf } from "@elmeragroup/intl/ui";

// A date near midnight: 23:30 UTC on 4 March is 00:30 on the 5th in Oslo and 08:30 on the 5th in Tokyo, the zones the
// server configures, but the 4th on the hosts the gates run under (America/Los_Angeles and America/New_York). A
// constant, so both sides render the same instant.
const DUE_AT = new Date(Date.UTC(2026, 2, 4, 23, 30));

// A named-style number: `price` is a style only the app's `formats` define.
const TOTAL = 1234.5;

// The page's figures: a reader with no Model, formatting with the named styles.
const Statement = Html.component({
  name: "Statement",
  model: Schema.Null,
  message: Schema.Never,
  reads: { intl: IntlKey },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { t } = intlOf(h.reads.intl);

    return h.section
      .attr("id", "statement")
      .children(
        h.p
          .attr("id", "greeting")
          .children(t("Hi {name}, you owe {total, number, price}", { name: "Kari", total: TOTAL })),
        h.p.attr("id", "due").children(t("Due {due, date, short} at {due, time, clock}", { due: DUE_AT }))
      );
  },
});

const CounterMessage = UiSchema.TaggedEnum({ ClickedAdd: {} });

// A reader whose Model a message changes after hydration: the Model holds the count, the view translates it.
const Counter = Html.component({
  name: "Counter",
  model: Schema.Finite,
  message: CounterMessage,
  reads: { intl: IntlKey },
}).make({
  init: () => 0,
  update: ($) => $.model + 1,
  view: (h, count) => {
    const { t } = intlOf(h.reads.intl);

    return h.section
      .attr("id", "counter")
      .children(
        h.button.attr("id", "add").on("click", CounterMessage.ClickedAdd()).children(t("Add one")),
        h.p
          .attr("id", "count")
          .children(t("Clicked {count, plural, one {# time} other {# times}}", { count }))
      );
  },
});

/**
 * The app root: the request's config in its props (`IntlConfigSchema` keeps the catalog and formats out of the SSR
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
      view: () => h.main.children(Statement(h, { key: "statement" }), Counter(h, { key: "counter" })),
    }),
});
