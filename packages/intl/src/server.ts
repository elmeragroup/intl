// Server-only: the per-request IntlInstance React Server Components read, from the request config the host's build
// plugin resolves (src/request-intl-server.ts).

// Public types through `/core` (tsdown.config.ts, SELF).
import type { Format, IntlInstance, Translate } from "@elmeragroup/intl/core";

import { getRequestIntl } from "./request-intl-server";

// `getRequestIntl` itself, widened by its declared type to the public `IntlInstance`: no wrapper at runtime.
/**
 * The current request's translator. Layouts and pages render in parallel, and actions and route handlers load no
 * layout, so each reader resolves it here; `React.cache` shares one instance within a render, the one the server `<T>`
 * reads too.
 *
 * @returns The request's `IntlInstance`.
 * @throws When the host has no request config (no `withIntl` in next.config): a setup defect, not a request failure.
 */
export const getIntl: () => Promise<IntlInstance> = getRequestIntl;

/**
 * The current request's `t`, for async server components (`const t = await getT()`).
 *
 * @returns The request's translate function.
 */
export async function getT(): Promise<Translate> {
  const intl = await getIntl();

  return intl.t;
}

/**
 * The current request's formatter, next-intl's `getFormatter()`, for async server components
 * (`const format = await getFormat()`).
 *
 * @returns The request's `format`.
 */
export async function getFormat(): Promise<Format> {
  const intl = await getIntl();

  return intl.format;
}
