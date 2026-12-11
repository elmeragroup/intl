// The overview's summary of February's invoice run, ported from Fuse's app-shell block (overview-page.tsx at Fuse
// af6cd60a): when it went out, when it falls due, what it charged, the price areas it covers and how many invoices are
// in each state, with a link to the invoices.
import type * as Html from "effect/ui/html/Html";

import { DescriptionList } from "@elmeragroup/fuse-effect/description-list";
import { Link } from "@elmeragroup/fuse-effect/link";
import type { IntlConfig } from "@elmeragroup/intl/core";
import { msg } from "@elmeragroup/intl/core";
import { intlOf } from "@elmeragroup/intl/ui";

import { INVOICE_RUN, INVOICE_STATE_TAGS, INVOICES_ISSUED_ON } from "../data/billing.ts";
import { PRICE_AREAS } from "../data/market.ts";
import { AS_OF } from "../data/power-data.ts";
import { AppRoutes } from "../routes.ts";
import { invoiceStateBadge } from "./invoice-state-badge.ts";

// "Open" the verb, beside the badge for "Open" the state: one English word, two translations, which the context keys
// apart.
const OPEN = msg("Open", { context: "verb" });

/**
 * February's invoice run as the overview sums it up.
 *
 * @param h - The view helper.
 * @param intl - The visitor's config, `h.reads.intl`.
 * @returns The summary's figures and the run's states.
 */
export function invoiceRunSummary<Msg>(h: Html.H<Msg>, intl: IntlConfig) {
  const { t, format } = intlOf(intl);

  return [
    DescriptionList.Root(h).children(
      DescriptionList.Content(h).children(
        DescriptionList.Item(h).children(
          DescriptionList.Term(h).children(t("Sent")),
          // Measured from the dashboard's moment, AS_OF, never the clock.
          DescriptionList.Details(h).children(format.relativeTime(INVOICES_ISSUED_ON, AS_OF))
        ),
        DescriptionList.Item(h).children(
          DescriptionList.Term(h).children(t("Due")),
          // An instant, in the request's zone.
          DescriptionList.Details(h).children(
            t("Due on {dueOn, date, short}", { dueOn: INVOICE_RUN.dueDates[0] })
          )
        ),
        DescriptionList.Item(h).children(
          DescriptionList.Term(h).children(t("Invoiced")),
          DescriptionList.Details(h).children(format.number(INVOICE_RUN.total, "price"))
        ),
        DescriptionList.Item(h).children(
          DescriptionList.Term(h).children(t("Price areas")),
          DescriptionList.Details(h).children(format.list(PRICE_AREAS, { type: "conjunction" }))
        )
      )
    ),
    h.div.class("flex flex-wrap items-center gap-2").children(
      ...INVOICE_STATE_TAGS.map((tag) =>
        invoiceStateBadge(h, intl, tag, { _tag: "Count", count: INVOICE_RUN.stateCounts[tag] }).key(tag)
      ),
      Link(h, { element: h.a.attr("href", AppRoutes.Invoices.href()) })
        .class("ms-auto text-sm")
        .children(t.from(OPEN))
    ),
  ] as const;
}
