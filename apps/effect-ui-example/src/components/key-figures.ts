// The overview's four key figures, ported from Fuse's app-shell block (overview-page.tsx at Fuse af6cd60a): the month's
// consumption and solar production against last year, the spot price now against its 30-day average, and the month's
// estimated invoicing, each a card (kpi-card.ts) with a Sparkline of how it got there. The figures are projected once
// from the fixtures at the dashboard's moment, AS_OF, never the clock.
import type * as Html from "effect/ui/html/Html";

import { Badge } from "@elmeragroup/fuse-effect/badge";
import type { IntlConfig } from "@elmeragroup/intl/core";
import { intlOf } from "@elmeragroup/intl/ui";

import {
  AS_OF,
  COMPLETE_DAYS,
  DAILY_CONSUMPTION,
  DAILY_INVOICING,
  DAILY_SOLAR,
  SPOT_30_DAY_AVERAGE,
  SPOT_TODAY,
  priceLevel,
  spotAt,
} from "../data/power-data.ts";
import { fuseLocale } from "../intl/locale.ts";
import { PRICE_LEVEL_LABELS } from "../intl/messages.ts";
import { KR, MWH, SPOT } from "./chart-formats.ts";
import { kpiCard } from "./kpi-card.ts";

const LEVEL_BADGES = { low: "soft-success", normal: "secondary", high: "soft-warning" } as const;

function sum(values: ReadonlyArray<number>): number {
  return values.reduce((total, value) => total + value, 0);
}

// How much `now` changed from `then`, as a fraction: -0.031 for 3.1 % less.
function changeOf(now: number, then: number): number {
  return (now - then) / then;
}

// The month so far: every day whose readings are in.
const COMPLETE = DAILY_CONSUMPTION.slice(0, COMPLETE_DAYS);
const CONSUMED = sum(COMPLETE.map((day) => day.thisYear ?? 0));
const SOLAR = sum(DAILY_SOLAR.map((day) => day.thisYear));
const SPOT_NOW = spotAt(AS_OF)?.price ?? SPOT_30_DAY_AVERAGE;

// Each key figure's change, computed once: its trend icon and its sentence both read it.
const CONSUMPTION_CHANGE = changeOf(CONSUMED, sum(COMPLETE.map((day) => day.lastYear)));
const SPOT_CHANGE = changeOf(SPOT_NOW, SPOT_30_DAY_AVERAGE);
const SOLAR_CHANGE = changeOf(SOLAR, sum(DAILY_SOLAR.map((day) => day.lastYear)));

/**
 * The key figures' section, headed for screen readers.
 *
 * @param h - The view helper.
 * @param intl - The visitor's config, `h.reads.intl`.
 * @returns The section with its four cards.
 */
export function keyFigures<Msg>(h: Html.H<Msg>, intl: IntlConfig) {
  const { t } = intlOf(intl);
  const locale = fuseLocale(intl.locale);
  const level = priceLevel(SPOT_NOW);

  return h.section
    .attr("aria-labelledby", "key-figures")
    .class("grid gap-4 min-[40rem]:grid-cols-2 min-[80rem]:grid-cols-4")
    .children(
      h.h2.attr("id", "key-figures").class("sr-only").children(t("Key figures")),
      kpiCard(h, {
        label: t("Consumption, March 1–28"),
        value: CONSUMED,
        format: MWH,
        locale,
        change: {
          value: CONSUMPTION_CHANGE,
          text: t("{change, number, change} against last year", { change: CONSUMPTION_CHANGE }),
        },
        trend: COMPLETE.map((day) => day.thisYear),
        trendLabel: t("Consumption per day, March 1 to 28"),
        trendVariant: "bar",
      }),
      kpiCard(h, {
        label: t("Spot price now, NO1, excl. VAT"),
        // The figure without the VAT basis, which its label carries: one message, the number and its unit.
        figure: t("{price, number, spot} øre/kWh", { price: SPOT_NOW }),
        value: SPOT_NOW,
        format: SPOT,
        locale,
        badge: Badge(h, { size: "sm", variant: LEVEL_BADGES[level] }).children(
          t.from(PRICE_LEVEL_LABELS[level])
        ),
        change: {
          value: SPOT_CHANGE,
          text: t("{change, number, change} against the 30-day average", { change: SPOT_CHANGE }),
        },
        trend: SPOT_TODAY.filter((quarter) => quarter.start <= AS_OF).map((quarter) => quarter.price),
        trendLabel: t("Spot price per quarter-hour today, so far"),
      }),
      kpiCard(h, {
        label: t("Estimated invoicing, March"),
        value: sum(DAILY_INVOICING),
        format: KR,
        locale,
        note: t("Spot plus markup, VAT included"),
        trend: DAILY_INVOICING,
        trendLabel: t("Estimated invoicing per day, March 1 to 28"),
        trendVariant: "bar",
      }),
      kpiCard(h, {
        label: t("Solar production, March 1–28"),
        value: SOLAR,
        format: MWH,
        locale,
        change: {
          value: SOLAR_CHANGE,
          text: t("{change, number, change} against last year", { change: SOLAR_CHANGE }),
        },
        trend: DAILY_SOLAR.map((day) => day.thisYear),
        trendLabel: t("Solar production per day, March 1 to 28"),
        trendVariant: "bar",
      })
    );
}
