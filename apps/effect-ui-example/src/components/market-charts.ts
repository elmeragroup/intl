// The overview's two stateless charts, ported from Fuse's app-shell block (overview-page.tsx at Fuse af6cd60a): today's
// spot price by the quarter-hour, and a year of consumption against solar production. Each keeps its rows, its config
// and its drawing together, and keys its rows by value on a time axis with an explicit interval, never by a label, so
// no two rows share a key in any zone.
//
// A quarter-hour is an instant: the spot chart labels it in the request's zone, where the visitor reads the clock. A
// month is a month of the market's calendar: the energy chart labels it in Oslo's zone, so March is March wherever the
// visitor is.
import type * as Html from "effect/ui/html/Html";

import { Chart } from "@elmeragroup/fuse-effect/chart";
import type { ChartConfig } from "@elmeragroup/fuse-effect/chart";
import type { IntlConfig } from "@elmeragroup/intl/core";
import { intlOf } from "@elmeragroup/intl/ui";

import { TIME_ZONE } from "../data/market.ts";
import { AS_OF, MONTHLY_ENERGY, SPOT_30_DAY_AVERAGE, SPOT_TODAY, spotAt } from "../data/power-data.ts";
import { MWH, SPOT } from "./chart-formats.ts";

// The 30-day average rides along each quarter as a flat series, so the legend names it and the tooltip reads it beside
// the price, with no label over the line.
const SPOT_ROWS = SPOT_TODAY.map((quarter) => ({
  start: quarter.start,
  price: quarter.price,
  average: SPOT_30_DAY_AVERAGE,
}));

// The quarter that holds the dashboard's moment, which the chart marks.
const SPOT_NOW = spotAt(AS_OF)?.start;

const MONTHLY_ROWS = MONTHLY_ENERGY.map((month) => ({
  month: month.month,
  consumption: month.consumption,
  production: month.production,
}));

// "Mar 2025": a month and its year, short enough for the axis.
const MONTH = { month: "short", year: "numeric" } as const;

/**
 * Today's spot price in NO1 by the quarter-hour, against the 30-day average, each quarter labeled in the request's
 * zone.
 *
 * @param h - The view helper.
 * @param intl - The visitor's config, `h.reads.intl`.
 * @returns The chart.
 */
export function spotPriceChart<Msg>(h: Html.H<Msg>, intl: IntlConfig) {
  const { t } = intlOf(intl);
  const config = {
    price: { label: t("Spot price, NO1"), color: "chart-1", format: SPOT },
    average: { label: t("30-day average"), color: "chart-other", format: SPOT },
  } as const satisfies ChartConfig;

  return Chart(h, {
    key: "spot",
    label: t("Spot price in NO1 per quarter-hour, {day, date, marketDay}", { day: AS_OF }),
    props: {
      data: SPOT_ROWS,
      config,
      xKey: "start",
      interval: "quarter-hour",
      timeZone: intl.timeZone,
      xFormat: "time",
      yBaseline: "none",
      selectedKey: null,
      intro: "none",
    },
    view: (chart) =>
      chart.root(
        h.figure.attr("style", "--chart-plot-height: 15rem"),
        chart.grid(),
        chart.yAxis(),
        chart.xAxis(),
        chart.line({ dataKey: "average", variant: "dashed" }),
        chart.line({ dataKey: "price", curve: "step-after" }),
        SPOT_NOW === undefined
          ? null
          : chart.marker({ dataKey: "price", at: { x: SPOT_NOW }, variant: "halo" }),
        chart.marker({ dataKey: "price", at: "max" }),
        chart.crosshair(),
        chart.activeDot({ dataKey: "price" }),
        chart.tooltip(),
        chart.legend(),
        chart.table()
      ),
  });
}

/**
 * The last twelve months of consumption against solar production, in two panels, each month on the market's calendar.
 *
 * @param h - The view helper.
 * @param intl - The visitor's config, `h.reads.intl`.
 * @returns The chart.
 */
export function energyChart<Msg>(h: Html.H<Msg>, intl: IntlConfig) {
  const { t } = intlOf(intl);
  const config = {
    consumption: { label: t("Consumption"), color: "chart-1", format: MWH },
    production: { label: t("Solar production"), color: "chart-3", format: MWH },
  } as const satisfies ChartConfig;

  return Chart(h, {
    key: "monthly",
    label: t("Consumption and solar production per month, March 2025 to February 2026"),
    props: {
      data: MONTHLY_ROWS,
      config,
      xKey: "month",
      interval: "month",
      timeZone: TIME_ZONE,
      xFormat: MONTH,
      panels: [
        { key: "consumption", series: ["consumption"] },
        { key: "production", series: ["production"] },
      ],
      selectedKey: null,
      intro: "none",
    },
    view: (chart) =>
      chart.root(
        h.figure,
        chart.panel("consumption", h.div, (panel) => [
          panel.grid(),
          panel.yAxis(),
          panel.crosshair({ variant: "line" }),
          panel.area({ dataKey: "consumption" }),
          panel.line({ dataKey: "consumption" }),
        ]),
        chart.panel("production", h.div, (panel) => [
          panel.grid(),
          panel.yAxis(),
          panel.crosshair({ variant: "line" }),
          panel.area({ dataKey: "production" }),
          panel.line({ dataKey: "production" }),
          panel.xAxis(),
        ]),
        chart.tooltip(),
        chart.legend(),
        chart.table()
      ),
  });
}
