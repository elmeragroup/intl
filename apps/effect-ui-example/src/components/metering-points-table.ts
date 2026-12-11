// The metering points' table, ported from Fuse's app-shell block (metering-points-page.tsx at Fuse af6cd60a), as both
// React examples' MeteringPointsTable renders it: Fuse's DataTable of all 480 points with a search box, a
// DataTableFilter bar over price area, status, contract and annual use, sortable columns and pages. Each row carries a
// Sparkline of its last 30 days. The count of matching points is an ICU plural.
//
// One derivation (`matchingPoints`) gives the rows the search and the applied filters keep and the bar's facets among
// them: the count, the year's total and the table's rows all read it, so none can disagree with another. The table's
// and the bar's definitions are built for the page's language (`definitionsFor`), and `update` reads the same ones the
// view does. The search, an applied filter and Clear are each one row-set transition (`withRows`), which tells the
// table with Fuse's `FiltersApplied` in the same update, so it goes back to its first page. The Model holds the table's
// and the filter's state and the query: data, never text. Start's row selection, its bulk reminder and its CSV export
// are not ported.
import * as Schema from "effect/Schema";
import type * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import * as UiSchema from "effect/ui/UiSchema";
import * as UiStruct from "effect/ui/UiStruct";
import type * as View from "effect/ui/View";

import { Badge } from "@elmeragroup/fuse-effect/badge";
import { Button } from "@elmeragroup/fuse-effect/button";
import { Sparkline } from "@elmeragroup/fuse-effect/chart";
import * as DataTable from "@elmeragroup/fuse-effect/data-table";
import * as DataTableFilter from "@elmeragroup/fuse-effect/data-table-filter";
import { Empty } from "@elmeragroup/fuse-effect/empty";
import { Circle, Contract, Lightning, MagnifyingGlass, MapPin } from "@elmeragroup/fuse-effect/icons";
import { SearchField } from "@elmeragroup/fuse-effect/search-field";
import type { IntlConfig } from "@elmeragroup/intl/core";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";
import type { IntlProvider } from "@elmeragroup/intl/ui";

import { CONTRACT_TYPES, PRICE_AREAS } from "../data/market.ts";
import { METERING_POINTS, METERING_POINT_STATUSES, last30Days } from "../data/metering-points.ts";
import type { MeteringPoint, MeteringPointStatus } from "../data/metering-points.ts";
import { fuseLocale } from "../intl/locale.ts";
import { CONTRACT_LABELS, PRICE_AREA_NAMES, STATUS_LABELS } from "../intl/messages.ts";
import { APP_PAGE_BY_ID } from "./app-config.ts";

const PAGE = APP_PAGE_BY_ID.MeteringPoints;

// Each status's badge tone.
const STATUS_BADGES = {
  active: "soft-success",
  onboarding: "soft-info",
  "moving-out": "soft-warning",
  disconnected: "muted",
} as const satisfies Readonly<Record<MeteringPointStatus, string>>;

const KWH = { preset: "energy", unit: "kWh", maximumFractionDigits: 1 } as const;

// The table's and the filter bar's definitions in the language of the page's intl: what `update` and the view read
// alike, so a label Fuse's filter reducer reads (Back in the add menu searches by a field's label) is the one the bar
// shows. A column's name is its header's text and accessible name; a field's label is its chip's and its menu row's.
// The bar filters on price area, status and contract as lists of values, and on annual use as a range.
function definitionsFor(intl: IntlConfig) {
  const { t } = intlOf(intl);
  const table = DataTable.define<MeteringPoint>()({
    getRowId: (point) => point.id,
    columns: [
      { id: "customer", name: t("Customer"), header: DataTable.sortHeader },
      { id: "id", name: t("Metering point"), sortable: false },
      { id: "priceArea", name: t("Area"), cell: DataTable.text(), header: DataTable.sortHeader },
      { id: "status", name: t("Status"), sortable: false },
      { id: "contract", name: t("Contract"), sortable: false },
      { id: "annualKwh", name: t("Annual use (kWh)"), header: DataTable.sortHeader },
      { id: "last30Days", name: t("Last 30 days"), accessor: () => null, sortable: false },
    ],
    sorting: { removal: false },
    pagination: {},
  });
  const fields = DataTableFilter.fields<MeteringPoint>()({
    priceArea: {
      kind: "option",
      label: t("Price area"),
      icon: MapPin,
      options: PRICE_AREAS.map((area) => ({
        value: area,
        label: t("{area} {name}", { area, name: t.from(PRICE_AREA_NAMES[area]) }),
      })),
    },
    status: {
      kind: "option",
      label: t("Status"),
      icon: Circle,
      options: METERING_POINT_STATUSES.map((status) => ({
        value: status,
        label: t.from(STATUS_LABELS[status]),
      })),
      order: "count",
    },
    contract: {
      kind: "option",
      label: t("Contract"),
      icon: Contract,
      options: CONTRACT_TYPES.map((contract) => ({
        value: contract,
        label: t.from(CONTRACT_LABELS[contract]),
      })),
    },
    annualKwh: {
      kind: "number",
      label: t("Annual use, kWh"),
      icon: Lightning,
      format: { maximumFractionDigits: 0 },
      step: 500,
    },
  });

  return { table, fields };
}

