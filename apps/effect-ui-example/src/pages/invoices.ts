// Invoices, ported from Fuse's app-shell block (invoices-page.tsx at Fuse af6cd60a), as Start's invoices route renders
// it: the page's header, February's run as its facts (the billing period, what it charged, when it falls due), and the
// invoices table (src/components/invoices-table.ts), which owns the filter, the table and the Sheet.
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";

import { DescriptionList } from "@elmeragroup/fuse-effect/description-list";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { APP_PAGE_BY_ID } from "../components/app-config.ts";
import { InvoicesTable } from "../components/invoices-table.ts";
import { pageHeader } from "../components/page-header.ts";
import { BILLING_PERIOD, INVOICE_RUN } from "../data/billing.ts";

const PAGE = APP_PAGE_BY_ID.Invoices;

/** The invoices page. */
export const InvoicesPage = Html.component({
  name: "InvoicesPage",
  props: Schema.Struct({ arrived: Schema.Boolean }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { intl: IntlKey },
}).make({
  init: () => null,
  update: {},
  view: (h) => {
    const { t } = intlOf(h.reads.intl);
    const [first] = INVOICE_RUN.dueDates;
    const last = INVOICE_RUN.dueDates.at(-1) ?? first;

    return h.div.children(
      pageHeader(h, {
        title: t.from(PAGE.label),
        description: t.from(PAGE.description),
        arrived: h.props.arrived,
      }),
      // The run's facts are the whole run's, as both React examples show them: the filter narrows the table, not the
      // run.
      h.div.class("md:px-6 px-4 pt-2").children(
        DescriptionList.Root(h).children(
          DescriptionList.Content(h).children(
            DescriptionList.Item(h).children(
              DescriptionList.Term(h).children(t("Billing period")),
              // On the market's calendar: February in Oslo, whatever zone the visitor is in.
              DescriptionList.Details(h).children(
                t("{from, date, marketDayMonth} – {until, date, marketDayMonth}", {
                  from: BILLING_PERIOD.from,
                  until: BILLING_PERIOD.until,
                })
              )
            ),
            DescriptionList.Item(h).children(
              DescriptionList.Term(h).children(t("Invoiced")),
              DescriptionList.Details(h).children(
                t("{count, plural, one {# invoice} other {# invoices}} for {total, number, price}", {
                  count: INVOICE_RUN.count,
                  total: INVOICE_RUN.total,
                })
              )
            ),
            DescriptionList.Item(h).children(
              DescriptionList.Term(h).children(t("Due")),
              DescriptionList.Details(h).children(
                t("Between {first, date, short} and {last, date, short}", { first, last })
              )
            )
          )
        )
      ),
      InvoicesTable(h, { key: "invoices" })
    );
  },
});
