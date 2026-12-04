"use client";
// Client build of `/react`: the translator comes from <IntlProvider>. `react-server.tsx` has the same export list.
// `createIntl`, `useIntl` and `IntlProvider` share react-intl's and use-intl's names on purpose: they match the install
// name, and an app imports ours from this distinct specifier, so the two never meet in one import.
import type { ReactNode } from "react";
import { createContext, use, useMemo } from "react";

// Public types through `/core` (tsdown.config.ts, SELF).
import type { Format, IntlInstance, Translate } from "@elmeragroup/intl/core";

import type { IntlHooks } from "./intl";
import { createIntlHooks, reportToConsole } from "./intl";
import { useLatestRef } from "./latest-ref";
import type { IntlProviderProps, TProps } from "./react-props";
import { renderT } from "./resolve";

export { Plural, Select, Val, type PluralProps, type SelectProps, type ValProps } from "./resolve";
export type { IntlProviderProps, TProps } from "./react-props";
// Through `/core` as well, so `msg`'s `Descriptor` and `createIntl`'s types are named there. The same module at runtime:
// `/core` re-exports the chunk this entry's own `createIntlHooks`, the same function, comes from.
export { createIntl, msg } from "@elmeragroup/intl/core";

// The instance with the hooks `<T>` reads (`IntlHooks`): `useIntl` returns it as the public `IntlInstance`.
const IntlContext = /* @__PURE__ */ createContext<IntlHooks | null>(null);

/**
 * Provide the translator for a subtree. A new `locale`, `catalog`, `timeZone` or `formats` re-creates it in the same
 * render, so a locale switch lands in one commit with whatever server data arrived alongside it.
 *
 * @param props - Locale, catalog, time zone, named styles and children.
 * @returns The provider.
 */
export function IntlProvider({
  locale,
  catalog,
  timeZone,
  formats,
  onError,
  children,
}: IntlProviderProps): ReactNode {
  const latestOnError = useLatestRef(onError);
  const intl = useMemo(
    () =>
      createIntlHooks({
        locale,
        catalog,
        timeZone,
        formats,
        onError: (error, key) => {
          // By truthiness, as in `createIntl`: a JavaScript app's `onError={enabled ? report : null}` gets the default.
          if (latestOnError.current) {
            latestOnError.current(error, key);
          } else {
            reportToConsole(error, key);
          }
        },
      }),
    [locale, catalog, timeZone, formats, latestOnError]
  );

  return <IntlContext value={intl}>{children}</IntlContext>;
}

/**
 * The provided instance with the hooks `<T>` reads.
 *
 * @returns The provided instance.
 * @throws Outside `<IntlProvider>`: a setup defect.
 */
function useIntlHooks(): IntlHooks {
  const intl = use(IntlContext);

  if (!intl) {
    throw new Error("<T>, useT and useIntl need an <IntlProvider> above them");
  }

  return intl;
}

/**
 * The current translator, for code that needs the locale, the formatter or `t.from` (`intl.t("literal")` is extracted).
 *
 * @returns The provided `IntlInstance`.
 * @throws Outside `<IntlProvider>`: a setup defect.
 */
export function useIntl(): IntlInstance {
  return useIntlHooks();
}

/**
 * Translate JSX in place: `<T>Hello <Val name={n} />, read the <a href="/t">terms</a>.</T>`.
 *
 * @param props - The message as children and an optional literal context.
 * @returns The translated content.
 */
export function T({ children, context }: TProps): ReactNode {
  return renderT(useIntlHooks(), children, context, T);
}

/**
 * The current `t`, for client components, sync server components and directive-less shared components.
 *
 * @returns The translate function; bind it where it is called (`const t = useT()`).
 */
export function useT(): Translate {
  return useIntl().t;
}

/**
 * The current formatter, next-intl's `useFormatter()`: dates and times in the provider's zone, named formats from its
 * `formats`.
 *
 * @returns The provided instance's `format`.
 */
export function useFormat(): Format {
  return useIntl().format;
}
