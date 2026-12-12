// Settings, ported from Fuse's app-shell block (settings-page.tsx at Fuse af6cd60a), as Start's settings route renders
// it: the page's header, the language switcher, then the settings form (src/components/settings-form.ts), which owns
// its draft and its save. A language switch reloads the page (src/locale-switch.ts), so a draft does not survive it;
// keeping it is out of scope. The switcher's buttons wait for the client with every control (app.ts's fieldset).
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import * as UiSchema from "effect/ui/UiSchema";

import { Button } from "@elmeragroup/fuse-effect/button";
import { Frame } from "@elmeragroup/fuse-effect/frame";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { APP_PAGE_BY_ID } from "../components/app-config.ts";
import { pageHeader } from "../components/page-header.ts";
import { SettingsForm } from "../components/settings-form.ts";
import { LANGUAGES } from "../intl/locale.ts";
import { SwitchLocale } from "../locale-switch.ts";

const PAGE = APP_PAGE_BY_ID.Settings;

const SettingsPageMessage = UiSchema.TaggedEnum({
  ChoseLocale: { locale: Schema.String },
});

/** The settings page. */
export const SettingsPage = Html.component({
  name: "SettingsPage",
  props: Schema.Struct({ arrived: Schema.Boolean }),
  model: Schema.Null,
  message: SettingsPageMessage,
  reads: { intl: IntlKey },
}).make({
  init: () => null,
  update: {
    ChoseLocale: ($, { locale }) => $.run(SwitchLocale.make({ locale })),
  },
  view: (h) => {
    const intl = h.reads.intl;
    const { t } = intlOf(intl);

    return h.div.children(
      pageHeader(h, {
        title: t.from(PAGE.label),
        description: t.from(PAGE.description),
        arrived: h.props.arrived,
      }),
      h.div.class("max-w-3xl md:gap-6 md:px-6 flex w-full flex-col gap-4 px-4 pt-2 pb-8").children(
        Frame.Root(h).children(
          Frame.Header(h).children(
            Frame.Title(h).children(h.h2.children(t("Language"))),
            Frame.Description(h).children(t("The portal's language, here and on every page."))
          ),
          Frame.Panel(h).children(
            h.nav
              .attr("aria-label", t("Language"))
              .class("flex flex-wrap gap-2")
              .children(
                LANGUAGES.map(({ locale, name }) =>
                  Button(h, {
                    size: "sm",
                    variant: intl.locale === locale ? "default" : "outline",
                  })
                    .attr("lang", locale)
                    .attr("aria-pressed", intl.locale === locale ? "true" : "false")
                    .on("click", SettingsPageMessage.ChoseLocale({ locale }))
                    .children(name)
                )
              )
          )
        ),
        SettingsForm(h, { key: "form" })
      )
    );
  },
});