/** The table's and the filter bar's definitions, in one language. */
type PointsDefinitions = ReturnType<typeof definitionsFor>;

// The search's words, lowercased in the page's language.
function searchWords(query: string, locale: string): ReadonlyArray<string> {
  return query
    .trim()
    .toLocaleLowerCase(locale)
    .split(/\s+/u)
    .filter((word) => word !== "");
}

// The points whose name, address, city or id holds every word of the search.
function searched(query: string, locale: string): ReadonlyArray<MeteringPoint> {
  const words = searchWords(query, locale);

  return words.length === 0
    ? METERING_POINTS
    : METERING_POINTS.filter((point) => {
        const haystack = `${point.customer} ${point.address} ${point.city} ${point.id}`.toLocaleLowerCase(
          locale
        );

        return words.every((word) => haystack.includes(word));
      });
}

// The rows the search and the applied filters keep, and the bar's facets among the rows the search keeps: the one
// derivation the count, the year's total, the table and the bar read.
function matchingPoints(
  fields: PointsDefinitions["fields"],
  query: string,
  filter: DataTableFilter.State,
  locale: string
): DataTableFilter.Snapshot<MeteringPoint> {
  return DataTableFilter.derive(fields, searched(query, locale), filter);
}

/** The table's state, the filter bar's and the search: what a row-set transition changes together. */
type RowSet = {
  readonly table: DataTable.State;
  readonly filter: DataTableFilter.State;
  readonly query: string;
};

// A new row set: the search and the filter as given, and the table told so with Fuse's `FiltersApplied`, which sends a
// client-paged table to its first page; the rest of the Model as it was. Fuse's reducer reads only the table's paging
// for it, never the rows, so the source is the points as they are and this derives no rows or facets: the view derives
// them once.
function withRows<Model extends RowSet>(
  current: Model,
  intl: IntlConfig,
  query: string,
  filter: DataTableFilter.State
): Model {
  const { table } = definitionsFor(intl);

  return {
    ...current,
    query,
    filter,
    table: DataTable.update(
      table,
      { data: METERING_POINTS },
      current.table,
      DataTable.Intent.FiltersApplied()
    ),
  };
}

const PointsMessage = UiSchema.TaggedEnum({
  Table: { intent: DataTable.Intent },
  Filter: { intent: DataTableFilter.Intent },
  Searched: { query: Schema.String },
  ClearedAll: {},
});

