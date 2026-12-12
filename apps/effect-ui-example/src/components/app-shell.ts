// The app's frame, ported from Fuse's app-shell block (app-shell.tsx, app-sidebar.tsx and app-header.tsx at Fuse
// af6cd60a): Fuse's locale for its own strings, a skip link, the sidebar with the pages in their groups, and the inset
// panel with the header (the sidebar toggle, a breadcrumb to the current page, the command menu's button and the user
// menu) above the page the root passes in its `page` slot. The root mounts it once, so the desktop rail keeps its state
// while the pages change. What belongs to one page does not: on every navigation, a link's, a pick's or the browser's
// Back and Forward alike, the shell's one reset policy (`Navigated`) closes the command menu, the account menu and the
// narrow screen's sidebar Sheet, and the page's scroll container, keyed by the page, mounts again at its top, where
// the new page's heading takes focus (page-header.ts).
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as UiStruct from "effect/ui/UiStruct";

import { Breadcrumb } from "@elmeragroup/fuse-effect/breadcrumb";
import { Lightning } from "@elmeragroup/fuse-effect/icons";
import { Separator } from "@elmeragroup/fuse-effect/separator";
import { Sidebar } from "@elmeragroup/fuse-effect/sidebar";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { INVOICE_RUN } from "../data/billing.ts";
import { PlatformSchema } from "../data/platform.ts";
import { SIDEBAR_COOKIE } from "../intl/locale.ts";
import { AppRoutes } from "../routes.ts";
import { APP_PAGES, APP_PAGE_BY_ID, APP_PAGE_GROUPS, pageOf } from "./app-config.ts";
import type { AppPage } from "./app-config.ts";
import { CommandMenu } from "./command-menu.ts";
import { UserMenu } from "./user-menu.ts";

// The page's content, which the skip link moves to: its id, the target of the link as the server renders it, and its
// ref, which the hydrated shell focuses.
const CONTENT_ID = "app-content";
const CONTENT_REF = Html.ref("AppContent", "div");

const ONE_YEAR_IN_SECONDS = 60 * 60 * 24 * 365;

/**
 * Remember the sidebar's state for the next request's first paint. Fuse also writes its own `sidebar:state` cookie,
 * which every app on the host shares; the server reads only this one, named for the app.
 */
const RememberSidebar = Command.make("RememberSidebar", { args: { open: Schema.Boolean } }, ({ open }) =>
  Effect.sync(() => {
    document.cookie = `${SIDEBAR_COOKIE}=${String(open)}; Path=/; Max-Age=${String(ONE_YEAR_IN_SECONDS)}; SameSite=Lax`;
  }).pipe(Effect.as(Component.noop))
);

// The page's overlays (the Model's fields after `open`), all closed: as the shell starts, restores and navigates.
const CLOSED = { openMobile: false, tooltip: null, commandOpen: false, accountOpen: false } as const;

const ShellMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean },
  ToggledMobile: { open: Schema.Boolean },
  ToggledTooltip: { key: Schema.NullOr(Schema.String) },
  RequestedCommandMenu: { open: Schema.Boolean },
  RequestedAccountMenu: { open: Schema.Boolean },
  Navigated: {},
  SkippedToContent: {},
  FocusedContent: {},
});

