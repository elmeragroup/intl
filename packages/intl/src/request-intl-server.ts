// Server-only: the per-request instance React Server Components read, from the request config the host's build plugin
// resolves. One `React.cache` for the request, shared by `/server`'s `getIntl` and the react-server `<T>`; a module of
// its own, so `<T>` reads it with the hooks only `<T>` reads (`IntlHooks`) while `/server` exports it as the public
// `IntlInstance`, and neither entry exports the other's type.
import { cache } from "react";

// The package's own specifier, not `./request-config`: it stays an import in the build, so the host's bundler resolves
// it by export condition. Under `react-server` it reaches the app's request module through the alias the host's build
// plugin sets (Next: withIntl's `turbopack.resolveAlias`); client and SSR code get the stub, whose error names the
// cause. A relative import would be bundled in, and the stub would always win.
import requestConfig from "@elmeragroup/intl/internal/request-config";

import type { IntlHooks } from "./intl";
import { createIntlHooks } from "./intl";

/**
 * The current request's instance, with the hooks `<T>` reads. Layouts and pages render in parallel, and actions and
 * route handlers load no layout, so each reader resolves it here; `React.cache` shares one instance within a render.
 *
 * @returns The request's instance.
 * @throws When the host has no request config (no `withIntl` in next.config): a setup defect, not a request failure.
 */
export const getRequestIntl: () => Promise<IntlHooks> = /* @__PURE__ */ cache(async (): Promise<IntlHooks> =>
  createIntlHooks(await requestConfig())
);
