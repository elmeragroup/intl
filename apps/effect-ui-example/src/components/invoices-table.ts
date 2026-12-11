// February's invoices as a table, ported from Fuse's app-shell block (invoices-page.tsx at Fuse af6cd60a) with the
// boundary both React examples draw, their `InvoicesTable`: the route renders the page's header and the run's facts,
// and this owns what a visitor does with the invoices: the status filter, the table's sorting and pages, and the Sheet
// with one invoice's lines, VAT and payment (invoice-detail.ts). A row press opens the Sheet; the invoice number is a
// button, so a keyboard reaches what the press does. The Model holds the table's state, the filter, and the opened
// invoice's number: data, never text.
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import * as UiSchema from "effect/ui/UiSchema";
import * as UiStruct from "effect/ui/UiStruct";

import { Button } from "@elmeragroup/fuse-effect/button";
import * as DataTable from "@elmeragroup/fuse-effect/data-table";
import { Sheet } from "@elmeragroup/fuse-effect/sheet";
import { ToggleGroup } from "@elmeragroup/fuse-effect/toggle-group";
import type { IntlConfig } from "@elmeragroup/intl/core";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { INVOICE_RUN, INVOICES } from "../data/billing.ts";
import type { Invoice } from "../data/billing.ts";
import { INVOICE_STATE_LABELS } from "../intl/messages.ts";
import { invoiceDetail } from "./invoice-detail.ts";
import { invoiceStateBadge } from "./invoice-state-badge.ts";

// The status filter's choices: every invoice, or one state.
const SHOWS = ["all", "Open", "Overdue", "Paid", "Credited"] as const;
const ShowSchema = Schema.Literals(SHOWS);
type Show = typeof ShowSchema.Type;

// How many invoices a choice shows, from the run's facts.
function countOf(choice: Show): number {
  return choice === "all" ? INVOICE_RUN.count : INVOICE_RUN.stateCounts[choice];
}

// The invoices a choice shows.
function rowsOf(choice: Show): ReadonlyArray<Invoice> {
  return INVOICES.filter((invoice) => choice === "all" || invoice.state._tag === choice);
}

// The table's columns and features in the language of the page's intl, what `update` and the view read alike. A
// column's name is its header's text and accessible name.
function definitionFor(intl: IntlConfig) {
  const { t } = intlOf(intl);

  return DataTable.define<Invoice>()({
    getRowId: (invoice) => invoice.number,
    columns: [
      { id: "number", name: t("Invoice") },
      { id: "customer", name: t("Customer"), cell: DataTable.text(), header: DataTable.sortHeader },
      { id: "state", name: t("Status"), accessor: (invoice) => invoice.state._tag, sortable: false },
      { id: "dueOn", name: t("Due"), header: DataTable.sortHeader },
      {
        id: "total",
        name: t("Amount"),
        cell: DataTable.currency("NOK", { currencyDisplay: "narrowSymbol" }),
        header: DataTable.sortHeader,
      },
    ],
    sorting: { removal: false },
    pagination: {},
  });
}

const InvoicesMessage = UiSchema.TaggedEnum({
  Table: { intent: DataTable.Intent },
  Showed: { value: Schema.Array(Schema.String) },
  Opened: { number: Schema.String },
  ClosedSheet: {},
});

