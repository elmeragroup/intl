// The portal's pages, ported from Fuse's app-shell block (app-config.ts at Fuse af6cd60a). The sidebar, the breadcrumb,
// the command menu and each page's header read the one page list, so a new page shows up in all four at once. Each
// name and description is a msg() descriptor: the component that shows it translates it in the visitor's language.
import { Gauge, Gear, Receipt, SquaresFour } from "@elmeragroup/fuse-effect/icons";
import type { Descriptor } from "@elmeragroup/intl/core";
import { msg } from "@elmeragroup/intl/core";

import { AppRoutes } from "../routes.ts";
import type { AppRoute } from "../routes.ts";

/** One of the sidebar's groups. */
export type AppPageGroup = "portfolio" | "billing" | "account";

/** A page of the app, by its route's tag: every route but the catch-all. */
export type AppPageId = Exclude<AppRoute["_tag"], "NotFound">;

/** One page of the app. */
export type AppPage = {
  readonly id: AppPageId;
  /** The page's path, as its route prints it. */
  readonly href: string;
  /** The page's name in the sidebar, the breadcrumb, its heading and the command menu. */
  readonly label: Descriptor;
  /** One line under the page's heading. */
  readonly description: Descriptor;
  /** The page's icon, one of Fuse's. */
  readonly icon: typeof Gauge;
  readonly group: AppPageGroup;
  /** Extra words the command menu matches, in the visitor's language. */
  readonly keywords: Descriptor;
};

/** The pages by id, each under its own. */
export type AppPagesById = { readonly [Id in AppPageId]: AppPage & { readonly id: Id } };

/** Each page by its id, for the page's own header. */
// Annotated rather than inferred: the inferred type would name the icons' builder type, which fuse-effect keeps internal.
export const APP_PAGE_BY_ID: AppPagesById = {
  Overview: {
    id: "Overview",
    href: AppRoutes.Overview.href(),
    label: msg("Overview"),
    description: msg("Consumption, spot price and invoicing across the portfolio."),
    icon: SquaresFour,
    group: "portfolio",
    keywords: msg("dashboard home key figures", { context: "search words" }),
  },
  MeteringPoints: {
    id: "MeteringPoints",
    href: AppRoutes.MeteringPoints.href(),
    label: msg("Metering points"),
    description: msg("Every point we supply, with its contract and its last 30 days."),
    icon: Gauge,
    group: "portfolio",
    keywords: msg("customers meters gsrn elhub", { context: "search words" }),
  },
  Invoices: {
    id: "Invoices",
    href: AppRoutes.Invoices.href(),
    label: msg("Invoices"),
    description: msg("February's invoices, their payments and what each one charged."),
    icon: Receipt,
    group: "billing",
    keywords: msg("bills payments overdue", { context: "search words" }),
  },
  Settings: {
    id: "Settings",
    href: AppRoutes.Settings.href(),
    label: msg("Settings"),
    description: msg("Your profile, language, invoicing defaults and notifications."),
    icon: Gear,
    group: "account",
    keywords: msg("profile language preferences notifications", { context: "search words" }),
  },
};

/** Every page, in sidebar order; Overview is the home. */
export const APP_PAGES: ReadonlyArray<AppPage> = [
  APP_PAGE_BY_ID.Overview,
  APP_PAGE_BY_ID.MeteringPoints,
  APP_PAGE_BY_ID.Invoices,
  APP_PAGE_BY_ID.Settings,
];

/** The sidebar's groups with their names, in order. */
export const APP_PAGE_GROUPS: ReadonlyArray<{
  readonly id: AppPageGroup;
  readonly label: Descriptor;
  readonly pages: ReadonlyArray<AppPage>;
}> = [
  { id: "portfolio", label: msg("Portfolio"), pages: APP_PAGES.filter((page) => page.group === "portfolio") },
  { id: "billing", label: msg("Billing"), pages: APP_PAGES.filter((page) => page.group === "billing") },
  { id: "account", label: msg("Account"), pages: APP_PAGES.filter((page) => page.group === "account") },
];

/**
 * The page a route shows.
 *
 * @param route - The route the Router holds.
 * @returns The page, or `undefined` for the catch-all, a 404.
 */
export function pageOf(route: AppRoute): AppPage | undefined {
  return route._tag === "NotFound" ? undefined : APP_PAGE_BY_ID[route._tag];
}
