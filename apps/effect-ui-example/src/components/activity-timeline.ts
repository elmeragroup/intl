// The overview's latest activity, ported from Fuse's app-shell block (overview-page.tsx at Fuse af6cd60a): one entry per
// thing that happened, its title and sentence through one message each, so a translator orders its figures and dates,
// and its time measured from the dashboard's moment. An instant (an alert's peak, a due date, an entry's time) is in
// the request's zone; a market day (the day readings are for, the day supply starts) is on Oslo's calendar.
import type * as Html from "effect/ui/html/Html";

import { Timeline } from "@elmeragroup/fuse-effect/timeline";
import type { IntlConfig } from "@elmeragroup/intl/core";
import { intlOf } from "@elmeragroup/intl/ui";

import { ACTIVITY } from "../data/activity.ts";
import type { Activity } from "../data/activity.ts";
import { AS_OF } from "../data/power-data.ts";

/** One activity's title and the sentence under it, translated. */
type ActivityText = { readonly title: string; readonly detail: string };

// One sentence per kind of activity.
function activityText(intl: IntlConfig, entry: Activity): ActivityText {
  const { t } = intlOf(intl);

  switch (entry._tag) {
    case "PriceAlert":
      return {
        title: t("Evening price peak in NO1"),
        detail: t(
          "Spot passes {ore, number} øre/kWh at {at, time, hourMinute}. Price alerts went to {customers, plural, one {# customer} other {# customers}}.",
          { ore: entry.ore, at: entry.peakAt, customers: entry.customers }
        ),
      };
    case "Readings":
      return {
        title: t("Readings for {day, date, marketDay} are in", { day: entry.day }),
        detail: t("Elhub delivered a reading for every point we supplied that day."),
      };
    case "MoveIn":
      return {
        title: t("{customers, plural, one {# customer moved in} other {# customers moved in}}", {
          customers: entry.customers,
        }),
        detail: t(
          "Supply starts on {startsOn, date, marketDay} for {later, number} of them, and at once for {now, number}.",
          { startsOn: entry.startsOn, later: entry.later, now: entry.customers - entry.later }
        ),
      };
    case "Payments":
      return {
        title: t("Payments matched"),
        detail: t(
          "{paid, plural, one {# February invoice is paid} other {# February invoices are paid}}. {overdue, plural, one {# is overdue} other {# are overdue}}.",
          { paid: entry.paid, overdue: entry.overdue }
        ),
      };
    case "InvoiceRun":
      return {
        title: t("February invoices sent"),
        detail: t(
          "{invoices, plural, one {# invoice} other {# invoices}}, due {dueOn, date, short}, and {directDebitDueOn, date, short} for direct debit.",
          { invoices: entry.invoices, dueOn: entry.dueOn, directDebitDueOn: entry.directDebitDueOn }
        ),
      };
  }
}

/**
 * The latest activity, newest first.
 *
 * @param h - The view helper.
 * @param intl - The visitor's config, `h.reads.intl`.
 * @returns The timeline.
 */
export function activityTimeline<Msg>(h: Html.H<Msg>, intl: IntlConfig) {
  const { format } = intlOf(intl);

  return Timeline(h, {
    view: (timeline) =>
      timeline.root(h.ol).children(
        ...ACTIVITY.map((entry) => {
          const text = activityText(intl, entry);

          return timeline.item(h.li.key(entry.id)).children(
            timeline.indicator(h.div, { empty: true }),
            timeline.content(h.div).children(
              timeline.title(h.h3).children(text.title),
              // Measured from the dashboard's moment, AS_OF, never the clock.
              timeline.time(h.time, { date: entry.at }).children(format.relativeTime(entry.at, AS_OF)),
              timeline.description(h.div).children(text.detail)
            )
          );
        })
      ),
  });
}
