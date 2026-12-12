// The overview, ported from Fuse's app-shell block (overview-page.tsx at Fuse af6cd60a), as Start's overview route
// renders it: a welcome and February's invoice run, four key figures, the month's consumption against last year,
// today's spot price by the quarter-hour, a year of consumption against solar production, and the latest activity.
// This module is the layout alone, with the page's header and the moment its data is from; each section's content is
// its own module: the welcome (welcome.ts), the run's summary (invoice-run-summary.ts), the key figures
// (key-figures.ts), the charts (daily-consumption-chart.ts, market-charts.ts) and the activity (activity-timeline.ts).
// Every relative time is measured from the dashboard's moment, AS_OF, never the clock, so the server's render and the
// browser's hydration write the same text.
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";

import { Frame } from "@elmeragroup/fuse-effect/frame";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { activityTimeline } from "../components/activity-timeline.ts";
import { APP_PAGE_BY_ID } from "../components/app-config.ts";
import { DailyConsumptionChart } from "../components/daily-consumption-chart.ts";
import { invoiceRunSummary } from "../components/invoice-run-summary.ts";
import { keyFigures } from "../components/key-figures.ts";
import { energyChart, spotPriceChart } from "../components/market-charts.ts";
import { pageHeader } from "../components/page-header.ts";
import { welcome } from "../components/welcome.ts";
import { AS_OF } from "../data/power-data.ts";

const PAGE = APP_PAGE_BY_ID.Overview;

/** The overview page. */
export const OverviewPage = Html.component({
  name: "OverviewPage",
  props: Schema.Struct({ arrived: Schema.Boolean }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { intl: IntlKey },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const intl = h.reads.intl;
    const { t, format } = intlOf(intl);

    // A titled panel, as the block frames each section.
    const frame = <R>(title: string, description: string, body: View.Input<never, R>) =>
      Frame.Root(h).children(
        Frame.Header(h).children(
          Frame.Title(h).children(h.h2.children(title)),
          Frame.Description(h).children(description)
        ),
        body
      );

    // Two sections side by side on a wide screen, the first wider.
    const row = <R>(...sections: ReadonlyArray<View.Input<never, R>>) =>
      h.div
        .class("md:gap-6 grid gap-4 min-[80rem]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]")
        .children(...sections);

    return h.div.children(
      pageHeader(h, {
        title: t.from(PAGE.label),
        description: t.from(PAGE.description),
        arrived: h.props.arrived,
        actions: [
          h.p.class("text-sm text-muted-foreground tabular-nums").children(
            h.time.attr("datetime", AS_OF.toISOString()).children(
              t("Data as of {asOf}", {
                asOf: format.dateTime(AS_OF, { dateStyle: "medium", timeStyle: "short" }),
              })
            )
          ),
        ],
      }),
      h.div.class("md:gap-6 md:px-6 md:pb-8 flex flex-col gap-4 p-4").children(
        row(
          frame(
            t("Welcome back"),
            t("Here is the portfolio as it stands."),
            Frame.Panel(h)
              .class("flex flex-col gap-2 text-sm")
              .children(...welcome(h, intl))
          ),
          frame(
            t("February invoices"),
            t("The month's invoice run, as it stands."),
            Frame.Panel(h)
              .class("flex flex-col gap-4")
              .children(...invoiceRunSummary(h, intl))
          )
        ),
        keyFigures(h, intl),
        row(
          frame(
            t("Consumption per day"),
            t("March so far, against March last year, across every metering point."),
            Frame.Panel(h)
              .class("flex-1")
              .children(DailyConsumptionChart(h, { key: "daily" }))
          ),
          frame(
            t("Spot price today"),
            t("NO1 by the quarter-hour, against the 30-day average."),
            Frame.Panel(h).class("flex-1").children(spotPriceChart(h, intl))
          )
        ),
        row(
          frame(
            t("Consumption and solar production"),
            t("The last twelve months. Heating peaks in winter, and the prosumers' solar in summer."),
            Frame.Panel(h).class("flex-1").children(energyChart(h, intl))
          ),
          frame(
            t("Activity"),
            t("The latest from billing, metering and the market."),
            Frame.Panel(h).class("flex-1").children(activityTimeline(h, intl))
          )
        )
      )
    );
  },
});