// The table. Unexported: its inferred type names the filter state's value type, which fuse-effect does not export
// (TS2883), so it is mounted through `MeteringPointsTable`, whose type names only public types.
const Table = Html.component({
  name: "MeteringPointsTable",
  model: Schema.Struct({
    table: DataTable.State,
    filter: DataTableFilter.State,
    query: Schema.String,
  }),
  message: PointsMessage,
  reads: { intl: IntlKey },
  // What Back and Forward bring back: what the visitor chose to see (the search, the applied filters, the sorting and
  // the page), and none of the overlays over it, which were what the DOM knew: the filter's editor (and the draft it
  // held, which was never applied) and the table's menus restore closed, so nothing reopens and takes focus from the
  // page's heading.
  restore: (model) =>
    UiStruct.evolve(model, {
      filter: (filter) => ({ ...filter, open: null }),
      table: (table) => ({ ...table, pageSizeOpen: null, columnToggleOpen: null, rowActionsOpen: null }),
    }),
}).make({
  // Customers A to Z; 25 a page; no filter applied.
  init: () => ({
    table: { ...DataTable.makeState({ pageSize: 25 }), sorting: [{ id: "customer", desc: false }] },
    filter: { filters: [], open: null },
    query: "",
  }),
  update: {
    Table: ($, { intent }) => {
      const { table, fields } = definitionsFor($.reads.intl);
      const { rows } = matchingPoints(fields, $.model.query, $.model.filter, $.reads.intl.locale);

      return $.evolve({ table: (state) => DataTable.update(table, { data: rows }, state, intent) });
    },
    // An edit the bar has not applied yet (an open editor's draft) changes only the bar; an applied one is a new row
    // set.
    Filter: ($, { intent }) => {
      const { fields } = definitionsFor($.reads.intl);
      const { state, applied } = DataTableFilter.update(fields, $.model.filter, intent);

      return applied
        ? $.set(withRows($.model, $.reads.intl, $.model.query, state))
        : $.evolve({ filter: () => state });
    },
    Searched: ($, { query }) => $.set(withRows($.model, $.reads.intl, query, $.model.filter)),
    ClearedAll: ($) => $.set(withRows($.model, $.reads.intl, "", { filters: [], open: null })),
  },
  view: (h, model) => {
    const intl = h.reads.intl;
    const { t, format } = intlOf(intl);
    const locale = fuseLocale(intl.locale);
    const { table: definition, fields } = definitionsFor(intl);
    const matching = matchingPoints(fields, model.query, model.filter, intl.locale);
    const snapshot = DataTable.derive(definition, { data: matching.rows }, model.table);
    const annualKwh = matching.rows.reduce((total, point) => total + point.annualKwh, 0);
    const count = matching.rows.length;
    const total = METERING_POINTS.length;

    return DataTableFilter.view(
      h,
      {
        fields,
        state: model.filter,
        facets: matching.facets,
        toMsg: (intent) => PointsMessage.Filter({ intent }),
      },
      (filter) =>
        h.div.class("md:px-6 flex min-w-0 flex-col gap-3 px-4 pt-2 pb-8").children(
          // One row at every width: the search takes the room on a phone, the chips on desktop.
          h.div.class("flex items-center gap-2").children(
            h.div.class("min-w-0 flex-2 min-[48rem]:w-72 min-[48rem]:flex-none").children(
              SearchField(h, {
                key: "points-search",
                label: t("Search metering points"),
                labelHidden: true,
                props: { value: model.query },
                element: h.input.attr("placeholder", t("Name, address or metering point")),
                onUpdate: ({ value }) => PointsMessage.Searched({ query: value }),
                onClear: () => PointsMessage.Searched({ query: "" }),
                locale,
              })
            ),
            h.div.class("min-w-0 flex-1").children(filter.bar({ label: t("Metering point filters") }))
          ),
          h.p
            .attr("role", "status")
            .class("text-sm text-muted-foreground tabular-nums")
            .children(
              count === total
                ? t("{count, plural, one {# metering point} other {# metering points}}", { count: total })
                : t("{count, plural, one {# metering point} other {# metering points}} of {total, number}", {
                    count,
                    total,
                  }),
              " ",
              h.span.children(
                t("· {annual} kWh a year", {
                  annual: format.number(annualKwh, { maximumFractionDigits: 0 }),
                })
              )
            ),
          DataTable.view(
            h,
            {
              definition,
              snapshot,
              toMsg: (intent) => PointsMessage.Table({ intent }),
              cells: {
                // The customer and where the point is: one message, so a translator orders the address and the
                // translated price area.
                customer: (cell, { row }) =>
                  cell.span.class("flex min-w-0 flex-col").children(
                    cell.span.class("font-medium truncate").children(row.customer),
                    cell.span.class("text-xs truncate text-muted-foreground").children(
                      t("{address}, {city} · {area}", {
                        address: row.address,
                        city: row.city,
                        area: t.from(PRICE_AREA_NAMES[row.priceArea]),
                      })
                    )
                  ),
                id: (cell, { row }) =>
                  cell.span.class("text-xs font-mono text-muted-foreground tabular-nums").children(row.id),
                status: (cell, { row }) =>
                  Badge(cell, { size: "sm", variant: STATUS_BADGES[row.status] }).children(
                    t.from(STATUS_LABELS[row.status])
                  ),
                contract: (cell, { row }) => cell.span.children(t.from(CONTRACT_LABELS[row.contract])),
                // Amounts line up on their last digit.
                annualKwh: (cell, { row }) =>
                  cell.span
                    .class("block text-right tabular-nums")
                    .children(format.number(row.annualKwh, { maximumFractionDigits: 0 })),
                last30Days: (cell, { row }) =>
                  Sparkline(cell, {
                    label: t("Consumption per day, last 30 days, {customer}", { customer: row.customer }),
                    data: last30Days(row),
                    format: KWH,
                    locale,
                    emphasis: "last",
                    hover: "none",
                  }).class("h-7 w-28"),
              },
            },
            (parts) =>
              h.div.class("flex flex-col gap-4").children(
                parts.content({
                  label: t.from(PAGE.label),
                  empty: Empty.Root(h).children(
                    Empty.Header(h).children(
                      Empty.Media(h, { variant: "icon" }).children(MagnifyingGlass(h)),
                      Empty.Title(h).children(t("No metering points match")),
                      Empty.Description(h).children(t("Try another name or address, or take a filter away."))
                    ),
                    Empty.Content(h).children(
                      Button(h, { variant: "outline" })
                        .on("click", PointsMessage.ClearedAll())
                        .children(t("Clear search and filters"))
                    )
                  ),
                }),
                parts.pagination({ pageSizes: [10, 25, 50, 100] })
              )
          )
        )
    );
  },
});

/** What mounting the table takes: its key among its siblings. */
export type MeteringPointsTableOptions = {
  readonly key: string;
};

/**
 * Mounts the metering points' table.
 *
 * @param h - The parent's view helper.
 * @param options - The table's key.
 * @returns The table, mounted, which reads the nearest `IntlProvider`.
 */
export const MeteringPointsTable = <Msg>(
  h: Html.H<Msg>,
  options: MeteringPointsTableOptions
): View.Child<Msg, Component.Shared.Of<typeof IntlProvider>> => Table(h, options);
