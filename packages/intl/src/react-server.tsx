// react-server build of `/react`: same export list as `react.tsx`, with the translator read from the request.
import type { ReactNode } from "react";
import { use } from "react";

// Public types through `/core`, never a relative path (TS2883; src/ui.ts says why).
import type { Format, IntlInstance, Translate } from "@elmeragroup/intl/core";
// The provider through the client module's own specifier: it stays external in the build, so a server layout
// rendering <IntlProvider> gets a client reference instead of server code calling createContext.
import { IntlProvider as ClientIntlProvider } from "@elmeragroup/intl/internal/react-client";

import type { IntlProviderProps, TProps } from "./react-props";
import { renderT } from "./resolve";
import { getIntl } from "./server";

export { Plural, Select, Val, type PluralProps, type SelectProps, type ValProps } from "./resolve";
// Declared once for both builds (src/react-props.ts), never re-exported from `/internal/react-client`, which carries no
// semver promise.
export type { IntlProviderProps, TProps } from "./react-props";
export { createIntl, msg } from "@elmeragroup/intl/core";

/**
 * Provide the translator to client components (see the client `IntlProvider`).
 *
 * @param props - Locale, catalog, time zone, named styles and children.
 * @returns The client provider.
 */
export function IntlProvider(props: IntlProviderProps): ReactNode {
  return <ClientIntlProvider {...props} />;
}

/**
 * Translate JSX in a server component (see the client `T`).
 *
 * @param props - The message as children and an optional literal context.
 * @returns The translated content.
 */
export function T({ children, context }: TProps): ReactNode {
  return renderT(use(getIntl()), children, context, T);
}

/**
 * The request's translator in a sync server or shared component.
 *
 * @returns The request's `IntlInstance`.
 */
export function useIntl(): IntlInstance {
  return use(getIntl());
}

/**
 * The request's `t` in a sync server or shared component. Async server components use `await getT()` from
 * `/server`, since hooks cannot run after an await.
 *
 * @returns The translate function.
 */
export function useT(): Translate {
  return useIntl().t;
}

/**
 * The request's formatter in a sync server or shared component (see the client `useFormat`). Async server components
 * use `await getFormat()` from `/server`.
 *
 * @returns The request's `format`.
 */
export function useFormat(): Format {
  return useIntl().format;
}