/** The frame around every page. */
export const AppShell = Html.component({
  name: "AppShell",
  props: Schema.Struct({ route: AppRoutes, sidebarOpen: Schema.Boolean, platform: PlatformSchema }),
  model: Schema.Struct({
    // The desktop rail, which the visitor's choice keeps across pages and loads.
    open: Schema.Boolean,
    // What belongs to one page, each closed on every navigation: the narrow screen's Sheet, the rail's tooltip, the
    // command menu and the account menu.
    openMobile: Schema.Boolean,
    tooltip: Schema.NullOr(Schema.String),
    commandOpen: Schema.Boolean,
    accountOpen: Schema.Boolean,
  }),
  message: ShellMessage,
  reads: { intl: IntlKey },
  slots: ["page"],
  // What a reload of a pushed entry brings back: the rail as it was, and none of the page's overlays.
  restore: (model) => UiStruct.evolve(model, CLOSED),
}).make({
  init: ($) => ({ open: $.props.sidebarOpen, ...CLOSED }),
  update: {
    Toggled: ($, { open }) => $.evolve({ open: () => open }).run(RememberSidebar.make({ open })),
    ToggledMobile: ($, { open }) => $.evolve({ openMobile: () => open }),
    ToggledTooltip: ($, { key }) => $.evolve({ tooltip: () => key }),
    RequestedCommandMenu: ($, { open }) => $.evolve({ commandOpen: () => open }),
    RequestedAccountMenu: ($, { open }) => $.evolve({ accountOpen: () => open }),
    // The navigation reset: in the flush that shows the new page, every overlay of the page it left closes, so none
    // covers the page it led to, or holds focus away from its heading. The desktop rail stays as the visitor left it.
    Navigated: ($) => $.evolve(CLOSED),
    // The skip link, once the shell runs: focus moves into the page's content and history stays as it was. The
    // browser's own fragment navigation would add an entry the Router does not know, whose next push overwrites the
    // previous entry's saved state, so Back would bring the page before it back as new.
    SkippedToContent: ($) => $.run(HtmlCommand.focus(CONTENT_REF, () => ShellMessage.FocusedContent())),
    FocusedContent: ($) => $.model,
  },
  subscriptions: ({ props }) => [Router.subscription(AppRoutes, props.route, () => ShellMessage.Navigated())],
  view: (h, model) => {
    const { t, format } = intlOf(h.reads.intl);
    const current = pageOf(h.props.route);
    const groups = APP_PAGE_GROUPS.filter((group) => group.id !== "account");
    const account = APP_PAGE_GROUPS.find((group) => group.id === "account")?.pages ?? [];
    const home = APP_PAGE_BY_ID.Overview;

    return Sidebar(h, {
      props: { open: model.open, openMobile: model.openMobile, tooltip: model.tooltip, bounds: "page" },
      onEmit: {
        Toggled: ({ open }) => ShellMessage.Toggled({ open }),
        ToggledMobile: ({ open }) => ShellMessage.ToggledMobile({ open }),
        ToggledTooltip: ({ key }) => ShellMessage.ToggledTooltip({ key }),
      },
      view: (sidebar) => {
        const label = (page: AppPage) => t.from(page.label);
        // A page's row: its link marked current, with its name as the collapsed rail's tooltip. Overdue invoices
        // are counted, so they get seen: the badge shows the number, and a screen reader reads one plural
        // message in its place, so each language says the count and its noun in its own grammar.
        const pageRow = (page: AppPage) =>
          sidebar.tooltip({ key: page.id, label: label(page) }, (tip) =>
            sidebar.menuItem(h.li).children(
              sidebar
                .menuButton(
                  tip.trigger(
                    h.a
                      .attr("href", page.href)
                      .attr("aria-current", current?.id === page.id ? "page" : undefined)
                  ),
                  { active: current?.id === page.id }
                )
                .children(page.icon(h), h.span.children(label(page))),
              page.id === "Invoices" && INVOICE_RUN.stateCounts.Overdue > 0
                ? sidebar.menuBadge(h.div).children(
                    h.span
                      .attr("aria-hidden", "true")
                      .children(format.number(INVOICE_RUN.stateCounts.Overdue)),
                    h.span.class("sr-only").children(
                      t("{count, plural, one {# overdue invoice} other {# overdue invoices}}", {
                        count: INVOICE_RUN.stateCounts.Overdue,
                      })
                    )
                  )
                : null,
              tip.content
            )
          );

        return sidebar.provider(h.div).children(
          // Hidden until a keyboard reaches it, then a pill over the header's start. Before the client runs it is a plain
          // fragment link, which the browser follows to the content; once it runs, the shell moves focus there itself,
          // with no history entry (`SkippedToContent`).
          h.a
            .attr("href", `#${CONTENT_ID}`)
            .on("click", ShellMessage.SkippedToContent(), { preventDefault: true })
            .class(
              "text-sm font-medium focus-visible:shadow-md sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:top-3 focus-visible:left-3 focus-visible:z-50 focus-visible:rounded-md focus-visible:bg-background focus-visible:px-3 focus-visible:py-2 focus-visible:outline-2 focus-visible:outline-ring"
            )
            .children(t("Skip to content")),
          sidebar.root(
            { collapsible: "icon", variant: "inset" },
            sidebar
              .header(h.div)
              .children(
                sidebar
                  .menu(h.ul)
                  .children(
                    sidebar.tooltip({ key: "home", label: label(home) }, (tip) =>
                      sidebar
                        .menuItem(h.li)
                        .children(
                          sidebar
                            .menuButton(tip.trigger(h.a.attr("href", home.href)), { size: "lg" })
                            .children(
                              h.span
                                .class(
                                  "flex size-8 shrink-0 items-center justify-center rounded-md bg-sidebar-brand text-sidebar-brand-foreground"
                                )
                                .children(Lightning(h, { size: 18 })),
                              h.span
                                .class("leading-tight grid min-w-0 flex-1 text-left")
                                .children(
                                  h.span.class("text-sm font-semibold truncate").children(t("Back office")),
                                  h.span
                                    .class("text-xs truncate text-sidebar-foreground/70")
                                    .children(t("Power retail"))
                                )
                            ),
                          tip.content
                        )
                    )
                  )
              ),
            sidebar
              .content(h.div)
              .children(
                ...groups.map((group) =>
                  sidebar
                    .group(h.div.key(group.id))
                    .children(
                      sidebar.groupLabel(h.div).children(t.from(group.label)),
                      sidebar
                        .groupContent(h.div)
                        .children(sidebar.menu(h.ul).children(...group.pages.map((page) => pageRow(page))))
                    )
                )
              ),
            sidebar
              .footer(h.div)
              .children(sidebar.menu(h.ul).children(...account.map((page) => pageRow(page)))),
            sidebar.rail(h.button)
          ),
          // At every width the inset is a panel of the viewport's height that scrolls its page inside, as a desktop
          // app does, so the document never scrolls: the browser Router has no document position to bring back on
          // Back, and a page a navigation shows opens at its top, its heading in view. From md it sits inside the
          // inset's margin.
          sidebar
            .inset(h.main)
            .class("h-svh md:h-[calc(100svh-(--spacing(4)))] overflow-hidden")
            .children(
              // Above the page's scroll container, so it stays in place at every width.
              h.header
                .class(
                  "md:rounded-t-xl z-10 flex h-14 shrink-0 items-center gap-2 border-b border-border bg-background px-3"
                )
                .children(
                  sidebar.trigger(),
                  Separator(h, { props: { orientation: "vertical" } }).class(
                    "data-vertical:h-4 data-vertical:self-auto"
                  ),
                  Breadcrumb(h, {
                    view: (crumb) =>
                      crumb
                        .root(h.nav)
                        .class("min-w-0")
                        .children(
                          crumb.list(h.ol).children(
                            // The app's name gives way to the page's on a narrow screen.
                            crumb
                              .item(h.li)
                              .class("sm:inline-flex hidden")
                              .children(
                                current?.id === home.id
                                  ? h.span.children(t("Back office"))
                                  : crumb.link(h.a.attr("href", home.href)).children(t("Back office"))
                              ),
                            crumb.separator(h.li).class("sm:inline-flex hidden"),
                            crumb
                              .item(h.li)
                              .children(
                                crumb
                                  .page(h.span)
                                  .children(current === undefined ? t("Not found") : label(current))
                              )
                          )
                        ),
                  }),
                  h.div.class("ml-auto flex items-center gap-2").children(
                    CommandMenu(h, {
                      key: "command-menu",
                      props: { open: model.commandOpen, platform: h.props.platform },
                      onEmit: {
                        RequestedOpen: () => ShellMessage.RequestedCommandMenu({ open: true }),
                        RequestedClose: () => ShellMessage.RequestedCommandMenu({ open: false }),
                      },
                    }),
                    UserMenu(h, {
                      key: "user-menu",
                      props: { open: model.accountOpen },
                      onEmit: {
                        RequestedOpen: () => ShellMessage.RequestedAccountMenu({ open: true }),
                        RequestedClose: () => ShellMessage.RequestedAccountMenu({ open: false }),
                      },
                    })
                  )
                ),
              // A narrow screen's way to every page before the client runs: Fuse hides the rail there, and the button
              // that opens its Sheet waits for the client with every other control. So while the root's fieldset is
              // disabled (app.ts), until the client runs and always with JavaScript off, the sidebar's pages, in its
              // order, show as plain links under the header, which the browser follows as document navigations.
              // Hidden by CSS once the root is ready, never removed, so the hydrated page keeps the server's nodes;
              // while a link holds focus it stays shown, so focus and the visitor's Enter survive adoption, until the
              // page that link leads to focuses its heading. Once ready it lies over the content under the header, out
              // of its flow, so its hiding moves nothing under a pointer.
              h.nav
                .attr("aria-label", t("Pages"))
                .class(
                  "hidden shrink-0 border-b border-border px-3 py-2 group-disabled/ready:max-md:block focus-within:max-md:block group-enabled/ready:absolute group-enabled/ready:inset-x-0 group-enabled/ready:top-14 group-enabled/ready:z-10 group-enabled/ready:bg-background"
                )
                .children(
                  h.ul.class("text-sm flex flex-wrap gap-x-4 gap-y-1").children(
                    ...APP_PAGES.map((page) =>
                      h.li.key(page.id).children(
                        h.a
                          .attr("href", page.href)
                          .attr("aria-current", current?.id === page.id ? "page" : undefined)
                          .class(
                            "font-medium underline-offset-4 hover:underline aria-[current=page]:underline"
                          )
                          .children(label(page))
                      )
                    )
                  )
                ),
              // The page's scroll container, keyed by the page as both React shells key theirs, so each page mounts a new
              // one, which opens at its top, as a new document would.
              h.div
                .key(h.props.route._tag)
                .ref(CONTENT_REF)
                .attr("id", CONTENT_ID)
                .attr("tabindex", "-1")
                .class("min-h-0 overflow-y-auto flex flex-1 flex-col outline-none")
                .children(h.slots.page)
            )
        );
      },
    });
  },
});
