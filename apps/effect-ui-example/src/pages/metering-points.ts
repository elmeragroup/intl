// Metering points, ported from Fuse's app-shell block (metering-points-page.tsx at Fuse af6cd60a), as Start's
// metering-points route renders it: the page's header above the points' table (src/components/metering-points-table.ts),
// which owns the search, the filters and the rows they keep.
import * as Schema from "effect/Schema";
import type * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";

import { IntlKey, intlOf } from "@elmeragroup/intl/ui";
import type { IntlProvider } from "@elmeragroup/intl/ui";

import { APP_PAGE_BY_ID } from "../components/app-config.ts";
import { MeteringPointsTable } from "../components/metering-points-table.ts";
import { pageHeader } from "../components/page-header.ts";

const PAGE = APP_PAGE_BY_ID.MeteringPoints;

const Page = Html.component({
  name: "MeteringPointsPage",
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
        title: t.from(PAGE.label),
        description: t.from(PAGE.description),
        arrived: h.props.arrived,
      }),
      MeteringPointsTable(h, { key: "points" })
    );
  },
});

/** What mounting the page takes: its key among its siblings, and whether a navigation led to it. */
export type MeteringPointsPageOptions = {
  readonly key: string;
  readonly props: { readonly arrived: boolean };
};

/**
 * Mounts the metering points page.
 *
 * @param h - The parent's view helper.
 * @param options - The page's key and props.
 * @returns The page, mounted, which reads the nearest `IntlProvider`.
 */
export const MeteringPointsPage = <Msg>(
  h: Html.H<Msg>,
  options: MeteringPointsPageOptions
): View.Child<Msg, Component.Shared.Of<typeof IntlProvider>> => Page(h, options);
