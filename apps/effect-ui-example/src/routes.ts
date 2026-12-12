// The portal's URLs: effect/ui's route union, which the server resolves each request against (server.ts), the server's
// `Router.static` and the browser's `BrowserRouter` both parse, and every link prints. A path no page owns is the
// catch-all `NotFound`, which the server answers with a 404.
import * as Route from "effect/ui/Route";

/** Every page of the portal, by tag, and the catch-all for every other path. */
export const AppRoutes = Route.union({
  Overview: Route.make("/"),
  MeteringPoints: Route.make("/metering-points"),
  Invoices: Route.make("/invoices"),
  Settings: Route.make("/settings"),
  NotFound: Route.make("/*"),
});

/** A route value: one page, or the catch-all. */
export type AppRoute = typeof AppRoutes.Type;
