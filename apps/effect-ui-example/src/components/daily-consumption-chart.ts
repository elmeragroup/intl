// The overview's consumption per day, ported from Fuse's app-shell block (overview-page.tsx at Fuse af6cd60a): March so
// far as bars, against March last year as a line, with a legend that highlights either. Its rows, its config and its
// drawing are here together, and so is the one piece of state it keeps, the series its legend highlights.
//
// A day is a day of the market's calendar, Oslo's: each row is keyed by the instant the day starts there, on a time
// axis with a day's interval in the market's zone, so March 1 is March 1 wherever the visitor is, and no two rows can
// share a key, whatever the request's zone. Fuse writes the labels, in the visitor's locale.
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import * as UiSchema from "effect/ui/UiSchema";

import { Chart } from "@elmeragroup/fuse-effect/chart";
import type { ChartConfig } from "@elmeragroup/fuse-effect/chart";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { TIME_ZONE, osloMidnight } from "../data/market.ts";
import { DAILY_CONSUMPTION } from "../data/power-data.ts";
import { MWH } from "./chart-formats.ts";

// "March 1": a day of the month, as the axis, the table and each point's name write it.
const DAY = { month: "long", day: "numeric" } as const;

/** One day of the chart: the instant it starts in Oslo, this year's consumption and last year's, in MWh. */
type DailyRow = { readonly day: Date; readonly thisYear: number | null; readonly lastYear: number };

const ROWS: ReadonlyArray<DailyRow> = DAILY_CONSUMPTION.map((day) => ({
  day: day.day,
  thisYear: day.thisYear,
  lastYear: day.lastYear,
}));

const SERIES = ["thisYear", "lastYear"] as const;

const DailyChartMessage = UiSchema.TaggedEnum({ SelectedSeries: { key: Schema.NullOr(Schema.String) } });

/** The overview's consumption per day, March this year against March last year. */
export const DailyConsumptionChart = Html.component({
  name: "DailyConsumptionChart",
  // The legend's toggle: the series it highlights, or none.
  model: Schema.Struct({ selected: Schema.NullOr(Schema.Literals(SERIES)) }),
  message: DailyChartMessage,
  reads: { intl: IntlKey },
}).make({
  init: () => ({ selected: null }),
  update: {
    SelectedSeries: ($, { key }) =>
      $.evolve({ selected: () => SERIES.find((series) => series === key) ?? null }),
  },
  view: (h, model) => {
    const { t, format } = intlOf(h.reads.intl);
    const config = {
      thisYear: {
        label: format.dateTime(osloMidnight(2026, 2, 1), "marketMonth"),
        color: "chart-1",
        format: MWH,
      },
      // Last year is the comparison: a line in the neutral role over this year's bars, so this year leads.
      lastYear: {
        label: format.dateTime(osloMidnight(2025, 2, 1), "marketMonth"),
        color: "chart-other",
        format: MWH,
      },
    } as const satisfies ChartConfig;

    return Chart(h, {
      key: "daily",
      label: t("Consumption per day, March 2026 against March 2025"),
      props: {
        data: ROWS,
        config,
        xKey: "day",
        interval: "day",
        timeZone: TIME_ZONE,
        xFormat: DAY,
        selectedKey: model.selected,
        intro: "none",
      },
      onEmit: {
        RequestedSelectedKey: ({ key }) => DailyChartMessage.SelectedSeries({ key }),
        ChangedActivePoint: () => undefined,
      },
      view: (chart) =>
        chart.root(
          h.figure.attr("style", "--chart-plot-height: 15rem"),
          chart.grid(),
          chart.yAxis(),
          chart.xAxis(),
          chart.bar({ dataKey: "thisYear" }),
          chart.line({ dataKey: "lastYear" }),
          chart.crosshair(),
          chart.tooltip(),
          chart.legendToggleGroup(),
          chart.table()
        ),
    });
  },
});
