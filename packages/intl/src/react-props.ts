// The props of `/react`'s components, declared once for both of its builds: `react.tsx` and `react-server.tsx` each
// re-export them by name, so a consumer names them through `/react` under either condition, never through
// `/internal/react-client`, and the two builds cannot drift apart.
import type { ReactNode } from "react";

import type { IntlConfig } from "@elmeragroup/intl/core";

/** Props of `<IntlProvider>`: a serializable `IntlConfig`, so a server layout or a route loader can pass it. */
export type IntlProviderProps = IntlConfig & {
  /**
   * `createIntl`'s `onError`: a message that fails to format or is not extracted yet, or a failed `format` call. With
   * none, each distinct problem is written once to `console.error`. A new function each render does not re-create the
   * translator; a handler given at mount applies from the first render, and one added, changed or removed later from
   * the next commit. Under a Next server layout, a function cannot cross to this client provider: a `"use client"`
   * component that renders it with `onError` gives it one.
   */
  readonly onError?: (error: Error, key: string) => void;
  readonly children: ReactNode;
};

/** Props of `<T>`. */
export type TProps = {
  /** Text, elements, fragments, `<Val>`, `<Plural>` and `<Select>`; no `{expressions}`. */
  readonly children: ReactNode;
  /** A literal context that disambiguates equal sources. */
  readonly context?: string;
};
