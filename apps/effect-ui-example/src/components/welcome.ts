// The overview's welcome, ported from Fuse's app-shell block (overview-page.tsx at Fuse af6cd60a): the signed-in
// customer's overdue invoices as an ICU plural, where their price alerts go as an ICU select, and a sentence that links
// to the invoices.
import type * as Html from "effect/ui/html/Html";

import { Link } from "@elmeragroup/fuse-effect/link";
import type { IntlConfig } from "@elmeragroup/intl/core";
import { intlOf } from "@elmeragroup/intl/ui";

import { INVOICE_RUN } from "../data/billing.ts";
import { SIGNED_IN } from "../data/signed-in.ts";
import { AppRoutes } from "../routes.ts";

/**
 * The welcome's sentences.
 *
 * @param h - The view helper.
 * @param intl - The visitor's config, `h.reads.intl`.
 * @returns The welcome's three sentences.
 */
export function welcome<Msg>(h: Html.H<Msg>, intl: IntlConfig) {
  const { t } = intlOf(intl);

  return [
    h.p.children(
      t(
        "Hello {name}, you have {count, plural, =0 {no overdue invoices} one {# overdue invoice} other {# overdue invoices}}.",
        { name: SIGNED_IN.firstName, count: INVOICE_RUN.stateCounts.Overdue }
      )
    ),
    h.p.children(
      t("Price alerts go to your {channel, select, email {email} sms {phone} other {app}}.", {
        channel: "email",
      })
    ),
    // A link in a sentence needs the sentence's own markup, which `t` does not render: the sentence is the link.
    h.p.children(
      Link(h, { element: h.a.attr("href", AppRoutes.Invoices.href()) }).children(
        t("Review February's invoices before they fall due.")
      )
    ),
  ];
}
