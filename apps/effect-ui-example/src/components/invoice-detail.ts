// One invoice in the invoices table's Sheet (invoices-table.ts), ported from Fuse's app-shell block (invoices-page.tsx
// at Fuse af6cd60a): its customer and contract, its lines, VAT and payment. The Sheet opens on a row's press, in the
// browser, so this renders in the browser only, never on the server, and formats with intl's `format` in the visitor's
// locale and the configured zone, the named formats included.
import type * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";

import { Button } from "@elmeragroup/fuse-effect/button";
import { DescriptionList } from "@elmeragroup/fuse-effect/description-list";
import type { SheetParts } from "@elmeragroup/fuse-effect/sheet";
import {
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRoot,
  TableRow,
} from "@elmeragroup/fuse-effect/table";
import type { IntlConfig } from "@elmeragroup/intl/core";
import { intlOf } from "@elmeragroup/intl/ui";

import type { Invoice, InvoiceLine } from "../data/billing.ts";
import { VAT_RATE } from "../data/market.ts";
import { CONTRACT_LABELS, INVOICE_STATE_LABELS, PRICE_AREA_NAMES } from "../intl/messages.ts";
import { invoiceStateBadge } from "./invoice-state-badge.ts";

// One invoice line: what it charged for, and what it counts.
function lineText<Msg>(h: Html.H<Msg>, intl: IntlConfig, line: InvoiceLine): ReadonlyArray<View.Input<Msg>> {
  const { t } = intlOf(intl);

  switch (line._tag) {
    case "Energy":
      return [
        h.span
          .class("block")
          .children(t("Energy, {contract}", { contract: t.from(CONTRACT_LABELS[line.contract]) })),
        h.span
          .class("text-xs block text-muted-foreground tabular-nums")
          .children(t("{kwh, number} kWh × {price, number} øre", { kwh: line.kwh, price: line.priceOre })),
      ];
    case "MonthlyFee":
      return [h.span.class("block").children(t("Monthly fee"))];
  }
}

/**
 * One invoice in the Sheet: its header, its customer and contract, its lines and what happened to it, and a close
 * button.
 *
 * @param h - The page's view helper.
 * @param sheet - The Sheet's parts.
 * @param intl - The visitor's config, `h.reads.intl`.
 * @param invoice - The invoice.
 * @returns The Sheet's header, body and footer.
 */
export function invoiceDetail<Msg>(
  h: Html.H<Msg>,
  sheet: SheetParts<Msg>,
  intl: IntlConfig,
  invoice: Invoice
) {
  const { t, format } = intlOf(intl);
  const subtotal = invoice.total - invoice.vat;
  const { state } = invoice;
  const item = (term: string, details: View.Input<Msg>) =>
    DescriptionList.Item(h).children(
      DescriptionList.Term(h).children(term),
      DescriptionList.Details(h).children(details)
    );

  return [
    sheet.header(h.div).children(
      h.div
        .class("flex items-center gap-2")
        .children(
          sheet.title(h.h2).children(invoice.number),
          invoiceStateBadge(h, intl, state._tag, { _tag: "Name" })
        ),
      sheet.description(h.p).children(
        t("{customer}, February 2026. {total, number, price} due on {dueOn, date, short}.", {
          customer: invoice.customer,
          total: invoice.total,
          dueOn: invoice.dueOn,
        })
      )
    ),
    sheet.body(h.div).children(
      h.div.class("flex flex-col gap-6").children(
        DescriptionList.Root(h).children(
          DescriptionList.Content(h).children(
            item(
              t("Metering point"),
              h.span.class("font-mono tabular-nums").children(invoice.meteringPointId)
            ),
            item(
              t("Price area"),
              t("{area}, {name}", {
                area: invoice.priceArea,
                name: t.from(PRICE_AREA_NAMES[invoice.priceArea]),
              })
            ),
            item(t("Contract"), t.from(CONTRACT_LABELS[invoice.contract])),
            item(t("Issued"), format.dateTime(invoice.issuedOn, "short")),
            state._tag === "Paid"
              ? item(t.from(INVOICE_STATE_LABELS.Paid), format.dateTime(state.paidOn, "short"))
              : null,
            state._tag === "Credited"
              ? item(t("Credit note"), h.span.class("font-mono").children(state.creditNote))
              : null
          )
        ),
        TableRoot(h).children(
          TableCaption(h).class("sr-only").children(t("Invoice lines")),
          TableHeader(h).children(
            TableRow(h).children(
              TableHead(h).children(t("Line")),
              TableHead(h).class("text-right").children(t("Amount"))
            )
          ),
          TableBody(h).children(
            ...invoice.lines.map((line) =>
              TableRow(h)
                .key(line._tag)
                .children(
                  TableCell(h).children(...lineText(h, intl, line)),
                  TableCell(h)
                    .class("text-right")
                    .children(h.span.class("tabular-nums").children(format.number(line.amount, "price")))
                )
            ),
            TableRow(h).children(
              TableCell(h).children(
                invoice.vat === 0
                  ? t("VAT, not charged in Northern Norway")
                  : t("VAT, {rate, number, percent} of {subtotal, number, price}", {
                      rate: VAT_RATE,
                      subtotal,
                    })
              ),
              TableCell(h)
                .class("text-right")
                .children(h.span.class("tabular-nums").children(format.number(invoice.vat, "price")))
            )
          ),
          TableFooter(h).children(
            TableRow(h).children(
              TableCell(h).children(h.span.class("font-medium").children(t("Total"))),
              TableCell(h)
                .class("text-right")
                .children(
                  h.span.class("font-medium tabular-nums").children(format.number(invoice.total, "price"))
                )
            )
          )
        )
      )
    ),
    // One row from sm; stacked full width on a phone.
    sheet
      .footer(h.div)
      .class("sm:flex-row sm:justify-end")
      .children(Button(h, { variant: "outline", element: sheet.close(h.button).children(t("Close")) })),
  ] as const;
}
