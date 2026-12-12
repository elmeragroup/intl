// The page for a path no page owns, the catch-all route's: the server answers it with a 404 (server.ts), and the
// sidebar marks no entry as current.
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";

import { Link } from "@elmeragroup/fuse-effect/link";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { pageHeader } from "../components/page-header.ts";
import { AppRoutes } from "../routes.ts";

/** The 404 page, with a way back to the overview. */
export const NotFoundPage = Html.component({
  name: "NotFoundPage",
  props: Schema.Struct({ arrived: Schema.Boolean }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { intl: IntlKey },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { t } = intlOf(h.reads.intl);

    return h.div.children(
      pageHeader(h, {
        title: t("Not found"),
        description: t("No page lives at this address."),
        arrived: h.props.arrived,
      }),
      h.div
        .class("md:px-6 px-4 py-4")
        .children(
          Link(h, { element: h.a.attr("href", AppRoutes.Overview.href()) }).children(t("Go to the overview"))
        )
    );
  },
});
