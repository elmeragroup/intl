// The value formats the overview's charts and key figures share, as Fuse's chart formatter takes them.
import type { formatChartValue } from "@elmeragroup/fuse-effect/chart";

/** A value format Fuse's charts and Sparklines take. */
export type ChartValueFormat = NonNullable<Parameters<typeof formatChartValue>[1]>;

/** Energy in megawatt-hours, one fraction digit. */
export const MWH = {
  preset: "energy",
  unit: "MWh",
  maximumFractionDigits: 1,
} as const satisfies ChartValueFormat;

/** A spot price in øre per kWh, VAT excluded, one fraction digit. */
export const SPOT = {
  preset: "unit-price",
  currency: "NOK",
  minor: true,
  vat: "excluded",
  maximumFractionDigits: 1,
} as const satisfies ChartValueFormat;

/** Whole kroner, under the locale's narrow symbol. */
export const KR = {
  style: "currency",
  currency: "NOK",
  currencyDisplay: "narrowSymbol",
  maximumFractionDigits: 0,
} as const satisfies ChartValueFormat;
