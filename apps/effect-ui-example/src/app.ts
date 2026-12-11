// The app both sides render: the server to HTML (server.ts), the browser by hydrating that HTML (client.ts). The
// package's recommended setup: the root's props carry the request's config, its view wraps the portal in `IntlProvider`,
// and each reader translates with `intlOf(h.reads.intl)` where it renders. Models hold data and tags, never translated
// text. The root holds the route effect/ui's Router delivers, and the shell (the sidebar, the header, the command and
// user menus) stays mounted around the page it shows, so the shell keeps its state while the pages change. The root's
// `ready` prop is the app's one readiness source: false from the server and through hydration, true once the client
// has adopted the page (client.ts), and the fieldset around the app disables every control until then.
import * as Schema from "effect/Schema";
import * as Head from "effect/ui/Head";
import * as Html from "effect/ui/html/Html";
import * as HtmlHead from "effect/ui/html/HtmlHead";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";

import { LocaleProvider } from "@elmeragroup/fuse-effect/locale-provider";
import { IntlConfigSchema, IntlProvider, intlOf } from "@elmeragroup/intl/ui";

import { pageOf } from "./components/app-config.ts";
import { AppShell } from "./components/app-shell.ts";
import { PlatformSchema } from "./data/platform.ts";
import { fuseLocale } from "./intl/locale.ts";
import { InvoicesPage } from "./pages/invoices.ts";
import { MeteringPointsPage } from "./pages/metering-points.ts";
import { NotFoundPage } from "./pages/not-found.ts";
import { OverviewPage } from "./pages/overview.ts";
import { SettingsPage } from "./pages/settings.ts";
import { AppRoutes } from "./routes.ts";

const AppMessage = UiSchema.TaggedEnum({ Navigated: { route: AppRoutes } });

/**
 * The app root: the route, the request's config (`IntlConfigSchema` keeps the catalog and `formats` out of the SSR
 * state), whether the visitor left the sidebar open, the visitor's platform, which the server read from the request's
 * User-Agent, and whether the client runs the page, in its props; the provider around its view; the document's title
 * and `lang` from its `head`.
 */
export const App = Html.component({
  name: "App",
  props: Schema.Struct({
    route: AppRoutes,
    intl: IntlConfigSchema,
    sidebarOpen: Schema.Boolean,
    platform: PlatformSchema,
    // Whether the client runs the page: `false` from the server and through hydration, so both render the same
    // markup; client.ts sets it once `root.adopted` completes, when every instance has adopted the server's nodes.
    ready: Schema.Boolean,
  }),
  // `arrivals` counts the client navigations, which the server and the first client render both start at 0, so the
  // hydrated page is the server's: only a page a navigation led to marks its heading to take focus (page-header.ts).
  model: Schema.Struct({ route: AppRoutes, arrivals: Schema.Int }),
  message: AppMessage,
}).make({
  init: ($) => ({ route: $.props.route, arrivals: 0 }),
  update: {
    Navigated: ($, { route }) => $.evolve({ route: () => route, arrivals: (arrivals) => arrivals + 1 }),
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoutes, model.route, (route) => AppMessage.Navigated({ route })),
  ],
  // The page's name, then the app's: one message, so a translator orders the two. A path no page owns is "Not found".
  head: ({ props, model }) => {
    const { t } = intlOf(props.intl);
    const page = pageOf(model.route);

    return [
      Head.title(
        t("{page} · Back office", { page: page === undefined ? t("Not found") : t.from(page.label) })
      ),
      HtmlHead.lang(props.intl.locale),
    ];
  },
  view: (h, { route, arrivals }) => {
    const props = { arrived: arrivals > 0 };
    // Keyed by the route's tag, so each page mounts afresh and opens at its top, as a new document would.
    const page = (() => {
      switch (route._tag) {
        case "Overview":
          return OverviewPage(h, { key: route._tag, props });
        case "MeteringPoints":
          return MeteringPointsPage(h, { key: route._tag, props });
        case "Invoices":
          return InvoicesPage(h, { key: route._tag, props });
        case "Settings":
          return SettingsPage(h, { key: route._tag, props });
        case "NotFound":
          return NotFoundPage(h, { key: route._tag, props });
      }
    })();

    const { intl } = h.props;

    // The one place readiness is read: a fieldset disables every button, input and select inside it, Fuse's own
    // included (the sidebar's toggles, the menus' triggers, the tables' sorting, filters and pagination, the charts'
    // toggles), while links stay usable, so a click or keystroke made before the client runs is never lost on a control
    // with no handler yet. `contents` keeps it out of the layout; `group/ready` lets the shell show its narrow screen's
    // page links while it is disabled.
    return h.fieldset
      .class("group/ready contents")
      .attr("disabled", h.props.ready ? undefined : "")
      .children(
        IntlProvider(h, {
          props: intl,
          view: () =>
            LocaleProvider(h, {
              props: { locale: fuseLocale(intl.locale), timeZone: intl.timeZone },
              view: () =>
                AppShell(h, {
                  key: "shell",
                  props: { route, sidebarOpen: h.props.sidebarOpen, platform: h.props.platform },
                  slots: { page },
                }),
            }),
        })
      );
  },
});