/** February's invoices: the status filter, the table and the Sheet. */
export const InvoicesTable = Html.component({
  name: "InvoicesTable",
  model: Schema.Struct({
    table: DataTable.State,
    show: ShowSchema,
    // The opened invoice, kept while the Sheet animates out so its content does not empty first.
    opened: Schema.NullOr(Schema.String),
    sheetOpen: Schema.Boolean,
  }),
  message: InvoicesMessage,
  reads: { intl: IntlKey },
  // What Back and Forward bring back: what the visitor chose to see (the filter, the sorting, the page and its size),
  // and none of the overlays over it, which were what the DOM knew: the Sheet and the table's menus restore closed, so
  // nothing reopens and takes focus from the page's heading.
  restore: (model) =>
    UiStruct.evolve(model, {
      opened: null,
      sheetOpen: false,
      table: (table) => ({ ...table, pageSizeOpen: null, columnToggleOpen: null, rowActionsOpen: null }),
    }),
}).make({
  // Due dates first, as the block sorts them; 25 a page.
  init: () => ({
    table: { ...DataTable.makeState({ pageSize: 25 }), sorting: [{ id: "dueOn", desc: false }] },
    show: "all" as const,
    opened: null,
    sheetOpen: false,
  }),
  update: {
    Table: ($, { intent }) =>
      $.evolve({
        table: (table) =>
          DataTable.update(definitionFor($.reads.intl), { data: rowsOf($.model.show) }, table, intent),
      }),
    // A choice is a new row set, so the table hears Fuse's `FiltersApplied` in the same update, which sends a
    // client-paged table to its first page: a page that only the last choice had would show nothing, or rows the new
    // choice does not hold.
    Showed: ($, { value }) => {
      const show = SHOWS.find((choice) => choice === value[0]);

      return show === undefined
        ? $.model
        : $.evolve({
            show: () => show,
            table: (table) =>
              DataTable.update(
                definitionFor($.reads.intl),
                { data: rowsOf(show) },
                table,
                DataTable.Intent.FiltersApplied()
              ),
          });
    },
    Opened: ($, { number }) => $.evolve({ opened: () => number, sheetOpen: () => true }),
    ClosedSheet: ($) => $.evolve({ sheetOpen: () => false }),
  },
  view: (h, model) => {
    const { t, format } = intlOf(h.reads.intl);
    const definition = definitionFor(h.reads.intl);
    const rows = rowsOf(model.show);
    const snapshot = DataTable.derive(definition, { data: rows }, model.table);
    const opened = INVOICES.find((invoice) => invoice.number === model.opened);

    return h.div.children(
      h.div.class("md:px-6 flex min-w-0 flex-col gap-3 px-4 pt-2 pb-8").children(
        h.div.class("md:mx-0 md:px-0 -mx-4 overflow-x-auto px-4 py-1").children(
          ToggleGroup(h, {
            props: { value: [model.show], items: SHOWS.map((value) => ({ value })) },
            onEmit: { Toggled: ({ value }) => InvoicesMessage.Showed({ value }) },
            view: (group) =>
              group
                .root(h.div.attr("aria-label", t("Show invoices")))
                .children(
                  SHOWS.map((choice) =>
                    group
                      .item({ element: h.button, value: choice })
                      .children(
                        choice === "all" ? t("All") : t.from(INVOICE_STATE_LABELS[choice]),
                        h.span
                          .class("text-xs text-muted-foreground tabular-nums")
                          .children(format.number(countOf(choice)))
                      )
                  )
                ),
          })
        ),
        DataTable.view(
          h,
          {
            definition,
            snapshot,
            toMsg: (intent) => InvoicesMessage.Table({ intent }),
            onEvent: (event) =>
              event._tag === "RowPressed"
                ? InvoicesMessage.Opened({ number: event.rowId })
                : InvoicesMessage.ClosedSheet(),
            cells: {
              // A link-styled Button keeps Fuse's focus ring and target size; the number reads in mono. It pulls back
              // by its own inline padding, so the number lines up with the column's header.
              number: (cell, { row }) =>
                Button(cell, { variant: "link", size: "xs" })
                  .class("-ms-(--control-px-button-xs)")
                  .on("click", InvoicesMessage.Opened({ number: row.number }))
                  .children(cell.span.class("text-sm font-mono tabular-nums").children(row.number)),
              state: (cell, { row }) =>
                invoiceStateBadge(cell, h.reads.intl, row.state._tag, { _tag: "Name" }),
              // The due date in the app's named format and the configured zone, as intl writes every other date.
              dueOn: (cell, { row }) =>
                cell.span.class("tabular-nums").children(format.dateTime(row.dueOn, "short")),
            },
          },
          (parts) =>
            h.div
              .class("flex flex-col gap-4")
              .children(
                parts.content({ label: t("Invoices"), row: (row) => parts.row(row, { pressable: true }) }),
                parts.pagination({ pageSizes: [10, 25, 50] })
              )
        )
      ),
      Sheet(h, {
        props: { open: model.sheetOpen },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => InvoicesMessage.ClosedSheet(),
          Settled: () => undefined,
          Snapped: () => undefined,
        },
        view: (sheet) =>
          h.div.children(
            sheet.panel(
              { size: "lg" },
              ...(opened === undefined ? [] : invoiceDetail(h, sheet, h.reads.intl, opened))
            )
          ),
      })
    );
  },
});
