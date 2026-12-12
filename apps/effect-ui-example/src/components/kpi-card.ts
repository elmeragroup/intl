// One key figure on the overview, ported from Fuse's app-shell block (kpi-card.tsx at Fuse af6cd60a): a label, the
// value in its unit, how it changed and a Sparkline of how it got there. It translates nothing: Fuse's
// `formatChartValue` writes the value as the charts write theirs, in the locale it is handed, and the page hands it the
// sentence that says how the value changed, translated and formatted by intl.
import type * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";

import { Card } from "@elmeragroup/fuse-effect/card";
import { Sparkline, formatChartValue } from "@elmeragroup/fuse-effect/chart";
import { TrendDown, TrendUp } from "@elmeragroup/fuse-effect/icons";
import type { SupportedLocale } from "@elmeragroup/fuse-effect/locale-provider";

import type { ChartValueFormat } from "./chart-formats.ts";

/** One key figure's content. */
export type KpiCardOptions<Msg> = {
  /** What the figure is, such as "Consumption, March 1–28". */
  readonly label: string;
  readonly value: number;
  /** The value's unit, as the charts take it, which names the value for screen readers. */
  readonly format: ChartValueFormat;
  /** Fuse's locale for the visitor's. */
  readonly locale: SupportedLocale;
  /**
   * A shorter visible figure for a unit whose full label is long, such as "41.9 øre/kWh": one message the page
   * translates and formats whole, so a translator places the number and its unit.
   */
  readonly figure?: string | undefined;
  /** A badge at the card's end, such as the price level. */
  readonly badge?: View.Input<Msg> | undefined;
  /** The change as a fraction, such as -0.031, and the sentence that says it, such as "−3.1% against last year". */
  readonly change?: { readonly value: number; readonly text: string } | undefined;
  /** A line under the value for a figure with no change to show, such as how it was estimated. */
  readonly note?: string | undefined;
  /** The values behind the figure, oldest first; `null` is a gap. */
  readonly trend: ReadonlyArray<number | null>;
  /** The Sparkline's accessible name. */
  readonly trendLabel: string;
  /** How the Sparkline draws: a line by default, bars for daily totals. */
  readonly trendVariant?: "line" | "bar" | "area" | undefined;
};

/**
 * One key figure.
 *
 * @param h - The page's view helper.
 * @param options - The figure, its change and its trend.
 * @returns The card's view.
 */
export function kpiCard<Msg>(h: Html.H<Msg>, options: KpiCardOptions<Msg>) {
  const formatted = formatChartValue(options.value, options.format, { locale: options.locale });
  const Trend = options.change !== undefined && options.change.value < 0 ? TrendDown : TrendUp;

  return Card.Root(h).children(
    Card.Header(h).children(
      Card.Description(h).children(options.label),
      options.badge === undefined ? null : Card.Action(h).children(options.badge)
    ),
    Card.Content(h)
      .class("flex flex-col gap-3")
      .children(
        h.div.class("flex flex-col gap-1").children(
          h.p
            .class("text-2xl font-semibold leading-tight tracking-tight tabular-nums")
            .children(
              h.span.attr("aria-hidden", "true").children(options.figure ?? formatted.text),
              h.span.class("sr-only").children(formatted.spoken)
            ),
          options.change === undefined
            ? null
            : h.p.class("text-xs flex items-start gap-1 text-muted-foreground tabular-nums").children(
                Trend(h).attr("aria-hidden", "true").class("mt-px size-3.5 shrink-0"),
                // One text run beside the icon, so a narrow card wraps the sentence, not its parts.
                h.span.children(options.change.text)
              ),
          options.note === undefined
            ? null
            : h.p.class("text-xs text-muted-foreground").children(options.note)
        ),
        Sparkline(h, {
          label: options.trendLabel,
          data: options.trend,
          format: options.format,
          locale: options.locale,
          variant: options.trendVariant ?? "line",
          emphasis: "last",
          hover: "none",
        }).class("h-10 w-full")
      )
  );
}
